import { describe, it, expect } from 'vitest'
import {
  findFlatFills,
  applyFlatFills,
  judgeFlatFills,
  flatFillOn,
  fillPlan,
  fillNeighbours,
  flatFillBytes,
  fillJudgeBytes,
  emptyFillCounts,
  addFillCounts,
  logFlatFill,
} from './flatFill.js'
import { FILLED_COST } from './depthMapCodec.js'

const none = { cut: 0, bare: 0, uneven: 0, step: 0, range: 0 }

// A roof seen from straight above: the plane z = 10 / (1 + 0.1·x), tilted about the camera's
// y axis, its surface pale and textured, a `square` of it clipped white and without depth.
// `depthOf(u, v)` replaces the depths around the square, `surface(u, v)` their grey.
function flatRoof({
  size = [80, 60],
  square = (u, v) => u >= 25 && u < 55 && v >= 15 && v < 45,
  depthOf = null,
  surface = (u, v) => 236 + ((u * 37 + v * 91) % 15),
  inside = 255,
  focal = 100,
} = {}) {
  const [width, height] = size
  const K = { fx: focal, fy: focal, cx: width / 2, cy: height / 2 }
  const planeDepth = (u) => 10 / (1 + (0.1 * (u - K.cx)) / K.fx)
  const depth = new Float32Array(width * height),
    rgb = new Uint8Array(3 * width * height)
  for (let v = 0; v < height; v++)
    for (let u = 0; u < width; u++) {
      const i = v * width + u
      if (square(u, v)) rgb.fill(inside, 3 * i, 3 * i + 3)
      else {
        depth[i] = depthOf ? depthOf(u, v, planeDepth) : planeDepth(u)
        rgb.fill(surface(u, v), 3 * i, 3 * i + 3)
      }
    }
  return { width, height, K, depth, rgb, planeDepth }
}

