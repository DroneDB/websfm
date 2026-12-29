import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { arenaFits, arenaLayout, kernelGroupMost, lensBlock, loadOrthoKernel } from './orthoKernel.js'
import { maxWindow, orthoBlockBytes, windowStates } from './orthoBlocks.js'
import { mosaicMode, orthoHalo } from './orthoMosaic.js'
import { orthorectifyTiled } from './ortho.js'
import { resampledGeometry } from './surface.js'
import { makeSampleMap } from '../sfm/displayFrame.js'

// Four tilted cameras over a slope, their depth maps with holes and a nearer patch, and
// photos of twice the maps' size with a texture and an exposure of their own.
const W = 160,
  H = 120,
  mapW = 96,
  mapH = 72
const slope = (x, y) => 0.06 * x - 0.03 * y
const rotation = (tx, ty) => {
  // looking down, tilted by tx about x and ty about y
  const [cx, sx, cy, sy] = [Math.cos(tx), Math.sin(tx), Math.cos(ty), Math.sin(ty)]
  return [
    [cy, sx * sy, cx * sy],
    [0, -cx, sx],
    [sy, -sx * cy, -cx * cy],
  ]
}
function camera(k, [px, py], tilt) {
  const R = rotation(...tilt)
  const C = [px, py, 20]
  const t = R.map((row) => -(row[0] * C[0] + row[1] * C[1] + row[2] * C[2]))
  const K = { fx: 80, fy: 81, cx: 47.3, cy: 35.8 }
  const depth = new Float32Array(mapW * mapH)
  for (let v = 0; v < mapH; v++)
    for (let u = 0; u < mapW; u++) {
      // the ray through the pixel, met with the slope
      const d = [(u - K.cx) / K.fx, (v - K.cy) / K.fy, 1]
      const ray = [0, 1, 2].map((i) => R[0][i] * d[0] + R[1][i] * d[1] + R[2][i] * d[2])
      const z = (slope(C[0], C[1]) - C[2]) / (ray[2] - 0.06 * ray[0] + 0.03 * ray[1])
      const hole = (u * 7 + v * 13 + k) % 23 === 0 || (u % 31 < 3 && v % 17 < 4)
      const near = u > 20 + 9 * k && u < 30 + 9 * k && v > 30 && v < 40
      depth[v * mapW + u] = hole ? 0 : near ? 0.9 * z : z * (1 + 0.004 * Math.sin(u * v))
    }
  return { uuid: `cam${k}`, width: mapW, height: mapH, K, R, t, depth }
}
const maps = [
  camera(0, [-4, -3], [0.05, -0.08]),
  camera(1, [4, -3], [-0.04, 0.09]),
  camera(2, [-4, 3], [0.11, 0.02]),
  camera(3, [4, 3], [-0.09, -0.05]),
]
const surface = {
  width: W,
  height: H,
  gsd: 0.125,
  originX: -10,
  originY: 7.5,
  data: Float32Array.from({ length: W * H }, (_, i) => {
    const x = -10 + ((i % W) + 0.5) * 0.125,
      y = 7.5 - (Math.floor(i / W) + 0.5) * 0.125
    // a block no depth map holds: its cells are taken from views that fail the depth test
    return slope(x, y) + (x > 1 && x < 4 && y > -2 && y < 1 ? 3 : 0)
  }),
  mask: Uint8Array.from({ length: W * H }, (_, i) => (i % 97 === 5 ? 0 : 1)),
}
const pictures = maps.map((_, k) => {
  const width = 2 * mapW,
    height = 2 * mapH
  const data = new Uint8ClampedArray(width * height * 3)
  for (let i = 0; i < width * height; i++) {
    const x = i % width,
      y = Math.floor(i / width)
    const v = (0.7 + 0.12 * k) * (90 + 60 * Math.sin(x / 5) * Math.cos(y / 7) + ((x * 31 + y * 17) % 41))
    data.set([v, v * 0.8 + 20, 255 - v], 3 * i)
  }
  return { data, width, height }
})

