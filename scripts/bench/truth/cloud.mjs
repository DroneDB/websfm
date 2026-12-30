// A dense cloud sampled from the true surface: one point in each merge cell that the true
// cameras see, as a fusion with perfect depth maps would leave it, with the true normal.
// And the noise of a run's cloud, measured against the truth, to be put on that sample.

import { open } from 'node:fs/promises'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { cloudToMeshDistance } from '../../../src/core/products/cloudDistance.js'
import { buildKnnIndex, nearestNeighbors } from '../../../src/core/products/knn.js'
import { sampleMesh } from '../../../src/core/products/meshSample.js'
import { NMAD, summary } from '../score/lib/stats.mjs'
import { normalAt, rayTable, worldPoint } from './survey.mjs'

// A cell holds a point when this many photos see the surface in it, as fusion asks.
const MIN_VIEWS = 2
// A cell's place as one number: 19 bits east and north, 14 bits up.
const OFFSET = 1 << 18,
  SPAN = 1 << 19,
  HEIGHTS = 1 << 14

// Cells by number, in typed arrays: a Set cannot hold the tens of millions of a survey.
function cellTable(bits) {
  const size = 2 ** bits
  const keys = new Float64Array(size).fill(-1),
    point = new Int32Array(size),
    lastView = new Int16Array(size),
    views = new Uint8Array(size)
  let used = 0
  return {
    keys,
    point,
    lastView,
    views,
    /** The slot of `key`, taken when new. */
    slot(key) {
      let i = (Math.imul((key / 4294967296) | 0, 0x9e3779b1) ^ Math.imul(key | 0, 0x85ebca6b)) >>> (32 - bits)
      while (keys[i] !== key) {
        if (keys[i] === -1) {
          if (++used > 0.85 * size) throw new Error('more merge cells than the table holds: raise the spacing')
          keys[i] = key
          point[i] = -1
          lastView[i] = -1
          break
        }
        i = (i + 1) & (size - 1)
      }
      return i
    },
  }
}

/**
 * @param survey  openSurvey's
 * @param spacing  the side of a merge cell, metres
 * @param step  every step-th pixel of each photo, both ways, is cast into the cells
 * → { count, pos: Float32Array(3n) (ENU), nrm: Float32Array(3n) }
 */
export async function sampleTrueCloud(survey, { spacing, step = 2, tableBits = 26 }) {
  if (!(spacing > 0)) throw new Error('the spacing of the sample is not known')
  const { lens } = survey
  const rays = rayTable(lens)
  const table = cellTable(tableBits)
  let pos = new Float32Array(3 << 20),
    nrm = new Float32Array(3 << 20),
    views = new Uint8Array(1 << 20),
    count = 0
  const grow = (a, Type) => {
    const out = new Type(2 * a.length)
    out.set(a)
    return out
  }
  const names = [...survey.cameras.keys()].sort()
  for (const [view, name] of names.entries()) {
    const plane = await survey.depth(name)
    const camera = survey.camera(name)
    const { R, C } = camera
    for (let v = 0; v < lens.height; v += step)
      for (let u = 0; u < lens.width; u += step) {
        const i = v * lens.width + u
        const z = plane[i]
        if (!(z > 0)) continue
        const x = rays[2 * i] * z,
          y = rays[2 * i + 1] * z
        const e = C[0] + R[0][0] * x + R[1][0] * y + R[2][0] * z,
          n = C[1] + R[0][1] * x + R[1][1] * y + R[2][1] * z,
          h = C[2] + R[0][2] * x + R[1][2] * y + R[2][2] * z
        const ce = Math.floor(e / spacing) + OFFSET,
          cn = Math.floor(n / spacing) + OFFSET,
          ch = Math.floor(h / spacing) + HEIGHTS / 2
        const s = table.slot((ce * SPAN + cn) * HEIGHTS + ch)
        if (table.lastView[s] === view) continue
        let p = table.point[s]
        if (p < 0) {
          const normal = normalAt(plane, rays, lens.width, lens.height, u, v, step)
          if (!normal) continue
          if (count === views.length) {
            pos = grow(pos, Float32Array)
            nrm = grow(nrm, Float32Array)
            views = grow(views, Uint8Array)
          }
          p = count++
          table.point[s] = p
          pos[3 * p] = e
          pos[3 * p + 1] = n
          pos[3 * p + 2] = h
          // Rᵀ·n: the camera frame's normal in the world.
          nrm.set(worldPoint({ R, C: [0, 0, 0] }, ...normal), 3 * p)
        }
        table.lastView[s] = view
        if (views[p] < 255) views[p]++
      }
  }
  let kept = 0
  for (let p = 0; p < count; p++) {
    if (views[p] < MIN_VIEWS) continue
    pos.copyWithin(3 * kept, 3 * p, 3 * p + 3)
    nrm.copyWithin(3 * kept, 3 * p, 3 * p + 3)
    kept++
  }
  return { count: kept, pos: pos.subarray(0, 3 * kept), nrm: nrm.subarray(0, 3 * kept) }
}