describe('a clipped surface without depth', () => {
  it('gets the plane around it, facing the camera', () => {
    const map = flatRoof()
    const found = findFlatFills(map)
    expect(found.refused).toEqual(none)
    expect(found.fills).toHaveLength(1)
    const { pixels, depths, normal } = found.fills[0]
    // The window's pixels at the square's edge see texture: all the rest is filled.
    expect(pixels.length).toBeGreaterThanOrEqual(24 * 24)
    pixels.forEach((i, k) => expect(depths[k]).toBeCloseTo(map.planeDepth(i % 80), 3))
    // The plane 0.1·X + Z = 10, its normal towards the camera.
    const n = Math.hypot(0.1, 1)
    expect(normal[0]).toBeCloseTo(-0.1 / n, 4)
    expect(normal[1]).toBeCloseTo(0, 4)
    expect(normal[2]).toBeCloseTo(-1 / n, 4)
    const cost = new Float32Array(80 * 60).fill(0.2)
    const normals = new Float32Array(3 * 80 * 60)
    applyFlatFills({ depth: map.depth, cost, normals }, found.fills)
    expect(map.depth[30 * 80 + 40]).toBeCloseTo(map.planeDepth(40), 3)
    expect(cost[30 * 80 + 40]).toBe(FILLED_COST)
    expect(cost[0]).toBeCloseTo(0.2)
    expect(normals[3 * (30 * 80 + 40) + 2]).toBeCloseTo(-1 / n, 4)
  })

  // A square of 200 × 150 pixels, whose edge is about 690 pixels long.
  const large = { size: [260, 210], square: (u, v) => u >= 30 && u < 230 && v >= 30 && v < 180 }

  it.each([
    // Two roof slopes: the depths around lie on no one plane.
    ['whose edge lies on no one plane', { depthOf: (u) => 10 + 0.15 * Math.abs(u - 40) }, 'uneven'],
    // Depth on one side alone.
    ['with too little of its edge measured', { depthOf: (u, v, plane) => (u >= 55 ? plane(u) : 0) }, 'bare'],
    // Its far side is off the picture, as the unused corner of an undistorted photo is.
    ['that reaches the border of the map', { square: (u, v) => u < 40 && v >= 15 && v < 45 }, 'cut'],
    // Dark ground all round: the depths are not on the bright surface.
    ['whose depths all lie on darker ground', { surface: (u, v) => 60 + ((u * 37 + v * 91) % 60) }, 'bare'],
    // A lower annex along 15 % of the edge, 3 % further from the camera.
    [
      'with a lower surface beside a stretch of its edge',
      { ...large, depthOf: (u, v, plane) => (u < 30 && v >= 40 && v < 144 ? 1.03 * plane(u) : plane(u)) },
      'step',
    ],
  ])('is left empty %s', (_, roof, reason) => {
    const found = findFlatFills(flatRoof(roof))
    expect(found.fills).toEqual([])
    expect(found.refused).toEqual({ ...none, [reason]: 1 })
  })

  it('takes a surface with a few pixels of something else beside it', () => {
    // 16 of the 690 pixels of the edge: a vent or a parapet, not another surface.
    const found = findFlatFills(
      flatRoof({ ...large, depthOf: (u, v, plane) => (u < 30 && v >= 80 && v < 96 ? 1.03 * plane(u) : plane(u)) }),
    )
    expect(found.fills).toHaveLength(1)
  })

  // The same roof, photographed at `k` times the size: its map 1224 k long, as far as the
  // sizes in pixels were measured on.
  const roofAt = (k, { side = null, annex = 0 }) =>
    findFlatFills(
      flatRoof({
        size: [1224 * k, 120 * k],
        focal: 2000 * k,
        square: (u, v) => u >= 100 * k && u < (100 + (side ?? 300)) * k && v >= 20 * k && v < (20 + (side ?? 80)) * k,
        depthOf: (u, v, plane) => (u < 100 * k && v >= 30 * k && v < (30 + annex) * k ? 1.03 * plane(u) : plane(u)),
      }),
    )

  it.each([
    ['a stretch of 24 px at the smaller size', { annex: 24 }, 1],
    ['a stretch of 44 px at the smaller size', { annex: 44 }, 0],
    ['a surface of 19 px square', { side: 25 }, 0],
  ])('is judged alike at each size of its map: %s', (_, roof, filled) => {
    for (const k of [1, 2]) expect(roofAt(k, roof).fills.length, `at ${k}`).toBe(filled)
  })

  it.each([
    ['a textured region without depth', { inside: null }],
    ['a dark hollow inside a roof', { inside: 4 }],
  ])('leaves %s as it is', (_, { inside }) => {
    const map = flatRoof(inside === null ? { square: () => false } : { inside })
    if (inside === null) for (let v = 15; v < 45; v++) for (let u = 25; u < 55; u++) map.depth[v * 80 + u] = 0
    expect(findFlatFills(map)).toEqual({ fills: [], refused: none })
  })

  it('never fills a masked pixel', () => {
    const excluded = new Uint8Array(80 * 60)
    for (let v = 15; v < 45; v++) for (let u = 25; u < 30; u++) excluded[v * 80 + u] = 1
    const filled = findFlatFills(flatRoof(), excluded).fills.flatMap((f) => [...f.pixels])
    expect(filled.length).toBeGreaterThan(0)
    expect(filled.some((i) => excluded[i])).toBe(false)
  })

  it.each([
    [{}, true],
    [{ sceneType: 'aerial', flatFill: null }, true],
    [{ sceneType: 'object' }, false],
    [{ sceneType: 'object', flatFill: true }, true],
    [{ sceneType: 'aerial', flatFill: false }, false],
  ])('is filled by the switch of %j: %s', (settings, on) => {
    expect(flatFillOn(settings)).toBe(on)
  })

  it.each([
    ['nothing was filled', { refused: { bare: 2, step: 1 } }, ['0 flat regions', '2 with too few', '1 with another']],
    ['regions were filled', { fills: [{ pixels: new Int32Array(1200) }], dropped: 30 }, ['1,200 px', '30 filled px']],
  ])('is told in the log when %s', (_, part, words) => {
    const lines = []
    logFlatFill((line) => lines.push(line), addFillCounts(emptyFillCounts(), part))
    expect(lines).toHaveLength(1)
    for (const word of words) expect(lines[0]).toContain(word)
  })
})

