import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import initMesh, { PoissonMesher } from '../../wasm/mesh/mesh.js'
import { generateMesh, parseMeshBuffer, prepareMesh, solveMeshTile, stitchMeshTiles } from './mesh.js'
import { joinOn } from '../../workers/ops/meshSolve.js'
import * as solver from '../../wasm/mesh/mesh.js'
import { poissonHeapBytes } from './meshHeap.js'
import { finishBytes, octreeLoad } from './meshMemory.js'
import {
  TRIM_DENSITY_BACKOFF,
  bandCount,
  dropSmallPieces,
  planMeshTiles,
  poissonGrid,
  solveTurns,
  stitchTiles,
  supportMedian,
  tileInput,
} from './meshTiles.js'

// The real 32-bit solver (crates/mesh), on a smooth synthetic terrain.
let wasm
beforeAll(async () => {
  wasm = await readFile(fileURLToPath(new URL('../../wasm/mesh/mesh_bg.wasm', import.meta.url)))
  await initMesh({ module_or_path: wasm })
})

function terrain(n = 12000, seed = 7) {
  let s = seed
  const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
  const pos = new Float32Array(3 * n),
    nrm = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    const x = rnd() * 40,
      y = rnd() * 30
    const gx = (2 / 6) * Math.cos(x / 6) * Math.cos(y / 8),
      gy = (-2 / 8) * Math.sin(x / 6) * Math.sin(y / 8)
    const m = Math.hypot(gx, gy, 1)
    pos.set([x, y, 2 * Math.sin(x / 6) * Math.cos(y / 8)], 3 * i)
    nrm.set([-gx / m, -gy / m, 1 / m], 3 * i)
  }
  return { pos, nrm, wgt: null }
}

const DEPTH = 7
const solve = (input, grid) => {
  const m = grid
    ? PoissonMesher.build_on_grid(input.pos, input.nrm, input.wgt ?? new Float32Array(0), DEPTH, 4, grid)
    : PoissonMesher.build(input.pos, input.nrm, new Float32Array(0), DEPTH, 4)
  for (let L = m.num_layers(), i = 0; i < L; i++) m.solve_step()
  const bytes = m.finish(0, 0.1, 0.05, 0, 0, 0, new Float64Array(0), new Float64Array(0))
  m.free()
  return parseMeshBuffer(bytes)
}

// A saddle with its normals, made by arithmetic and square roots alone: the same cloud on
// every computer.
function saddle(n = 3000, seed = 5) {
  let s = seed
  const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
  const pos = new Float32Array(3 * n),
    nrm = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    const x = rnd() * 40 - 20,
      y = rnd() * 30 - 15
    const gx = x / 50,
      gy = -y / 40
    const m = Math.sqrt(gx * gx + gy * gy + 1)
    pos.set([x, y, (x * x) / 100 - (y * y) / 80], 3 * i)
    nrm.set([-gx / m, -gy / m, 1 / m], 3 * i)
  }
  return { pos, nrm }
}