const full = (m) => ({ fx: 2 * m.K.fx, fy: 2 * m.K.fy, cx: 2 * m.K.cx + 0.5, cy: 2 * m.K.cy + 0.5 })
const LENSES = {
  'the scales alone': () => ({}),
  'a Brown lens with its frame terms': () => ({
    dist: { k1: -0.11, k2: 0.04, k3: -0.008, p1: 1e-3, p2: -7e-4, b1: 0.9, b2: -0.4 },
  }),
  'a rational lens under a self-calibration': () => ({
    dist: { k1: -0.2, k2: 0.05, k3: 0, k4: -0.09, k5: 0.01, k6: 0.001, p1: 0, p2: 0 },
    selfCal: { k1: 0.013, k2: -0.002, k3: 0 },
  }),
  'a rolling shutter': () => ({
    rs: { w: [1.4, -0.8, 0.3], tau: 0.03, h: 144, axis: 0, depth: 20, plane: { n: [0.05, -0.02, 0.998], d: 20 } },
    dist: { k1: -0.05, k2: 0, k3: 0, p1: 0, p2: 0 },
  }),
  'a rolling shutter across the columns, with no plane': () => ({
    rs: { w: [-0.9, 1.1, 0], tau: -0.02, h: 192, axis: 3, depth: 18, plane: null },
  }),
  'a film scan': () => ({
    fiducial: {
      A: [0.0101, 1e-4, -0.97, -8e-5, 0.0099, -0.72],
      frame: { pitchMm: 0.01, originX: -0.96, originY: 0.72, ySign: -1 },
    },
  }),
}

const loadImage = (lens) => async (mi, m) => {
  const params = { K: full(m), ...lens(), outScale: m.K.fx / full(m).fx, srcScale: 1 }
  const map = makeSampleMap(params)
  if (map) map.lens = lensBlock(params)
  return { ...pictures[mi], channels: 3, scale: 1, map }
}

// (bent enough for no exact affine, little enough for a tile's to stand for its cells)
const curved = (p) => [p[0], p[1], p[2] - (p[0] * p[0] + p[1] * p[1]) / 5e5]
const multiband = {
  blend: 'mosaic',
  seamline: 'graphcut',
  seamBlend: 'multiband',
  blendLevels: 3,
  colourBalance: true,
  seamCutCells: 32,
}
const feathered = { blend: 'mosaic', seamline: 'nadir', seamBlend: 'feather', seamWidth: 4 }

async function run(opts, hooks, toSfm = (p) => p, views = maps) {
  const geom = resampledGeometry(surface, 0)
  const rgba = new Uint8ClampedArray(W * H * 4),
    labels = new Uint16Array(W * H)
  const res = await orthorectifyTiled(
    surface,
    geom,
    views,
    async (i) => views[i],
    toSfm,
    { fillRadius: 0, mapsResident: true, blockSize: 64, depthTolRel: 0.02, photoMost: 2 ** 20, ...opts },
    {
      ...hooks,
      onBlock: (b) => {
        for (let r = 0; r < b.height; r++) {
          const at = (b.row0 + r) * W + b.col0
          rgba.set(b.rgba.subarray(r * b.width * 4, (r + 1) * b.width * 4), at * 4)
          labels.set(b.labels.subarray(r * b.width, (r + 1) * b.width), at)
        }
      },
    },
  )
  return {
    rgba,
    labels,
    covered: res.covered,
    stats: res.stats,
    kernelFallbacks: res.kernelFallbacks,
    top: res.mosaic?.balance?.highlightTop,
  }
}

let kernel
beforeAll(async () => {
  const url = new URL('../../wasm/ortho/ortho_bg.wasm', import.meta.url)
  kernel = await loadOrthoKernel(await readFile(fileURLToPath(url)))
})

// The module, noting what each of its methods answered.
function watched() {
  const answers = {}
  const spy = Object.fromEntries(
    Object.entries(kernel).map(([name, f]) => [
      name,
      name === 'arena' || name === 'memory'
        ? f
        : (...args) => {
            const answer = f(...args)
            ;(answers[name] ??= new Set()).add(answer)
            return answer
          },
    ]),
  )
  return { spy, answers }
}

// One photo shot dark but for some bright pixels: matching it to the others carries
// those past white.
const oneDark = (lens) => async (mi, m) => {
  const photo = await loadImage(lens)(mi, m)
  return mi ? photo : { ...photo, data: photo.data.map((v, i) => (Math.floor(i / 3) % 5 ? v * 0.3 : v)) }
}

async function same(opts, lens, toSfm, load = loadImage, views = maps) {
  const hooks = { loadImage: load(lens) }
  const js = await run(opts, hooks, toSfm, views)
  const { spy, answers } = watched()
  const wasm = await run(opts, { ...hooks, kernel: spy }, toSfm, views)
  expect(js.covered).toBeGreaterThan(0.8 * W * H)
  expect(Buffer.from(wasm.labels.buffer).equals(Buffer.from(js.labels.buffer))).toBe(true)
  expect(Buffer.from(wasm.rgba).equals(Buffer.from(js.rgba))).toBe(true)
  expect(wasm.stats).toEqual(js.stats)
  return { ...answers, handedBack: wasm.kernelFallbacks, top: js.top, covered: js.covered }
}

