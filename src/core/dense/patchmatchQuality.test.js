import { beforeAll, describe, expect, it } from 'vitest'
import { computeDepthMap } from '../sfm/reconstruction.js'
import { depthMapForImage } from './mvs.js'
import { packSparseForDense } from './sparseInput.js'
import { SparsePoints } from '../sfm/sparsePoints.js'
import { DENSE_TUNING } from '../tuning.js'
import { PATCHMATCH_CASES, runPatchmatchCase, caseFailures, planeScene } from '../../../tests/bench/patchmatchCases.js'
import { loadRustKernel } from '../../../tests/bench/patchmatchRust.js'

// The Rust PatchMatch kernel (mvs.rs) against the truth on the synthetic cases the WebGPU
// kernel is held to as well (tests/bench/patchmatchCases.js; the GPU side runs in the
// nightly browser suite, tests/browser/gpu-depth.spec.js). A change to the search that
// loses quality fails here; the same bounds catch it in the other kernel. PM_PRINT=1
// prints each case's scores, for setting the bounds. The tiled runs are in
// patchmatchQuality.tiled.test.js and patchmatchQuality.tiledPasses.test.js: each case
// takes seconds on one thread, so three files spread them over the test workers.
beforeAll(loadRustKernel)

describe('PatchMatch quality on synthetic scenes (Rust kernel)', () => {
  for (const c of PATCHMATCH_CASES) {
    it(c.label, async () => {
      const { score, check } = await runPatchmatchCase(c, computeDepthMap)
      if (process.env.PM_PRINT)
        process.stderr.write(`${c.id} ${JSON.stringify(score)} check ${JSON.stringify(check)}\n`)
      expect(caseFailures(c, score)).toEqual([])
      // The run's handed-on cost is the Rust cost of its own final planes.
      expect(check.rms).toBeLessThan(1e-4)
    })
  }
})

// The run-time GPU check's verdict (depthMapForImage hooks.validate → dm.gpuCheck), on a
// stand-in GPU kernel: the Rust one with its handed-on cost changed. Hardware rounding
// leaves the median difference near 1e-5–1e-4; a kernel that computes something else
// moves it by far more, and the run then moves to the CPU (workers/ops/dense.js).
describe('the GPU check verdict', () => {
  const verdict = async (perturb) => {
    const s = planeScene()
    const kernel = async (...args) => {
      const dm = await computeDepthMap(...args)
      if (dm) dm.cost = dm.cost.map((c, i) => c + perturb(i))
      return dm
    }
    const dm = await depthMapForImage(
      s.ref,
      s.sources,
      packSparseForDense(s.points).pos,
      { coarseLong: 1000 },
      kernel,
      {
        validate: true,
      },
    )
    return dm.gpuCheck
  }

  it('passes a kernel within hardware rounding', async () => {
    // Most pixels a few 1e-6 off, one in fifty far off (low-texture pixels on a sampler).
    const g = await verdict((i) => (i % 50 === 0 ? 0.05 : (i % 7) * 1e-6))
    expect(g.ok).toBe(true)
    expect(g.median).toBeLessThan(DENSE_TUNING.gpuCheckWarn)
    expect(g.rms).toBeGreaterThan(5e-3) // the old RMS check would have failed it
  })

  it('fails a kernel whose cost is off everywhere', async () => {
    const g = await verdict(() => 2e-2)
    expect(g.ok).toBe(false)
  })
})

// Tie points seldom lie on tree crowns or masts, so their depths alone do not say how near
// a survey has to search.
describe('a raised thing that no tie point lies on', () => {
  const [W, H, GROUND, TOP] = [160, 120, 4, Math.fround(2.8)] // as a depth plane holds it
  const K = { fx: 120, fy: 120, cx: W / 2, cy: H / 2 }
  const tex = (x, y) =>
    128 +
    22 *
      [
        [9.1, 3.3, 0.2],
        [-4.7, 11.3, 1.1],
        [17.9, -6.1, 2.3],
        [5.3, 21.7, 0.7],
        [27.1, 13.9, 1.9],
      ].reduce((sum, [a, b, phase]) => sum + Math.sin(a * x + b * y + phase), 0)
  // Looking straight down from C = −t: the ground, and over it a square roof at TOP.
  const view = (t) => {
    const gray = new Uint8Array(W * H),
      depth = new Float32Array(W * H)
    for (let v = 0; v < H; v++)
      for (let u = 0; u < W; u++) {
        const ray = [(u - K.cx) / K.fx, (v - K.cy) / K.fy]
        const on = (z) => [z * ray[0] - t[0], z * ray[1] - t[1]]
        const [x, y] = on(TOP)
        const roof = Math.abs(x) < 0.6 && Math.abs(y) < 0.5
        depth[v * W + u] = roof ? TOP : GROUND
        const at = roof ? [x + 3, y + 5] : on(GROUND)
        gray[v * W + u] = Math.max(0, Math.min(255, Math.round(tex(...at))))
      }
    return { gray, depth, cam: { R: I3, t } }
  }
  const I3 = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const ref = view([0, 0, 0])
  const sources = [
    [-0.3, 0, 0],
    [0.3, 0, 0],
    [0, -0.2, 0],
  ].map((t) => ({ ...view(t), w: W, h: H, K }))
  const ground = []
  for (let v = 4; v < H; v += 13)
    for (let u = 5; u < W; u += 17)
      if (ref.depth[v * W + u] === GROUND)
        ground.push({ x: (GROUND * (u - K.cx)) / K.fx, y: (GROUND * (v - K.cy)) / K.fy, z: GROUND })
  const { pos } = packSparseForDense(SparsePoints.fromRecords(ground))

  // Of the pixels a window away from the roof's rim: the share of the roof's within 1 % of its
  // depth, and of the ground's within 0.2 %.
  const FULL = { viewSelection: 'acmh', coarseLong: 40, planarPrior: true }
  const found = async (sceneType, method = FULL) => {
    const dm = await depthMapForImage(
      { gray: ref.gray, width: W, height: H, K, cam: ref.cam },
      sources,
      pos,
      { sceneType, iterations: 3, ...method },
      computeDepthMap,
    )
    const hits = { [TOP]: [], [GROUND]: [] }
    for (let v = 6; v < H - 6; v++)
      for (let u = 6; u < W - 6; u++) {
        const i = v * W + u,
          z = ref.depth[i]
        const inside = [i - 5, i + 5, i - 5 * W, i + 5 * W].every((j) => ref.depth[j] === z)
        if (inside) hits[z].push(Math.abs(dm.depth[i] - z) / z <= (z === TOP ? 0.01 : 0.002))
      }
    const share = (all) => all.filter(Boolean).length / all.length
    return { roof: share(hits[TOP]), ground: share(hits[GROUND]) }
  }

  // The search of an object capture, which its tie points bound, misses the roof; that of a
  // survey finds it, and measures the ground around it as finely. (With refinement steps that
  // follow the wider search, 59 % of the ground in one level, not 73.)
  it.each([
    ['the Full method', FULL],
    ['the Fast one in a single level', { viewSelection: 'bestk', coarseLong: 1000 }],
  ])('is found from above, at 0.7 of the depth of the ground, by %s', async (_, method) => {
    const [object, aerial] = [await found('object', method), await found('aerial', method)]
    expect(object.roof).toBeLessThan(0.05)
    expect(aerial.roof).toBeGreaterThan(0.9)
    expect(aerial.ground).toBeGreaterThan(object.ground - 0.03)
  })
})