// Nearest-vertex distance from each of `a`'s vertices to `b` (brute force on a grid).
function nearest(a, b, cell) {
  const grid = new Map()
  const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`
  for (let i = 0; i < b.length; i += 3) {
    const k = key(b[i], b[i + 1], b[i + 2])
    if (!grid.has(k)) grid.set(k, [])
    grid.get(k).push(i)
  }
  const d = []
  for (let i = 0; i < a.length; i += 3) {
    let best = Infinity
    const [cx, cy, cz] = [a[i], a[i + 1], a[i + 2]].map((v) => Math.floor(v / cell))
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const j of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? [])
            best = Math.min(best, Math.hypot(a[i] - b[j], a[i + 1] - b[j + 1], a[i + 2] - b[j + 2]))
    d.push(best)
  }
  return d.sort((p, q) => p - q)
}

// Open edges (used by one triangle) among the edges whose two ends lie within a cell of a
// tile's core border, and how many such edges there are.
function openInBand(mesh, plan, grid) {
  const [a, b] = plan.axes
  const borders = [new Set(), new Set()]
  for (const t of plan.tiles) {
    for (const v of [t.core.a0, t.core.a1]) if (Number.isFinite(v)) borders[0].add(v)
    for (const v of [t.core.b0, t.core.b1]) if (Number.isFinite(v)) borders[1].add(v)
  }
  const on = (v) => {
    const c = [a, b].map((k) => Math.round((mesh.pos[3 * v + k] - grid.origin[k]) / grid.leaf))
    return [0, 1].some((i) => [...borders[i]].some((s) => Math.abs(c[i] - s) <= 1))
  }
  const uses = new Map()
  for (let t = 0; t < mesh.idx.length; t += 3)
    for (let e = 0; e < 3; e++) {
      const p = mesh.idx[t + e],
        q = mesh.idx[t + ((e + 1) % 3)]
      if (!on(p) || !on(q)) continue
      const k = p < q ? `${p},${q}` : `${q},${p}`
      uses.set(k, (uses.get(k) ?? 0) + 1)
    }
  let open = 0
  for (const c of uses.values()) if (c === 1) open++
  return [open, uses.size]
}

// A square of `side` cells: a flat ground, with a solid block of points over a quarter of it.
function groundAndBlock(side, height) {
  const pos = []
  for (let x = 0; x < side; x++)
    for (let y = 0; y < side; y++)
      for (let z = 0; z < (x < side / 2 && y < side / 2 ? height : 1); z++) pos.push(x, y, z)
  return Float32Array.from(pos)
}

describe('the plan of the tiles', () => {
  const plan = (pos, options) => {
    const grid = { ...poissonGrid(pos, 0), origin: [-1, -1, -1], leaf: 1 }
    const load = octreeLoad(pos, grid, 4)
    const bytesFor = options.bytesFor ?? (({ entries }) => entries)
    const tiling = planMeshTiles(pos, grid, load, {
      bytesFor,
      oneSolveBytes: 1,
      heapTarget: bytesFor(load) / 3,
      overlapCells: 6,
      ...options,
    })
    return { grid, bytesFor, tiling }
  }

  it('counts each tile’s own matrix: a solid part has more entries a node than flat ground', () => {
    const pos = groundAndBlock(160, 12)
    const { grid, bytesFor, tiling } = plan(pos, {})
    expect(tiling.tiles.length).toBeGreaterThan(1)
    for (const tile of tiling.tiles) {
      const own = tileInput({ pos, nrm: pos, wgt: null }, tiling, tile, grid)
      expect(tile.bytes).toBeGreaterThanOrEqual(bytesFor(octreeLoad(own.pos, grid, 4)))
    }
  })

  it.each([
    ['one for a solve of the whole cloud', null, 16, 1],
    ['each after the other where the step holds one beside the input', 9, 4, 9],
    ['two at a time where it holds two', 9, 7, 5],
    ['one turn where it holds them all', 9, 40, 1],
  ])('counts the solves that follow one another: %s', (_name, n, gib, turns) => {
    const GiB = 2 ** 30
    const plan = { tiling: n && { tiles: Array(n).fill({}) }, solveBytes: 3 * GiB, heldBytes: GiB }
    expect(solveTurns(plan, gib * GiB)).toBe(turns)
  })

  // The outline of the kept ground is seen along the vertical: where that leans from the
  // axis the tiles stand on, the relief moves samples sideways, and tiles overlap by more.
  it.each([
    ['overlap by twice the reach of the outline under a vertical along the third axis', [0, 0, 1], 26, 26],
    ['overlap by as much under a lean that shifts no sample by a leaf', [0.005, 0, 1], 26, 26],
    ['overlap by more under a vertical that leans, over relief', [0.5, 0, Math.sqrt(0.75)], 27, 52],
  ])('%s', (_name, up, least, most) => {
    const sub = terrain(20000)
    const dense = { count: sub.pos.length / 3, pos: sub.pos, nrm: sub.nrm }
    const settings = {
      planOctree: { depth: 7, leafScale: 1 },
      up,
      trimKeepLeaves: 12,
      oneSolveBytes: 1,
      tileHeapBytes: 150e6,
    }
    const { tiling } = prepareMesh(dense, { ...settings, tileMinCoreOverlaps: 1 })
    expect(tiling.overlap).toBeGreaterThanOrEqual(least)
    expect(tiling.overlap).toBeLessThanOrEqual(most)
  })

  it('has no tile narrower than four overlaps, and no plan where the memory asks for one', () => {
    const pos = groundAndBlock(160, 2)
    const spans = ({ tiles }) =>
      tiles.flatMap(({ core: { a0, a1, b0, b1 } }) => [
        Math.min(a1, 161) - Math.max(a0, 1),
        Math.min(b1, 161) - Math.max(b0, 1),
      ])
    const smallest = (heapTarget) => plan(pos, { bytesFor: ({ samples }) => samples, heapTarget }).tiling
    expect(Math.min(...spans(smallest(pos.length / 3 / 6)))).toBeGreaterThanOrEqual(24)
    expect(smallest(26 * 26)).toBeNull()
  })
})

// Points with normals straight up, `at(i, rnd)` each.
function scattered(n, seed, at) {
  let s = seed
  const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
  const pos = new Float32Array(3 * n),
    nrm = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    pos.set(at(i, rnd), 3 * i)
    nrm[3 * i + 2] = 1
  }
  return { pos, nrm }
}

// meshHeap.js replays what the crate allocates and counts more per node than the crate takes
// (see there): the plan must hold every solve. Measured here: 0.39 to 0.73 of it.
describe('the heap of a real solve', () => {
  const few = terrain()
  const specks = terrain(2400, 3)
  for (let i = 0; i < 400; i++) specks.pos[3 * i + 2] = (i * 7919) % 31
  const crowded = terrain(40000, 5)
  for (let i = 0; i < 90000; i++) if (i % 3 < 2 && i % 2) crowded.pos[i] = 10 + crowded.pos[i] / 20
  // What fills the blocks of the solver's nodes worst: points far from one another, a
  // strip a few leaves wide, and a dense patch in a box that a few far points make large.
  const lone = scattered(600, 11, (_, rnd) => [rnd() * 40, rnd() * 40, rnd() * 40])
  const strip = scattered(40000, 13, (_, rnd) => [rnd() * 100, rnd(), rnd() / 20])
  const outliers = scattered(40300, 17, (i, rnd) =>
    i < 40000 ? [rnd() * 10, rnd() * 10, rnd() / 10] : [rnd() * 200 - 100, rnd() * 200 - 100, rnd() * 200 - 100],
  )

  it.each([
    ['a terrain', few, 7, 0.1],
    ['a terrain with specks', specks, 7, 0.1],
    ['a crowded corner', crowded, 7, 0.1],
    ['a surface that nothing trims', few, 5, 0],
    ['a crowded corner whose thinly covered ground is kept', crowded, 7, 0.1, 4],
    ['lone points far apart', lone, 8, 0.1],
    ['a thin strip', strip, 11, 0.1],
    ['a dense patch with far outliers', outliers, 10, 0.1],
  ])('stays within what the replay plans for %s', async (name, { pos, nrm }, depth, densityRatio, near = 0) => {
    // A module of its own: a heap keeps its largest size.
    vi.resetModules()
    const fresh = await import('../../wasm/mesh/mesh.js')
    const { memory } = await fresh.default({ module_or_path: wasm })
    const mesher = fresh.PoissonMesher.build(pos, nrm, new Float32Array(pos.length / 3).fill(1), depth, 4)
    while (mesher.solve_step());
    mesher.finish(0, densityRatio, 0.05, 0.01, 0, near, Float64Array.of(0, 0, 1), new Float64Array(0))
    const planned = poissonHeapBytes(octreeLoad(pos, poissonGrid(pos, depth), depth), 32, { open: !densityRatio })
    const share = memory.buffer.byteLength / planned
    // Above: the solver takes more than it did, towards what the plan holds. Far below:
    // the replay no longer follows the crate.
    expect(share).toBeLessThan(0.8)
    expect(share).toBeGreaterThan(0.35)
  })
})

describe('tiled Poisson', () => {
  // The order in which the solver makes its nodes is the order of the vertices, so a change
  // of it changes these bytes, and so does a change of what it sums that moves a vertex.
  it('gives for the same cloud the bytes it has always given', () => {
    const { pos, nrm } = saddle()
    const mesher = PoissonMesher.build(pos, nrm, new Float32Array(0), DEPTH, 4)
    while (mesher.solve_step());
    const bytes = mesher.finish(0, 0.1, 0.05, 0.01, 0, 0, new Float64Array(0), new Float64Array(0))
    mesher.free()
    expect(parseMeshBuffer(bytes).nTris).toBeGreaterThan(1000)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      '7cb849be6824469541df630bba75993a01887fd850196b32c33066949a124cd8',
    )
  })

  it('the grid is the one the crate builds for the samples itself', () => {
    const sub = terrain(3000)
    const grid = poissonGrid(sub.pos, DEPTH)
    const g = [...grid.origin, grid.leaf]
    const a = solve(sub),
      b = solve(sub, g)
    expect(b.nTris).toBe(a.nTris)
    expect(Array.from(b.pos)).toEqual(Array.from(a.pos))
  })

  it('tiles, cut and welded, give the whole solve’s surface with closed seams', () => {
    const sub = terrain()
    const grid = poissonGrid(sub.pos, DEPTH)
    const g = [...grid.origin, grid.leaf]
    // A heap model of one byte a sample: force four tiles.
    const plan = planMeshTiles(sub.pos, grid, octreeLoad(sub.pos, grid, DEPTH), {
      bytesFor: ({ samples }) => samples,
      oneSolveBytes: sub.pos.length / 3 - 1,
      heapTarget: Math.ceil(sub.pos.length / 3 / 3),
      overlapCells: 8,
    })
    expect(plan.tiles.length).toBeGreaterThanOrEqual(4)
    expect(plan.axes).toEqual([0, 1])
    const solveArgs = { depth: DEPTH, screening: 4, trimDist: 0, densityRatio: 0.1, holeAreaRatio: 0.05 }
    const share = {
      sub,
      grid,
      tiling: plan,
      solveArgs: { ...solveArgs, minComponentShare: 0 },
      medianSupport: supportMedian(sub.pos, sub.wgt, grid.leaf * 2 ** TRIM_DENSITY_BACKOFF),
    }
    const results = plan.tiles.map((_, i) => solveMeshTile(share, i, poissonFn))
    // What the join is planned to hold of the tiles' borders covers what they gave of them.
    const given = results.reduce((s, { seam }) => s + seam.cells.byteLength + seam.values.byteLength, 0)
    expect(given).toBeGreaterThan(0)
    expect(finishBytes(0, 0, bandCount(sub.pos, plan, grid))).toBeGreaterThan(given)
    const tiled = stitchMeshTiles(share, results, poissonFn.join)
    const whole = solve(sub, g)
    expect(mostUses(tiled.idx)).toBe(2)
    // Open edges along the seams, counted the same way in both meshes: the tiles add
    // next to none to what the one-piece solve has there (where the seams meet the
    // scene's own edge).
    const [tiledOpen, tiledBand] = openInBand(tiled, plan, grid)
    const [wholeOpen] = openInBand(whole, plan, grid)
    expect(tiledBand).toBeGreaterThan(1000)
    expect(tiledOpen - wholeOpen).toBeLessThan(0.005 * tiledBand)
    // The same surface (measured: median 0.007 leaf, 99th percentile 0.27, as with an
    // overlap of 16 — the tail is not the seams), and about as many triangles.
    const d = nearest(tiled.pos, whole.pos, grid.leaf)
    expect(d[Math.floor(d.length / 2)]).toBeLessThan(0.02 * grid.leaf)
    expect(d[Math.floor(d.length * 0.99)]).toBeLessThan(0.4 * grid.leaf)
    expect(Math.abs(tiled.idx.length / 3 - whole.nTris) / whole.nTris).toBeLessThan(0.02)
  })

  it('the support median is the one the crate trims against', () => {
    const sub = terrain(3000)
    const m = PoissonMesher.build(sub.pos, sub.nrm, new Float32Array(0), DEPTH, 4)
    for (let L = m.num_layers(), i = 0; i < L; i++) m.solve_step()
    m.finish(0, 0.1, 0.05, 0, 0, 0, new Float64Array(0), new Float64Array(0))
    const st = m.stats()
    m.free()
    const js = supportMedian(sub.pos, null, st[10] * 2 ** TRIM_DENSITY_BACKOFF)
    expect(Math.abs(js - st[9]) / st[9]).toBeLessThan(1e-9)
  })

  // A 4 × 4 hole in a flat square, the marks of its 32 triangles in the order below:
  // 1 left open by a tile, 2 filled by it, 3 of a band.
  it.each([
    ['is filled where only bands have it', [], 1],
    ['is filled where the tiles filled most of it', [...Array(9).fill(2), ...Array(7).fill(1)], 1],
    ['stays open where the tiles left most of it', [...Array(7).fill(2), ...Array(9).fill(1)], 0],
  ])('a hole that crosses a border %s, whole', (_name, said, holes) => {
    const side = 12
    const pos = new Float32Array(3 * (side + 1) ** 2)
    for (let y = 0; y <= side; y++) for (let x = 0; x <= side; x++) pos.set([x, y, 0], 3 * (y * (side + 1) + x))
    const idx = [],
      mark = []
    let inHole = 0
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++) {
        const at = y * (side + 1) + x
        idx.push(at, at + 1, at + side + 2, at, at + side + 2, at + side + 1)
        const hole = x >= 4 && x < 8 && y >= 4 && y < 8
        for (let k = 0; k < 2; k++) mark.push(hole ? (said[inHole++] ?? 3) : 0)
      }
    const out = joinOn(() => solver).fill({ pos, idx: Uint32Array.from(idx), mark: Uint8Array.from(mark) }, 0.5)
    expect(out.holes).toBe(holes)
    expect(out.held.reduce((n, h) => n + h, 0)).toBe(mark.length - (holes ? 0 : 32))
  })

  // Marching cubes can put the vertices of several lattice edges on one point, and two
  // solves put the vertex of one edge a little apart.
  it('welds the vertices of one lattice edge, at their mean, and no others', () => {
    const part = (pos, edges) => ({
      pos: Float32Array.from(pos.flat()),
      idx: Uint32Array.of(0, 1, 2),
      edges: Int32Array.from(edges.flat()),
      mark: Uint8Array.of(0),
    })
    const shared = [
      [5, 3, 3, 1],
      [5, 3, 3, 2],
    ]
    const out = stitchTiles([
      part(
        [
          [5, 3.25, 3],
          [5, 3, 3.5],
          [4, 3, 3],
        ],
        [...shared, [4, 3, 3, 1]],
      ),
      part(
        [
          [5, 3.75, 3],
          [5, 3, 3.5],
          [4, 3, 3],
        ],
        [...shared, [4, 3, 3, 2]],
      ),
    ])
    expect(out.pos.length / 3).toBe(4)
    expect(Array.from(out.idx)).toEqual([0, 1, 2, 0, 1, 3])
    expect(Array.from(out.pos.subarray(0, 3))).toEqual([5, 3.5, 3])
  })

  it('drops a piece by the samples it explains, not by its area', () => {
    // A large triangle pair near one sample, a small triangle near forty: the small one
    // is the surface, the large one the floater.
    const pos = new Float32Array([0, 0, 0, 5, 0, 0, 0, 5, 0, 5, 5, 0, 20, 20, 20, 20.5, 20, 20, 20, 20.5, 20])
    const idx = new Uint32Array([0, 1, 2, 1, 3, 2, 4, 5, 6])
    const samples = new Float32Array([0.1, 0, 0, ...Array.from({ length: 40 }, () => [20.1, 20.1, 20]).flat()])
    const out = dropSmallPieces(pos, idx, 0.1, { samples, reach: 1 })
    expect(out.pieces).toBe(2)
    expect(out.dropped).toBe(1)
    expect(Array.from(out.idx)).toEqual([0, 1, 2])
    expect(out.pos[0]).toBe(20)
  })
})

// The real solver as generateMesh's poissonFn (the worker's stagedPoisson, unstaged).
const poissonFn = ({
  pos,
  nrm,
  wgt,
  depth,
  screening,
  trimDist,
  densityRatio,
  holeAreaRatio,
  minComponentShare,
  medianSupport = 0,
  nearKeep = 0,
  up = null,
  grid,
  seam,
}) => {
  const w = wgt ?? new Float32Array(0)
  const m = grid
    ? PoissonMesher.build_on_grid(pos, nrm, w, depth, screening, Float64Array.from(grid))
    : PoissonMesher.build(pos, nrm, w, depth, screening)
  for (let L = m.num_layers(), i = 0; i < L; i++) m.solve_step()
  const bytes = m.finish(
    trimDist,
    densityRatio,
    holeAreaRatio,
    minComponentShare,
    medianSupport,
    nearKeep,
    Float64Array.from(up ?? []),
    Float64Array.from(seam ?? []),
  )
  const stats = m.stats()
  m.free()
  return { bytes, stats }
}
poissonFn.join = joinOn(() => solver)

// The most triangles at one edge.
const mostUses = (idx) => {
  const uses = new Map()
  for (let t = 0; t < idx.length; t += 3)
    for (let e = 0; e < 3; e++) {
      const p = idx[t + e],
        q = idx[t + ((e + 1) % 3)]
      const k = p < q ? `${p},${q}` : `${q},${p}`
      uses.set(k, (uses.get(k) ?? 0) + 1)
    }
  let most = 0
  for (const c of uses.values()) most = Math.max(most, c)
  return most
}

const openEdges = (idx, counts = () => true) => {
  const uses = new Map()
  for (let t = 0; t < idx.length; t += 3)
    for (let e = 0; e < 3; e++) {
      const p = idx[t + e],
        q = idx[t + ((e + 1) % 3)]
      const k = p < q ? `${p},${q}` : `${q},${p}`
      uses.set(k, (uses.get(k) ?? 0) + 1)
    }
  let open = 0
  for (const [k, c] of uses) if (c === 1 && counts(parseInt(k, 10))) open++
  return open
}

describe('the floating pieces of a large scene', () => {
  // Over the ground: a ball of points, a tree's crown, and specks of noise.
  const ground = terrain()
  const ball = (n, r, at) =>
    Array.from({ length: n }, (_, i) => {
      const [z, turn] = [1 - (2 * i + 1) / n, i * Math.PI * (3 - Math.sqrt(5))]
      const normal = [Math.sqrt(1 - z * z) * Math.cos(turn), Math.sqrt(1 - z * z) * Math.sin(turn), z]
      return [normal.map((v, k) => at[k] + r * v), normal]
    })
  const over = [
    ...ball(90, 1.2, [20, 15, 8]),
    ...Array.from({ length: 12 }, (_, i) => ball(12, 0.3, [3 + 3 * i, 6 + 18 * (i % 2), 6 + (i % 3)])).flat(),
  ]
  const dense = {
    count: ground.pos.length / 3 + over.length,
    pos: Float32Array.of(...ground.pos, ...over.flatMap(([p]) => p)),
    nrm: Float32Array.of(...ground.nrm, ...over.flatMap(([, n]) => n)),
  }
  it.each([
    ['its crown stays, the specks go', 1000, 2],
    ['both go in a scene that is not large', Infinity, 1],
    ['both would stay under a far smaller share', 200, 14],
  ])('%s', (_name, floaterLeaves, pieces) => {
    const planOctree = { depth: 7, leafScale: 1 }
    const { stats } = generateMesh(dense, poissonFn, { planOctree, colorize: false, floaterLeaves }).summary
    expect(stats.components - stats.componentsDropped).toBe(pieces)
  })
})

describe('generateMesh in tiles', () => {
  // A thick cloud over smooth ground, whose surface each tile places a little differently.
  it('leaves no opening along the seams of a thick cloud', () => {
    let s = 5
    const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
    const { pos, nrm } = terrain(20000)
    for (let i = 2; i < pos.length; i += 3) pos[i] += 3 * (rnd() - 0.5)
    const dense = { count: pos.length / 3, pos, nrm }
    const base = { depth: 7, colorize: false, removeFloaters: false }
    const tiles = { oneSolveBytes: 1, tileHeapBytes: 100e6, tileMinCoreOverlaps: 1 }
    const whole = generateMesh(dense, poissonFn, { ...base, tiles: 'off' })
    const tiled = generateMesh(dense, poissonFn, { ...base, ...tiles })
    expect(tiled.summary.tiles.count).toBeGreaterThanOrEqual(4)
    expect(mostUses(tiled.idx)).toBe(2)
    // Away from the terrain's own rim the one-piece surface has no open edge.
    const inland =
      ({ pos }) =>
      (v) =>
        pos[3 * v] > 3 && pos[3 * v] < 37 && pos[3 * v + 1] > 3 && pos[3 * v + 1] < 27
    expect(openEdges(whole.idx, inland(whole))).toBe(0)
    expect(openEdges(tiled.idx, inland(tiled))).toBe(0)
  }, 120_000)
  // The dense input of a terrain `{ pos, nrm }` without the samples `gap(x, y)` takes.
  const without = ({ pos, nrm }, gap) => {
    const keep = []
    for (let i = 0; i < pos.length / 3; i++) if (!gap(pos[3 * i], pos[3 * i + 1])) keep.push(i)
    const take = (from) => Float32Array.from(keep.flatMap((i) => [from[3 * i], from[3 * i + 1], from[3 * i + 2]]))
    return { count: keep.length, pos: take(pos), nrm: take(nrm) }
  }

  // Where the tiles meet, the distance trim takes away what it takes from one solve, and no
  // hole filling brings it back.
  it('trims by distance across a seam as in one piece', () => {
    const dense = without(terrain(20000), (x, y) => (x - 20) ** 2 + (y - 15) ** 2 < 16)
    const base = { depth: 7, colorize: false, distanceTrim: 3 }
    const tiles = { oneSolveBytes: 1, tileHeapBytes: 100e6, tileMinCoreOverlaps: 1 }
    const whole = generateMesh(dense, poissonFn, { ...base, tiles: 'off' })
    const tiled = generateMesh(dense, poissonFn, { ...base, ...tiles })
    const inGap = ({ pos }) => {
      let n = 0
      for (let i = 0; i < pos.length; i += 3) if ((pos[i] - 20) ** 2 + (pos[i + 1] - 15) ** 2 < 4) n++
      return n
    }
    expect(tiled.summary.tiles.count).toBeGreaterThanOrEqual(4)
    expect(inGap(whole)).toBe(0)
    expect(inGap(tiled)).toBe(0)
  })

  // Nothing bounds the extraction then; a surface that one tile alone has must still end
  // on the other's values. Near the samples: far from them the tiles extrapolate as each
  // will.
  it('leaves no opening along the seams with the trim off', () => {
    let s = 5
    const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
    const { pos, nrm } = terrain(6000)
    for (let i = 2; i < pos.length; i += 3) pos[i] += 3 * (rnd() - 0.5)
    const dense = { count: pos.length / 3, pos, nrm }
    const base = { depth: 6, trim: 'off', colorize: false, removeFloaters: false }
    // The plan counts an open surface as large in every tile as in the whole scene.
    const tiles = { oneSolveBytes: 1, tileHeapBytes: 1e12, tileMinCoreOverlaps: 1, memory64: true }
    const whole = generateMesh(dense, poissonFn, { ...base, tiles: 'off' })
    const tiled = generateMesh(dense, poissonFn, { ...base, ...tiles })
    const inland =
      ({ pos }) =>
      (v) =>
        pos[3 * v] > 3 && pos[3 * v] < 37 && pos[3 * v + 1] > 3 && pos[3 * v + 1] < 27 && Math.abs(pos[3 * v + 2]) < 8
    expect(tiled.summary.tiles.count).toBeGreaterThanOrEqual(2)
    expect(openEdges(tiled.idx, inland(tiled))).toBe(openEdges(whole.idx, inland(whole)))
  }, 120_000)

  // Each tile trims against the scene's median support, and the holes are filled over the
  // joined surface, so one that crosses a seam is judged whole. Auto with a vertical also
  // keeps thinly covered ground near its points, which closes these holes: a tile sees the
  // points that far past its core, so both tell the same.
  it.each([
    ['a depth set by hand', { depth: 7 }],
    ['Auto with a vertical', { planOctree: { depth: 7, leafScale: 1 }, up: [0, 0, 1] }],
  ])(
    'matches the one-piece mesh where holes cross the seams, at %s',
    (_name, settings) => {
      // A terrain with three holes in the samples, as dense input.
      let s = 11
      const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
      const pos = [],
        nrm = []
      while (pos.length < 3 * 20000) {
        const x = rnd() * 40,
          y = rnd() * 30
        if ((x - 13) ** 2 + (y - 15) ** 2 < 9 || (x - 27) ** 2 + (y - 9) ** 2 < 6 || (x - 20) ** 2 + (y - 22) ** 2 < 8)
          continue
        const gx = (2 / 6) * Math.cos(x / 6) * Math.cos(y / 8),
          gy = (-2 / 8) * Math.sin(x / 6) * Math.sin(y / 8)
        const m = Math.hypot(gx, gy, 1)
        pos.push(x, y, 2 * Math.sin(x / 6) * Math.cos(y / 8))
        nrm.push(-gx / m, -gy / m, 1 / m)
      }
      const dense = { count: pos.length / 3, pos: Float32Array.from(pos), nrm: Float32Array.from(nrm) }
      const base = { ...settings, colorize: false }
      const tiles = { oneSolveBytes: 1, tileHeapBytes: 100e6, tileMinCoreOverlaps: 1 }
      // The outline of the kept ground is the same in two tiles where each sees the points
      // twice its closing (12 leaves) past its core, and a cell of it.
      expect(prepareMesh(dense, { ...base, ...tiles }).tiling.overlap).toBeGreaterThanOrEqual(settings.up ? 26 : 12)
      const whole = generateMesh(dense, poissonFn, { ...base, tiles: 'off' })
      const tiled = generateMesh(dense, poissonFn, { ...base, ...tiles })
      const [o1, o2] = [openEdges(whole.idx), openEdges(tiled.idx)]
      expect(tiled.summary.tiles.count).toBeGreaterThanOrEqual(4)
      expect(tiled.summary.stats.holesFilled).toBe(whole.summary.stats.holesFilled)
      expect(Math.abs(tiled.count - whole.count) / whole.count).toBeLessThan(0.01)
      // Open edges: the surface's own borders (the holes, the scene's edge) in both; the
      // tiles add some where a hole crosses a seam (measured 774 vs 692, 4 tiles).
      expect(o2 - o1).toBeLessThan(0.15 * o1)
      // Tiles that overlap by twice the outline's closing are each most of this small scene:
      // five solves of it, which pass the default limit beside the other test files.
    },
    300_000,
  )
})