const all = (answers, names) => Object.fromEntries(names.map((n) => [n, [...(answers[n] ?? [])]]))
const ran = (names) => Object.fromEntries(names.map((n) => [n, [true]]))
const PASSES = ['label', 'needs', 'chamfer', 'colour', 'ring', 'blendBegin', 'blendAdd', 'blendFinish', 'compose']

describe('the orthophoto kernels', () => {
  it.each(Object.keys(LENSES))('give the bits of the JavaScript through %s', async (name) => {
    const answers = await same(multiband, LENSES[name])
    expect(all(answers, PASSES)).toEqual(ran(PASSES))
    expect(answers.handedBack).toEqual({})
  })

  it('give them with masked photos, which colour nothing they fail the depth test for', async () => {
    const masked = maps.map((m) => ({ ...m, masked: true }))
    const answers = await same(multiband, LENSES['the scales alone'], undefined, loadImage, masked)
    expect(all(answers, PASSES)).toEqual(ran(PASSES))
    // The block no depth map holds stays empty, which an unmasked photo would colour.
    const open = await same(multiband, LENSES['the scales alone'])
    expect(answers.covered).toBeLessThan(open.covered)
  })

  it('give them in a frame with no exact affine, by the tiles', async () => {
    const answers = await same(multiband, LENSES['a Brown lens with its frame terms'], curved)
    expect(all(answers, PASSES)).toEqual(ran(PASSES))
  })

  it('give them with the highlights compressed, where matching the exposures passes white', async () => {
    const answers = await same(multiband, LENSES['the scales alone'], undefined, oneDark)
    expect(answers.top).toBeGreaterThan(1)
    expect(all(answers, PASSES)).toEqual(ran(PASSES))
  })

  it('give them for feathered seams, with their distances', async () => {
    const passes = ['label', 'needs', 'chamfer', 'colour']
    const answers = await same(feathered, LENSES['a rolling shutter'])
    expect(all(answers, passes)).toEqual(ran(passes))
  })

  // What the module has not: its samples stay in JavaScript, on the module's arrays.
  it('leave a lens with trigonometry to the JavaScript, with the same result', async () => {
    const fisheye = () => ({ dist: { fisheye: true, k1: 0.02, k2: -0.004, k3: 0, k4: 0 } })
    const answers = await same(multiband, fisheye)
    expect(all(answers, ['label', 'colour', 'ring', 'blendAdd'])).toEqual({
      label: [true],
      colour: [false],
      ring: [false],
      blendAdd: [true],
    })
    expect(Object.keys(answers.handedBack)).toEqual(['lens'])
  })

  it('leave a cut larger than the run said to the JavaScript, with the same result', async () => {
    const answers = await same({ ...multiband, photoMost: 1024 }, LENSES['the scales alone'])
    expect([...answers.ring]).toEqual([false])
    expect(Object.keys(answers.handedBack)).toEqual(['size'])
  })
})

describe('the most blocks of a group', () => {
  // The bytes the plan counts a block by, against what the arena lays out for as many.
  const options = { width: 30000, height: 20000, ...multiband, blendLevels: 5 }
  const mode = mosaicMode(options),
    halo = orthoHalo(options)
  it.each([
    [1024, null],
    [2048, null],
    [2048, 'colour'],
  ])('fit the module when laid out, and twice as many would not: blocks of %i, stage %s', (B, stage) => {
    const scratch = 100 * 2 ** 20
    const most = kernelGroupMost(orthoBlockBytes({ ...options, blockSize: B, stage }), scratch)
    const { ew, eh } = maxWindow(options.width, options.height, B, halo, mode.align)
    const laid = (n) =>
      arenaLayout(
        (take) =>
          windowStates({
            W: options.width,
            H: options.height,
            B,
            halo,
            align: mode.align,
            groups: [new Array(n)],
            opts: options,
            metas: [{}],
            mosaic: true,
            multiband: true,
            mode,
            stage,
            take,
          }),
        { depth: 0, photo: scratch, width: ew, height: eh, marks: 0 },
      ).bytes
    expect(arenaFits(laid(most))).toBe(true)
    expect(arenaFits(laid(2 * most))).toBe(false)
  })
})