// Cameras side by side looking straight down, over ground at z = 10; a patch of it, |x| and
// |y| under 1, is what the maps know differently.
describe('a filled depth against the other maps', () => {
  const W = 240,
    H = 180,
    K = { fx: 400, fy: 400, cx: 120, cy: 90 }
  const meta = (x) => ({
    uuid: `${x}`,
    width: W,
    height: H,
    K,
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [-x, 0, 0],
  })
  const inPatch = (x, i, z) => {
    const X = x + (((i % W) - K.cx) * z) / K.fx,
      Y = ((Math.floor(i / W) - K.cy) * z) / K.fy
    return Math.abs(X) < 1 && Math.abs(Y) < 1
  }
  // The measured depths of the camera at x: the ground, and `patch` over the patch (0: none).
  const measuredMap = (x, patch) => Float32Array.from({ length: W * H }, (_, i) => (inPatch(x, i, 10) ? patch : 10))
  // A fill of the camera at x over the patch, at depth z.
  const fillOf = (x, z) => {
    const pixels = Int32Array.from({ length: W * H }, (_, i) => i).filter((i) => inPatch(x, i, z))
    return [{ pixels, depths: new Float32Array(pixels.length).fill(z), normal: [0, 0, -1] }]
  }
  // maps: [{ x, patch (its measured depth there), fill (its filled depth there, or none) }]
  const judged = async (maps) => {
    const metas = maps.map((m) => meta(m.x))
    const found = maps.map((m) => (m.fill ? fillOf(m.x, m.fill) : []))
    const planes = maps.map((m) => measuredMap(m.x, m.patch ?? 0))
    const out = []
    for (let i = 0; i < maps.length; i++) {
      const { fills } = await judgeFlatFills(i, metas, found, (k) => planes[k], { sceneType: 'aerial' })
      out.push(fills.reduce((n, f) => n + f.pixels.length, 0) / Math.max(1, found[i][0]?.pixels.length ?? 0))
    }
    return out
  }

  it('is taken out where the other photos measured a surface beyond it', async () => {
    // Three photos take the higher plane for the patch, two measured it 3 % lower.
    const shares = await judged([
      { x: -1.5, fill: 10 },
      { x: -0.75, fill: 10 },
      { x: 0, fill: 10 },
      { x: 0.75, patch: 10.3 },
      { x: 1.5, patch: 10.3 },
    ])
    expect(shares.slice(0, 3)).toEqual([0, 0, 0])
  })

  it('stays where nothing is measured and the fills of two photos agree', async () => {
    const [a, b] = await judged([{ x: -0.75, fill: 10 }, { x: 0.75, fill: 10 }, { x: 0 }])
    expect(a).toBeGreaterThan(0.9)
    expect(b).toBeGreaterThan(0.9)
  })

  it.each([
    ['only one photo has anything for it', [{ x: -0.75, fill: 10 }, { x: 0.75 }, { x: 0 }]],
    [
      'the fill of the other photo lies elsewhere',
      [
        { x: -0.75, fill: 10 },
        { x: 0.75, fill: 10.6 },
      ],
    ],
  ])('is taken out where %s', async (_, maps) => {
    expect((await judged(maps))[0]).toBeLessThan(0.1)
  })

  it('is not held against by what stands nearer in front of it', async () => {
    // Three photos see the patch clipped; a fourth measured something 10 % nearer there.
    const shares = await judged([
      { x: -0.75, fill: 10 },
      { x: 0, fill: 10 },
      { x: 0.75, fill: 10 },
      { x: 1.5, patch: 9 },
    ])
    expect(shares[1]).toBeGreaterThan(0.9)
  })

  it('asks a worker only for the fills of the maps that can see it', () => {
    const metas = [meta(0), meta(0.75), meta(40), meta(1.5)]
    const found = [fillOf(0, 10), fillOf(0.75, 10), fillOf(0, 10), []]
    // The third map stands far off; the fourth has no fill.
    expect(fillNeighbours([0], metas, found)).toEqual([0, 1])
  })

  it('needs no other fill where the other photos measured its depth', async () => {
    const [a] = await judged([
      { x: -0.75, fill: 10 },
      { x: 0, patch: 10 },
      { x: 0.75, patch: 10 },
    ])
    expect(a).toBeGreaterThan(0.9)
  })
})

describe('the memory of the fill over saved maps', () => {
  const pixels = 1e6,
    fixed = Math.max(flatFillBytes(pixels), fillJudgeBytes(pixels)),
    plan = (over) => fillPlan({ n: 64, pixels, views: 12, poolSize: 8, mapsPerWorker: 16, ...over })

  it.each([
    ['keeps the planes of the others where they fit', { budget: 1e9 }, { workers: 4, cacheBytes: 48e6 }],
    ['keeps fewer planes before it takes fewer workers', { budget: 4 * fixed + 4e6 }, { workers: 4, cacheBytes: 1e6 }],
    ['keeps none for maps too large for the filter', { budget: 1e9, byView: true }, { workers: 4, cacheBytes: 0 }],
    ['counts the fills the page and each worker hold', { budget: 4 * fixed + 4e6, fillBytes: 1e6 }, { workers: 3 }],
  ])('%s', (_, over, want) => {
    const got = plan(over)
    expect(got).toMatchObject(want)
    expect(got.bytes).toBeLessThanOrEqual(over.budget)
  })

  it('is none where not one worker fits', () => {
    expect(plan({ budget: fixed - 1 })).toBeNull()
    expect(plan({ budget: fixed, fillBytes: 1e6 })).toBeNull()
  })
})