/**
 * The noise of a run's points against the true surface: `sigma` (the NMAD of their signed
 * distances, metres) and `angleSigma` (of the Rayleigh spread of the angle between their
 * normals and the surface's, radians).
 *
 * @param sample  {pos, nrm} of the run's points, in the frame of `surface`
 * @param surface  the true mesh, its faces turned up
 */
export function measureNoise(sample, surface, { seed = 1, truthSamples = 4_000_000 } = {}) {
  const count = sample.pos.length / 3
  const { distance } = cloudToMeshDistance({ pos: sample.pos }, surface)
  const bias = summary(distance).p50
  const sigma = NMAD * summary(distance.map((d) => Math.abs(d - bias))).p50
  const truth = sampleMesh(surface, { count: truthSamples, seed })
  const { index } = nearestNeighbors(buildKnnIndex(truth), { pos: sample.pos }, { maxDist: 0.5 })
  const angles = []
  for (let i = 0; i < count; i++) {
    const j = index[i]
    if (!(j >= 0)) continue
    const dot =
      sample.nrm[3 * i] * truth.nrm[3 * j] +
      sample.nrm[3 * i + 1] * truth.nrm[3 * j + 1] +
      sample.nrm[3 * i + 2] * truth.nrm[3 * j + 2]
    angles.push(Math.acos(Math.min(1, Math.abs(dot))))
  }
  const angle = summary(angles).p50
  // A Rayleigh spread's median is √(2 ln 2) of its sigma.
  return { points: count, bias, sigma, angleMedian: angle, angleSigma: angle / Math.sqrt(2 * Math.LN2) }
}

/** The sample with Gaussian noise: along each normal for the place, and on the normal. */
export function addNoise({ count, pos, nrm }, { sigma, angleSigma }, seed = 1) {
  const random = seededRandom(seed)
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  const outPos = new Float32Array(3 * count),
    outNrm = new Float32Array(3 * count)
  for (let i = 0; i < 3 * count; i += 3) {
    const n = [nrm[i], nrm[i + 1], nrm[i + 2]]
    const d = sigma * gauss()
    // Two directions across the normal.
    const a = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
    const s = [a[1] * n[2] - a[2] * n[1], a[2] * n[0] - a[0] * n[2], a[0] * n[1] - a[1] * n[0]]
    const l = Math.hypot(...s)
    const t = [n[1] * s[2] - n[2] * s[1], n[2] * s[0] - n[0] * s[2], n[0] * s[1] - n[1] * s[0]]
    const g1 = (angleSigma * gauss()) / l,
      g2 = (angleSigma * gauss()) / l
    const turned = n.map((v, k) => v + g1 * s[k] + g2 * t[k])
    const length = Math.hypot(...turned)
    for (let k = 0; k < 3; k++) {
      outPos[i + k] = pos[i + k] + d * n[k]
      outNrm[i + k] = turned[k] / length
    }
  }
  return { count, pos: outPos, nrm: outNrm }
}

/** A binary PLY of the points with their normals, in grey. */
export async function writeCloudPly(path, { count, pos, nrm }) {
  const file = await open(path, 'w')
  try {
    await file.write(
      'ply\nformat binary_little_endian 1.0\n' +
        `element vertex ${count}\n` +
        ['x', 'y', 'z', 'nx', 'ny', 'nz'].map((p) => `property float ${p}\n`).join('') +
        ['red', 'green', 'blue'].map((p) => `property uchar ${p}\n`).join('') +
        'end_header\n',
    )
    const record = 27,
      part = 1 << 16
    const bytes = Buffer.alloc(part * record)
    for (let from = 0; from < count; from += part) {
      const n = Math.min(part, count - from)
      for (let k = 0, o = 0; k < n; k++, o += record) {
        const i = 3 * (from + k)
        for (let c = 0; c < 3; c++) {
          bytes.writeFloatLE(pos[i + c], o + 4 * c)
          bytes.writeFloatLE(nrm[i + c], o + 12 + 4 * c)
        }
        bytes.fill(128, o + 24, o + 27)
      }
      await file.write(bytes, 0, n * record)
    }
  } finally {
    await file.close()
  }
}
