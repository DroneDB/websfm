import { describe, it, expect, vi } from 'vitest'
import {
  maskIsolated,
  parseMeshBuffer,
  transferVertexColors,
  generateMesh,
  prepareMesh,
  meshInputCell,
  subsampleForMesh,
  predictMeshTriangles,
  autoMeshDepth,
  autoSolveDepth,
  meshDepthBasis,
  octreeWithin,
  solvedTriangles,
  resolveMeshDepth,
  wholeArgs,
  wholeTask,
  robustBox,
  estimatePointSpacing,
  parseMeshStats,
} from './mesh.js'
import { poissonHeapBytes } from './meshHeap.js'
import { HEAP64_BYTES, octreeLoad, solverFor } from './meshMemory.js'
import { poissonGrid } from './meshTiles.js'
import { removeIsolated } from './cloudEdit.js'
import { MESH_TUNING } from '../tuning.js'
import { MESH_DEFAULTS } from '../defaults.user.js'

// Encode a mesh into the wasm wire format (mirror of crates/mesh encode_mesh) so the
// parser can be round-tripped without the actual wasm.
function encodeMesh(pos, idx) {
  const nVerts = pos.length / 3
  const nTris = idx.length / 3
  const buf = new ArrayBuffer(8 + nVerts * 12 + nTris * 12)
  const dv = new DataView(buf)
  dv.setUint32(0, nVerts, true)
  dv.setUint32(4, nTris, true)
  let o = 8
  for (let i = 0; i < pos.length; i++) {
    dv.setFloat32(o, pos[i], true)
    o += 4
  }
  for (let i = 0; i < idx.length; i++) {
    dv.setUint32(o, idx[i], true)
    o += 4
  }
  return new Uint8Array(buf)
}

describe('parseMeshBuffer', () => {
  it('round-trips positions and indices', () => {
    const pos = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0])
    const idx = Uint32Array.from([0, 1, 2, 1, 3, 2])
    const bytes = encodeMesh(pos, idx)
    const m = parseMeshBuffer(bytes)
    expect(m.nVerts).toBe(4)
    expect(m.nTris).toBe(2)
    expect(Array.from(m.pos)).toEqual(Array.from(pos))
    expect(Array.from(m.idx)).toEqual(Array.from(idx))
  })

  it('handles an empty mesh (header of zeros)', () => {
    const bytes = new Uint8Array(8) // nVerts=0, nTris=0
    const m = parseMeshBuffer(bytes)
    expect(m.nVerts).toBe(0)
    expect(m.nTris).toBe(0)
    expect(m.pos.length).toBe(0)
    expect(m.idx.length).toBe(0)
  })

  it('parses at a non-zero byteOffset (subarray view)', () => {
    const pos = Float32Array.from([2, 3, 4])
    const idx = Uint32Array.from([0, 0, 0])
    const inner = encodeMesh(pos, idx)
    const padded = new Uint8Array(inner.length + 16)
    padded.set(inner, 16)
    const m = parseMeshBuffer(padded.subarray(16))
    expect(m.nVerts).toBe(1)
    expect(Array.from(m.pos)).toEqual([2, 3, 4])
  })
})

describe('transferVertexColors', () => {
  it('colours each vertex from the nearest dense point in-cell', () => {
    // Two dense points in distinct cells (cell=1): red at origin, blue at (5,0,0).
    const dense = {
      pos: Float32Array.from([0.1, 0.1, 0.1, 5.1, 0.0, 0.0]),
      col: Uint8Array.from([255, 0, 0, 0, 0, 255]),
    }
    // Vertices sitting in each cell.
    const meshPos = Float32Array.from([0.2, 0.2, 0.2, 5.0, 0.1, 0.0])
    const { col, misses } = transferVertexColors(meshPos, dense, 1.0, { searchRadius: 1 })
    expect(misses).toBe(0)
    expect(Array.from(col.slice(0, 3))).toEqual([255, 0, 0])
    expect(Array.from(col.slice(3, 6))).toEqual([0, 0, 255])
  })

  it('does not alias an out-of-bounds vertex onto another cell', () => {
    // Cell keys are packed as (dix·ny+diy)·nz+diz, so an out-of-range offset on one
    // axis lands on a *valid* key of the next. Poisson extrapolates past the cloud, so
    // mesh vertices outside it are routine — without a per-axis bounds check this
    // vertex would silently take the blue point's colour instead of missing.
    // Cloud spans cells x=0..1, y=z=0 ⇒ bx=by=bz=-1, nx=4, ny=nz=3.
    const dense = {
      pos: Float32Array.from([0.5, 0.5, 0.5, 1.5, 0.5, 0.5]),
      col: Uint8Array.from([255, 0, 0, 0, 0, 255]),
    }
    // (dix=1, diy=4, diz=1) packs to (1·3+4)·3+1 = 22, the same key as the blue point
    // at (dix=2, diy=1, diz=1). It is 3 cells away in y, so the honest answer is a miss.
    const meshPos = Float32Array.from([0.5, 3.5, 0.5])
    const { col, misses } = transferVertexColors(meshPos, dense, 1.0, { searchRadius: 1, grayFallback: [7, 8, 9] })
    expect(misses).toBe(1)
    expect(Array.from(col)).toEqual([7, 8, 9])
  })

  it('leaves vertices without a position gray, and does not stall on many of them', () => {
    // A NaN passes every range test and never equals itself, so each one went into the
    // cell index as a new key on one slot: quadratic, and a solve with NaN vertices never
    // finished colouring.
    const dense = { pos: Float32Array.from([0.5, 0.5, 0.5]), col: Uint8Array.from([255, 0, 0]) }
    const n = 20000
    const meshPos = new Float32Array(3 * (n + 1)).fill(NaN)
    meshPos.set([0.5, 0.5, 0.5], 3 * n)
    // Without the guard this call does not return (the test times out).
    const { col, misses, missed } = transferVertexColors(meshPos, dense, 1.0, { grayFallback: [7, 8, 9] })
    expect(misses).toBe(n)
    expect(missed[0]).toBe(1)
    expect(Array.from(col.slice(0, 3))).toEqual([7, 8, 9])
    expect(Array.from(col.slice(3 * n))).toEqual([255, 0, 0])
  })

  it('matches the whole-cloud Map rule: last point in a cell represents it', () => {
    // The transfer indexes only the cells the vertices read; it must pick exactly what
    // a Map over every dense point (Map.set in index order, last writer wins) picked.
    let s = 7
    const rnd = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296
    const nd = 4000,
      nv = 300,
      cell = 0.5
    const pos = Float32Array.from({ length: nd * 3 }, () => rnd() * 6) // ~1.7k cells ⇒ shared cells
    const col = Uint8Array.from({ length: nd * 3 }, (_, i) => (i * 37) & 255)
    const meshPos = Float32Array.from({ length: nv * 3 }, () => rnd() * 7 - 0.5) // some outside the cloud
    const { col: got, misses } = transferVertexColors(meshPos, { pos, col }, cell, {
      searchRadius: 1,
      grayFallback: [1, 2, 3],
    })
    // Reference: the old implementation's semantics, written out.
    const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`
    const rep = new Map()
    for (let i = 0; i < nd; i++) rep.set(key(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]), i)
    let refMisses = 0
    for (let v = 0; v < nv; v++) {
      const vx = meshPos[v * 3],
        vy = meshPos[v * 3 + 1],
        vz = meshPos[v * 3 + 2]
      let best = -1,
        bestD2 = Infinity
      for (let dz = -1; dz <= 1; dz++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const i = rep.get(key(vx + dx * cell, vy + dy * cell, vz + dz * cell))
            if (i === undefined) continue
            const d2 = (pos[i * 3] - vx) ** 2 + (pos[i * 3 + 1] - vy) ** 2 + (pos[i * 3 + 2] - vz) ** 2
            if (d2 < bestD2) {
              bestD2 = d2
              best = i
            }
          }
      const want = best >= 0 ? [col[best * 3], col[best * 3 + 1], col[best * 3 + 2]] : (refMisses++, [1, 2, 3])
      expect(Array.from(got.slice(v * 3, v * 3 + 3))).toEqual(want)
    }
    expect(misses).toBe(refMisses)
    expect(refMisses).toBeGreaterThan(0)
  })

  it('falls back to gray and counts a vertex with no dense point in range', () => {
    const dense = { pos: Float32Array.from([0, 0, 0]), col: Uint8Array.from([10, 20, 30]) }
    // Vertex far away (many cells off) with searchRadius 1 ⇒ miss.
    const meshPos = Float32Array.from([100, 100, 100])
    const { col, misses } = transferVertexColors(meshPos, dense, 1.0, { searchRadius: 1, grayFallback: [7, 8, 9] })
    expect(misses).toBe(1)
    expect(Array.from(col)).toEqual([7, 8, 9])
  })
})

describe('generateMesh', () => {
  const dense = {
    count: 2,
    pos: Float32Array.from([0, 0, 0, 1, 0, 0]),
    col: Uint8Array.from([255, 0, 0, 0, 255, 0]),
    nrm: Float32Array.from([0, 0, 1, 0, 0, 1]),
  }
  const empty = () => ({ bytes: new Uint8Array(8), stats: null })

  it('throws a clear error when normals are missing', () => {
    const noNrm = { count: 2, pos: dense.pos, col: dense.col }
    expect(() => generateMesh(noNrm, empty)).toThrow(/normals/i)
  })

  it('parses the injected solver output and colours vertices', () => {
    // The solver works relative to the input's bbox centre (0.5, 0, 0) and answers in
    // that frame; generateMesh adds the origin back.
    const pos = Float32Array.from([-0.5, 0, 0, 0.5, 0, 0, -0.5, 1, 0])
    const idx = Uint32Array.from([0, 1, 2])
    const poissonFn = () => ({ bytes: encodeMesh(pos, idx), stats: null })
    const m = generateMesh(dense, poissonFn, { mergeCell: 1, colorize: true }, () => {})
    expect(m.nVerts).toBe(3)
    expect(m.count).toBe(1) // triangles
    expect(Array.from(m.pos.slice(0, 6))).toEqual([0, 0, 0, 1, 0, 0])
    expect(m.col.length).toBe(9)
    // First vertex sits on the red dense point.
    expect(Array.from(m.col.slice(0, 3))).toEqual([255, 0, 0])
  })

  it('returns an empty mesh (with a run summary) when the solver yields nothing', () => {
    const m = generateMesh(dense, empty, { mergeCell: 1 }, () => {})
    expect(m.nVerts).toBe(0)
    expect(m.count).toBe(0)
    expect(m.col).toBeNull()
    expect(m.summary.depth).toBeGreaterThan(0)
  })

  it('maps the cleanup settings onto the solver options', () => {
    let seen = null
    const fn = (input) => {
      seen = input
      return empty()
    }
    generateMesh(dense, fn, { mergeCell: 0.5 }, () => {})
    // Defaults: gentle trim, hole refill, floaters removed, no distance trim.
    expect(seen.densityRatio).toBe(MESH_TUNING.trimRatio.gentle)
    expect(seen.holeAreaRatio).toBe(MESH_TUNING.holeAreaRatio)
    expect(seen.minComponentShare).toBeCloseTo(MESH_DEFAULTS.minPiecePct / 100)
    expect(seen.trimDist).toBe(0)

    generateMesh(dense, fn, { mergeCell: 0.5, trim: 'strong', fillHoles: false, removeFloaters: false }, () => {})
    expect(seen.densityRatio).toBe(MESH_TUNING.trimRatio.strong)
    expect(seen.holeAreaRatio).toBe(0)
    expect(seen.minComponentShare).toBe(0)

    // Hole refill only means something after a trim.
    generateMesh(dense, fn, { mergeCell: 0.5, trim: 'off', fillHoles: true }, () => {})
    expect(seen.densityRatio).toBe(0)
    expect(seen.holeAreaRatio).toBe(0)
  })

  it('ignores the retired trimFactor key (a saved workflow recipe still carries 6)', () => {
    let seen = null
    generateMesh(
      dense,
      (i) => {
        seen = i
        return empty()
      },
      { mergeCell: 0.5, trimFactor: 6, fillHoles: false },
      () => {},
    )
    expect(seen.trimDist).toBe(0)
  })

  // A clustered cloud with one far point: depth 1 over extent 10 ⇒ leaf 5. The robust
  // box and stray filter are switched off where the test is about something else.
  const clustered = () => ({
    count: 5,
    pos: Float32Array.from([0, 0, 0, 0.01, 0, 0, 0, 0.01, 0, 0.01, 0.01, 0, 10, 0, 0]),
    nrm: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    col: null,
  })
  const plain = { robustMargin: Infinity, isolatedCellLeaves: 0, colorize: false }

  it("subsamples to ~one point per leaf and carries each sample's point count as support", () => {
    let seen = null
    generateMesh(
      clustered(),
      (i) => {
        seen = i
        return empty()
      },
      { depth: 1, mergeCell: 0.001, ...plain },
      () => {},
    )
    expect(seen.pos.length / 3).toBe(2) // the four clustered points collapse to one
    expect([...seen.wgt].sort()).toEqual([1, 4])
  })

  it('samples a cloud as if its stray points had never been there', () => {
    // A square of 12 a side, and one point far off on either side of it: the box shrinks.
    const square = [...scatter(3000, [12, 12, 0.5])]
    const cloudOf = (xyz) => {
      const pos = Float32Array.from(xyz)
      return { count: pos.length / 3, pos, nrm: Float32Array.from(pos, (_, i) => (i % 3 === 2 ? 1 : 0)) }
    }
    const planOf = (xyz) => prepareMesh(cloudOf(xyz), { depth: 4, mergeCell: 0.01, robustMargin: Infinity })
    const clean = planOf(square)
    const strays = planOf([-9, 3, 0, ...square, 4, 25, 7])
    expect(clean.inCount).toBeLessThan(1000) // thinned
    expect(strays.origin).toEqual(clean.origin)
    expect(strays.sub).toEqual(clean.sub)
  })

  it('scales the distance trim with the subsampled input spacing, not the dense GSD', () => {
    // Input cell 5 ≫ mergeCell 0.001: a GSD-sized radius against samples 5 apart would
    // delete nearly every vertex of the surface.
    const d = clustered()
    let seen = null
    generateMesh(
      d,
      (i) => {
        seen = i
        return empty()
      },
      { depth: 1, mergeCell: 0.001, distanceTrim: 6, ...plain },
      () => {},
    )
    expect(seen.trimDist).toBeCloseTo(6 * meshInputCell(10, 1, MESH_TUNING.inputLeafCellsPerPoint), 9)
  })

  it('lowers a depth the input spacing cannot use, and logs why', () => {
    let seen = null
    const logs = []
    // Extent 1, spacing 0.1 ⇒ depth ceil(log2(10)) = 4 is all the spacing supports.
    const d = { count: 2, pos: Float32Array.from([0, 0, 0, 1, 0, 0]), nrm: Float32Array.from([0, 0, 1, 0, 0, 1]) }
    generateMesh(
      d,
      (i) => {
        seen = i
        return empty()
      },
      { depth: 10, mergeCell: 0.1, ...plain, minDepth: 2 },
      (m) => logs.push(m),
    )
    expect(seen.depth).toBe(4)
    expect(logs.some((l) => /depth 10 → 4/.test(l))).toBe(true)
  })

  it('leaves far stragglers out of the solve', () => {
    // 200 points on a unit square plus 2 points 1000 units away.
    const n = 202
    const pos = new Float32Array(n * 3)
    const nrm = new Float32Array(n * 3)
    for (let i = 0; i < 200; i++) {
      pos[i * 3] = (i % 20) / 20
      pos[i * 3 + 1] = Math.floor(i / 20) / 10
      nrm[i * 3 + 2] = 1
    }
    pos[200 * 3] = 1000
    pos[201 * 3 + 1] = -1000
    nrm[200 * 3 + 2] = 1
    nrm[201 * 3 + 2] = 1
    let seen = null
    generateMesh(
      { count: n, pos, nrm },
      (i) => {
        seen = i
        return empty()
      },
      { depth: 4, mergeCell: 0.1, isolatedCellLeaves: 0, colorize: false },
      () => {},
    ) // leaf 1/16 < spacing: no subsample
    expect(seen.pos.length / 3).toBe(200)
  })

  it('meshes a far-from-origin Float64 cloud in local coordinates and restores them exactly', () => {
    // Projected coordinates (UTM-like): f32 would round these to ~0.5 m.
    const E = 512345.123,
      N = 6123456.789
    const pos = Float64Array.from([E, N, 10, E + 1, N, 10, E, N + 1, 10, E + 1, N + 1, 10])
    const nrm = Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
    let seen = null
    const fn = (i) => {
      seen = i
      // Echo the first three input samples back as one triangle.
      return { bytes: encodeMesh(i.pos.slice(0, 9), Uint32Array.from([0, 1, 2])), stats: null }
    }
    const m = generateMesh({ count: 4, pos, nrm }, fn, { depth: 2, mergeCell: 0.25, ...plain }, () => {})
    for (const v of seen.pos) expect(Math.abs(v)).toBeLessThan(2)
    expect(m.pos).toBeInstanceOf(Float64Array)
    const want = [
      [E, N, 10],
      [E + 1, N, 10],
      [E, N + 1, 10],
      [E + 1, N + 1, 10],
    ]
    for (let v = 0; v < 3; v++) {
      const got = [m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2]]
      expect(want.some((w) => w.every((c, k) => Math.abs(c - got[k]) < 1e-6))).toBe(true)
    }
  })

  it('estimates the spacing when the cloud has no merge cell, and records it', () => {
    const n = 400
    const pos = new Float32Array(n * 3)
    const nrm = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (i % 20) * 0.3
      pos[i * 3 + 1] = Math.floor(i / 20) * 0.3
      nrm[i * 3 + 2] = 1
    }
    const m = generateMesh({ count: n, pos, nrm }, empty, { depth: 6, ...plain }, () => {})
    expect(m.summary.spacingSource).toBe('estimated')
    expect(m.summary.spacing).toBeCloseTo(0.3, 5)
  })
})

// Auto solves fine and simplifies to the triangle limit; a depth set by hand is the mesh asked.
describe('the size of a mesh', () => {
  // A flat sheet of 40 × 40 vertices, 3,042 triangles, as the solver returns it, over a
  // cloud of the same points.
  const side = 40
  const sheet = () => {
    const pos = new Float32Array(3 * side * side),
      idx = []
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++) {
        pos.set([x, y, 0], 3 * (y * side + x))
        if (x && y) {
          const a = (y - 1) * side + x - 1
          idx.push(a, a + 1, a + side + 1, a, a + side + 1, a + side)
        }
      }
    return { pos, idx: Uint32Array.from(idx) }
  }
  const dense = { count: side * side, pos: sheet().pos, nrm: new Float32Array(3 * side * side).fill(1) }
  // The solver answers relative to the input's bbox centre.
  const solver = () => {
    const { pos, idx } = sheet()
    return {
      bytes: encodeMesh(
        pos.map((v, i) => (i % 3 < 2 ? v - (side - 1) / 2 : v)),
        idx,
      ),
      stats: null,
    }
  }

  it.each([
    ["simplifies Auto's surface to the triangle limit, and says what was solved", { maxTriangles: 500 }, 500],
    ['leaves a surface within the limit as solved', { maxTriangles: 5000 }, 3042],
    ['leaves the surface of a depth set by hand as solved', { maxTriangles: 500, depth: 6 }, 3042],
  ])('%s', (_name, settings, count) => {
    const lines = []
    const m = generateMesh(dense, solver, { mergeCell: 1, ...settings }, (line) => lines.push(line))
    expect(m.count).toBe(count)
    expect(m.summary.solvedTriangles).toBe(3042)
    expect(m.idx.length).toBe(3 * count)
    expect(m.col === null || m.col.length === 3 * m.nVerts).toBe(true)
    expect(lines.some((l) => l.includes('simplified 3,042 solved triangles to 500'))).toBe(count === 500)
    // The open border of the sheet stays where it was.
    const xs = Array.from({ length: m.nVerts }, (_, i) => m.pos[3 * i])
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([expect.closeTo(0, 3), expect.closeTo(side - 1, 3)])
  })

  it('warns where the simplification stops above the limit', () => {
    // A tetrahedron: no collapse leaves a closed surface of fewer.
    const tetrahedron = () => ({
      bytes: encodeMesh(
        Float32Array.of(0, 0, 0, 9, 0, 0, 0, 9, 0, 0, 0, 9),
        Uint32Array.of(0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3),
      ),
      stats: null,
    })
    const lines = []
    generateMesh(dense, tetrahedron, { mergeCell: 1, maxTriangles: 1 }, (line, level) => lines.push([level, line]))
    expect(lines.filter(([level]) => level === 'warn').map(([, line]) => line)).toEqual([
      expect.stringMatching(/^Mesh: .*stopped at 4 of target 1/),
    ])
  })

  // A noisy object's cloud fills a far larger octree than its area says: the cap holds by the
  // octree. A depth set by hand is not touched.
  it.each([
    ["at Auto's lowest depth where no smaller leaf holds the cap", {}, 6],
    ['as asked where the depth is set by hand', { depth: 7 }, 7],
  ])('solves %s', (_name, more, depth) => {
    const side = 512
    const pos = new Float32Array(3 * side * side)
    for (let i = 0; i < side * side; i++) pos.set([i % side, Math.floor(i / side), 0], 3 * i)
    const cloud = { count: side * side, pos, nrm: new Float32Array(3 * side * side).fill(1) }
    const ctx = prepareMesh(cloud, { mergeCell: 1, trianglesPerNode: 1e9, ...more })
    expect([ctx.depth, ctx.leafScale]).toEqual([depth, 1])
  })

  // Leaves twice as large at the first triangle too many made the mesh twice as coarse.
  it('solves a cloud past the cap with leaves only as much larger as that takes', () => {
    const n = 50_000
    const cloud = { count: n, pos: scatter(n, [256, 256, 0]), nrm: new Float32Array(3 * n).fill(1) }
    const planOf = (trianglesPerNode) =>
      prepareMesh(cloud, { mergeCell: 1, trianglesPerNode, trianglesPerNoiseNode: 0 })
    const within = planOf(1)
    expect([within.depth, wholeArgs(wholeTask(within)).grid]).toEqual([7, undefined])
    const cap = MESH_TUNING.solveMaxTriangles
    // An octree of `over` times the cap at the leaves of the depth asked.
    for (const over of [0.995, 1.01, 1.4, 2.8, 3.5]) {
      const per = (over * cap) / within.load.nodes
      const ctx = planOf(per)
      const filled = (ctx.load.nodes * per) / cap
      expect(filled).toBeLessThanOrEqual(1)
      expect(filled).toBeGreaterThan(0.95)
      // On a plane the nodes fall with nearly the square of the leaf.
      const larger = ctx.leaf / within.leaf / Math.max(1, Math.sqrt(over))
      expect(larger).toBeGreaterThan(0.99)
      expect(larger).toBeLessThan(1.1)
      // The solver gets the leaves that the plan counted, on an octree of the depth it says.
      const { grid, depth } = wholeArgs(wholeTask(ctx))
      expect(depth).toBe(ctx.depth)
      if (ctx.leafScale > 1) expect(grid).toEqual([...ctx.grid.origin, ctx.grid.leaf])
      expect(Math.abs(ctx.grid.leaf / ctx.leaf - 1)).toBeLessThan(0.01)
    }
  })

  // Each pass over a large cloud takes seconds.
  it('reads the whole cloud at most twice for those leaves, after a part of it', () => {
    const n = 200_000
    const cloud = { count: n, pos: scatter(n, [1024, 1024, 0]), nrm: new Float32Array(3 * n).fill(1) }
    const lines = []
    const ctx = prepareMesh(cloud, { mergeCell: 1, trianglesPerNode: 15 }, (line) => lines.push(line))
    expect(ctx.leaf).toBeGreaterThan(2.5) // against 2 asked
    expect(lines.filter((line) => line.endsWith('by the whole cloud')).length).toBeLessThanOrEqual(2)
    expect(lines.some((line) => line.endsWith('by an eighth of the cloud'))).toBe(true)
  })

  // A share that fell at once with the first leaf the cap enlarged kept other pieces of the
  // same scene at one photo more.
  it.each([
    ['as set, up to so many samples', {}, [0.5, 0.999, 1], [1, 1, 1]],
    ['of so many samples past them, without a step', {}, [1.001, 1.01, 2, 8], [1 / 1.001, 1 / 1.01, 0.5, 0.125]],
    ['as set for a depth set by hand', { depth: 7 }, [1.001, 8], [1, 1]],
    ['of nothing where the pieces are kept', { removeFloaters: false }, [0.5, 8], [0, 0]],
  ])('judges the floating pieces by the share %s', (_name, more, times, parts) => {
    const n = 5000
    const cloud = { count: n, pos: scatter(n, [128, 128, 0]), nrm: new Float32Array(3 * n).fill(1) }
    const planOf = (floaterLeaves) => prepareMesh(cloud, { mergeCell: 1, ...more, floaterLeaves })
    const { inCount } = planOf(1)
    const shares = times.map((over) => planOf(inCount / over).minComponentShare / (MESH_DEFAULTS.minPiecePct / 100))
    parts.forEach((part, i) => expect(shares[i]).toBeCloseTo(part, 9))
  })

  // The area starts the search, the octree decides, both ways: a thick cloud fills more than
  // its area says and grows with a lower power, a sparse one less.
  it.each([
    ['larger where a surface fills more', 2, 3, false],
    ['larger where a cloud thick with noise fills more', 1.5, 3, false],
    ['smaller where it fills less', 2, 0.5, false],
    ['no smaller than those asked', 2, 0.1, true],
  ])('takes leaves %s than the area says', (_name, power, over, asked) => {
    const [finest, start] = [
      { depth: 11, leafScale: 1 },
      { depth: 10, leafScale: 1.2 },
    ]
    const size = ({ depth, leafScale }) => leafScale / 2 ** depth
    const made = vi.fn((octree) => ({ triangles: 1e6 * over * (size(start) / size(octree)) ** power }))
    const { octree, made: found } = octreeWithin(start, finest, made, 1e6)
    expect(octree === finest).toBe(asked)
    expect(found.triangles).toBeLessThanOrEqual(1e6)
    if (!asked) expect(found.triangles).toBeGreaterThan(0.95e6)
    expect(made.mock.calls.length).toBeLessThanOrEqual(3)
  })

  // The count is not even in the leaf: the last trial can be the worse one.
  it.each([
    ['the best of three passes', [3e6, 0.92e6, 1.01e6], 1, 3],
    ['a later one only where none held it', [3e6, 1.2e6, 1.1e6, 0.9e6], 3, 4],
    ['the leaves asked where nothing is counted', [0, 0], 1, 2],
  ])('takes, of leaves that hold the cap, %s', (_name, counts, taken, passes) => {
    const made = vi.fn(() => ({ triangles: counts[made.mock.calls.length - 1] }))
    const found = octreeWithin({ depth: 9, leafScale: 1.2 }, { depth: 11, leafScale: 1 }, made, 1e6)
    expect(found.made).toBe(made.mock.results[taken].value)
    expect(found.octree).toEqual(made.mock.calls[taken][0])
    expect(made).toHaveBeenCalledTimes(passes)
  })

  // Ground that few photos see is kept near its points: for Auto, and with a vertical to
  // tell it from what the solve makes past the last point.
  it.each([
    ['keeps thinly covered ground near its points in a scene with a vertical', { up: [0, 0, 1] }, true],
    ['does not without a vertical', {}, false],
    ['does not for a depth set by hand', { up: [0, 0, 1], depth: 6 }, false],
    ['does not with the trim off', { up: [0, 0, 1], trim: 'off' }, false],
    ['does not with Strong trimming, which is asked to remove it', { up: [0, 0, 1], trim: 'strong' }, false],
  ])('%s', (_name, more, kept) => {
    const { solveArgs } = prepareMesh(dense, { mergeCell: 1, ...more })
    expect(solveArgs.nearKeep > 0).toBe(kept)
    expect(solveArgs.up).toEqual(kept ? [0, 0, 1] : null)
  })

  it("solves at Auto's leaf up to 4 M triangles, or up to a larger limit, not to the limit itself", () => {
    // 2^13 points a side at spacing 1: two spacings a leaf is depth 12, capped by the solve.
    const basis = { count: 2 ** 26, spacing: 1, extent: 2 ** 13 }
    const leafOf = (maxTriangles) => autoSolveDepth(basis, { leafSpacings: 2, maxTriangles }).leaf
    expect(leafOf(350_000)).toBe(leafOf(4_000_000))
    expect(leafOf(350_000)).toBe(autoMeshDepth(basis, { leafSpacings: 2, maxTriangles: 4_000_000 }).leaf)
    expect(leafOf(350_000) / leafOf(8_000_000)).toBeCloseTo(Math.SQRT2, 6)
  })
})

describe('the octree that the plan of a mesh counted', () => {
  const n = 4000
  const pos = scatter(n, [120, 90, 3])
  const dense = { count: n, pos, nrm: new Float32Array(3 * n).fill(1) }

  it.each([
    ['comes with one solve: it is that of its very samples', {}],
    // The plan of a tile is a bound, not the count of its samples.
    ['does not come with a tile', { oneSolveBytes: 1, tileHeapBytes: 400e6, tileMinCoreOverlaps: 1 }],
  ])('%s', (_name, tiles) => {
    const solves = []
    const stub = (args) => (solves.push(structuredClone(args)), { bytes: new Uint8Array(8), stats: null })
    stub.join = { march: () => new Uint8Array(8), fill: () => ({ holes: 0, held: new Uint8Array(0) }) }
    generateMesh(dense, stub, { depth: 6, mergeCell: 1, ...tiles }, () => {})
    expect(solves.length > 1).toBe('oneSolveBytes' in tiles)
    for (const { pos, depth, load, tile } of solves) {
      const { samples, nodes, entries, levels } = octreeLoad(pos, poissonGrid(pos, depth), depth)
      expect(load).toEqual(tile ? undefined : { samples, nodes, entries, levels })
    }
  })
})

describe('resolveMeshDepth', () => {
  it('keeps the requested depth while the spacing supports it', () => {
    expect(resolveMeshDepth(8, 100, 0.01).depth).toBe(8) // supports 14
  })
  it('lowers it to what the spacing supports, never below minDepth', () => {
    expect(resolveMeshDepth(10, 100, 1)).toEqual({ depth: 7, needed: 7 }) // ceil(log2 100)
    expect(resolveMeshDepth(10, 4, 1, { minDepth: 5 }).depth).toBe(5)
    expect(resolveMeshDepth(3, 4, 1, { minDepth: 5 }).depth).toBe(3) // floor is the request when it is below minDepth
  })
})

describe('robustBox', () => {
  it('excludes far stragglers but keeps a margin around the bulk', () => {
    const pos = new Float64Array(1000 * 3)
    for (let i = 0; i < 998; i++) {
      pos[i * 3] = i / 998
      pos[i * 3 + 1] = (i % 7) / 7
    }
    pos[998 * 3] = 500
    pos[999 * 3 + 2] = -500
    const b = robustBox(pos)
    expect(b.max[0]).toBeLessThan(2)
    expect(b.min[2]).toBeGreaterThan(-2)
    expect(b.max[0]).toBeGreaterThan(1) // the real extent survives with margin
  })
  it('gives a thin axis the margin of the largest one', () => {
    // Near-planar: z noise of ±0.001 across a 10 × 10 extent.
    const pos = new Float64Array(500 * 3)
    for (let i = 0; i < 500; i++) {
      pos[i * 3] = (i % 25) / 2.5
      pos[i * 3 + 1] = Math.floor(i / 25) / 2
      pos[i * 3 + 2] = (((i * 37) % 11) - 5) * 2e-4
    }
    const b = robustBox(pos)
    expect(b.max[2] - b.min[2]).toBeGreaterThan(4)
  })
})

describe('estimatePointSpacing', () => {
  it('returns the median nearest-neighbour distance of a regular grid', () => {
    const pos = new Float32Array(30 * 30 * 3)
    for (let i = 0; i < 900; i++) {
      pos[i * 3] = (i % 30) * 0.02
      pos[i * 3 + 1] = Math.floor(i / 30) * 0.02
    }
    expect(estimatePointSpacing(pos)).toBeCloseTo(0.02, 6)
  })
  it('returns 0 for fewer than two points', () => {
    expect(estimatePointSpacing(new Float32Array(3))).toBe(0)
  })
})

describe('parseMeshStats', () => {
  it('names the crate stats vector, and passes null through', () => {
    const s = parseMeshStats(Float64Array.from([10, 1, 2, 3, 4, 5, 6, 7, 8, 9.5, 0.25]))
    expect(s).toMatchObject({ extractedTris: 10, holesFilled: 3, components: 5, keptTris: 8, leafWidth: 0.25 })
    expect(parseMeshStats(null)).toBeNull()
  })
})

describe('meshInputCell', () => {
  it('ties the input cell to the octree leaf width (extent / 2^depth)', () => {
    expect(meshInputCell(8, 3, 1)).toBeCloseTo(1) // 8 / 2^3
    expect(meshInputCell(8, 3, 2)).toBeCloseTo(2) // ×2 leaf cells per point
  })

  it('returns 0 for a degenerate cloud or non-positive depth', () => {
    expect(meshInputCell(0, 8)).toBe(0)
    expect(meshInputCell(1, 0)).toBe(0)
  })
})

describe('subsampleForMesh', () => {
  it('averages points + renormalises normals within a cell, and counts them', () => {
    // Two points in one cell (cell=1), one in another; opposing-ish normals average.
    const pos = Float32Array.from([0.2, 0, 0, 0.8, 0, 0, 5, 0, 0])
    const nrm = Float32Array.from([0, 0, 1, 0, 1, 0, 1, 0, 0])
    const { pos: outPos, nrm: outNrm, wgt } = subsampleForMesh(pos, nrm, 1)
    expect(outPos.length / 3).toBe(2)
    const mi = Math.abs(outPos[0] - 0.5) < 1e-4 ? 0 : 1
    expect(outPos[mi * 3]).toBeCloseTo(0.5)
    expect(wgt[mi]).toBe(2)
    expect(wgt[1 - mi]).toBe(1)
    // Every emitted normal is unit length.
    for (let i = 0; i < outNrm.length / 3; i++) {
      const mag = Math.hypot(outNrm[i * 3], outNrm[i * 3 + 1], outNrm[i * 3 + 2])
      expect(mag).toBeCloseTo(1)
    }
  })

  it('adds up a cell that the points come back to, without the points left out', () => {
    // By cell: A, B, A, A, B, B; the third and the last are left out.
    const pos = Float32Array.from([0.25, 5.5, 0.5, 0.75, 5, 5].flatMap((x) => [x, 0, 0]))
    const nrm = Float32Array.from([0, 1, 2, 0, 1, 2].flatMap((d) => [+(d === 0), +(d === 1), +(d === 2)]))
    const r = subsampleForMesh(pos, nrm, 1, [0, 0, 0], Uint8Array.of(1, 1, 0, 1, 1, 0))
    expect([...r.pos]).toEqual([0.5, 0, 0, 5.25, 0, 0])
    expect([...r.nrm]).toEqual([1, 0, 0, 0, 1, 0])
    expect([...r.wgt]).toEqual([2, 2])
  })

  // A large cloud fills more cells at a fine leaf than a Map holds (2^24).
  it('makes a sample of each of more than 2^24 cells', () => {
    const [w, h] = [4200, 4000]
    const pos = new Float32Array(3 * w * h),
      nrm = new Float32Array(3 * w * h)
    for (let i = 0; i < w * h; i++) {
      pos[3 * i] = (i % w) + 0.5
      pos[3 * i + 1] = Math.floor(i / w) + 0.5
      nrm[3 * i + 2] = 1
    }
    const r = subsampleForMesh(pos, nrm, 1)
    expect(r.wgt.length).toBe(w * h)
    expect([r.pos[0], r.pos[1], r.pos.at(-3), r.pos.at(-2)]).toEqual([0.5, 0.5, w - 0.5, h - 0.5])
  }, 120_000)

  it('keeps every point when cell <= 0, relative to the origin, with unit support', () => {
    const pos = Float64Array.from([100.5, 200.25, 3])
    const nrm = Float32Array.from([0, 0, 1])
    const r = subsampleForMesh(pos, nrm, 0, [100, 200, 0])
    expect([...r.pos]).toEqual([0.5, 0.25, 3])
    expect(r.nrm).toBe(nrm)
    expect([...r.wgt]).toEqual([1])
  })
})

// A flat square of side L sampled at spacing s holds (L/s)² points, and a depth-d octree
// over it covers exactly (2^d)² leaves while a leaf is wider than s.
const square = (side, spacing) => ({ count: (side / spacing) ** 2, spacing, extent: side })

describe('predictMeshTriangles', () => {
  const per = MESH_TUNING.trianglesPerLeaf
  it('counts the covered leaves of a flat square, at most one per point', () => {
    const sq = square(1024, 1) // 1,048,576 points
    expect(predictMeshTriangles(6, sq)).toBe(Math.round(per * 4 ** 6))
    expect(predictMeshTriangles(10, sq)).toBe(Math.round(per * 4 ** 10)) // leaf = spacing
    expect(predictMeshTriangles(12, sq)).toBe(Math.round(per * sq.count)) // finer than the points
    expect(predictMeshTriangles(8, { count: 0, spacing: 1, extent: 1 })).toBe(0)
  })
  it('grows four times a level', () => {
    const sq = square(3000, 0.37)
    for (let d = 6; d < 12; d++) {
      expect(predictMeshTriangles(d + 1, sq) / predictMeshTriangles(d, sq)).toBeCloseTo(4, 2)
    }
  })
})

describe('solvedTriangles', () => {
  // Octrees counted at a leaf, and the triangles their solves made (millions).
  it.each([
    ['a synthetic zoo', 8.721, 1.654, 3.955],
    ['a quarry', 6.623, 1.325, 2.827],
    ['a flat survey with trees', 5.942, 1.141, 2.961],
    ['a noisy beach', 11.479, 1.636, 6.488],
    ['an object in a noisy setting', 13.13, 1.629, 8.296],
    ['the same at the leaves of the cap', 7.154, 1.027, 4.979],
  ])('is within a quarter of what %s makes, and its margin covers it', (_name, nodes, samples, made) => {
    const counted = solvedTriangles({ nodes: 1e6 * nodes, samples: 1e6 * samples }) / 1e6
    expect(Math.abs(counted / made - 1)).toBeLessThan(0.25)
    expect(counted * MESH_TUNING.solvedTrianglesMargin).toBeGreaterThan(made)
  })
})

describe('autoMeshDepth', () => {
  const sq = square(1024, 1)
  it('aims at leaves of `leafSpacings` point spacings', () => {
    // 1024 / (8·1) = 128 = 2^7
    expect(autoMeshDepth(sq, { leafSpacings: 8, maxTriangles: 1e9 })).toMatchObject({
      depth: 7,
      leaf: 8,
      limit: 'spacing',
    })
    expect(autoMeshDepth(sq, { leafSpacings: 4, maxTriangles: 1e9 }).depth).toBe(8)
    expect(autoMeshDepth(sq, { leafSpacings: 16, maxTriangles: 1e9 }).depth).toBe(6)
    // Rounds in octaves: 1024 / 11 = 93 is nearer 2^7 than 2^6.
    expect(autoMeshDepth(sq, { leafSpacings: 11, maxTriangles: 1e9 }).depth).toBe(7)
  })
  // A level less at the first triangle too many made the leaves twice as large.
  it.each([0.99, 1.01, 1.17, 1.99, 3.9, 4.1, 17])(
    'makes the leaves only as much larger as a mesh of %d times the triangle limit takes',
    (over) => {
      const { count, spacing, extent } = square(16384, 1) // wants depth 11 at leafSpacings 8
      const limit = predictMeshTriangles(11, { count, spacing, extent }) / over
      const a = autoMeshDepth({ count, spacing, extent }, { leafSpacings: 8, maxTriangles: limit })
      expect(a.leaf).toBeCloseTo(8 * Math.sqrt(Math.max(1, over)), 3)
      expect(a.leaf).toBeCloseTo((extent / 2 ** a.depth) * a.leafScale, 9)
      expect([1 <= a.leafScale && a.leafScale < 2, a.limit, a.wanted]).toEqual([
        true,
        over > 1 ? 'triangles' : 'spacing',
        11,
      ])
    },
  )
  it('stays within its depth range, and falls back when it cannot see the cloud', () => {
    const [lo, hi] = MESH_TUNING.autoDepthRange
    expect(autoMeshDepth(square(64, 1), { leafSpacings: 8, maxTriangles: 1e9 })).toMatchObject({
      depth: lo,
      limit: 'range',
    })
    expect(autoMeshDepth(square(1e6, 1), { leafSpacings: 1, maxTriangles: 1e15 })).toMatchObject({
      depth: hi,
      limit: 'range',
    })
    expect(autoMeshDepth({ count: 1e6, spacing: 0, extent: 10 })).toMatchObject({
      depth: MESH_TUNING.autoDepthFallback,
      limit: 'unknown',
    })
  })
  it('scales with the block: a larger cloud at the same spacing never gets a shallower depth', () => {
    let prev = 0
    for (const side of [200, 800, 3200, 12800, 51200]) {
      const d = autoMeshDepth(square(side, 1), MESH_DEFAULTS).depth
      expect(d).toBeGreaterThanOrEqual(prev)
      prev = d
    }
  })
})

describe('meshDepthBasis', () => {
  it('measures what the run keeps: the robust core, not far stragglers', () => {
    const n = 10000
    const pts = new Float64Array(n * 3)
    for (let i = 0; i < n; i++) {
      pts[i * 3] = (i % 100) * 0.1 // 0 … 9.9
      pts[i * 3 + 1] = Math.floor(i / 100) * 0.05 // 0 … 4.95
      pts[i * 3 + 2] = 0
    }
    pts[0] = 1e6 // one straggler far away
    const b = meshDepthBasis(pts, { count: 1e6, spacing: 0.1 })
    expect(b.extent).toBeCloseTo(9.9, 6)
    expect(b.count).toBe(Math.round((1e6 * (n - 1)) / n))
    expect(b.spacing).toBe(0.1)
    expect(meshDepthBasis(new Float64Array(0), { count: 5 }).extent).toBe(0)
  })
})

// `n` points over a box, from a fixed seed.
function scatter(n, size, seed = 1) {
  let s = seed
  const rnd = () => (s = (Math.imul(s, 48271) >>> 0) % 2147483647) / 2147483647
  return Float32Array.from({ length: 3 * n }, (_, i) => rnd() * size[i % 3])
}

describe('maskIsolated', () => {
  it('leaves out the points removeIsolated does', () => {
    const pos = scatter(1200, [60, 60, 20])
    const cloud = { count: 1200, pos }
    const keep = new Uint8Array(1200).fill(1)
    const lone = maskIsolated(pos, keep, 2)
    const kept = pos.filter((_, i) => keep[Math.floor(i / 3)])
    const expected = removeIsolated(cloud, { cell: 2 })
    expect(lone).toBeGreaterThan(100)
    expect(lone).toBe(1200 - expected.count)
    expect(kept).toEqual(expected.pos)
  })

  it('judges a cell by its points, however they are ordered, and a point left out before by none', () => {
    // Cells far apart with one to four points, in turns; the last point is out already.
    const xs = [0, 10, 20, 30, 10, 20, 30, 20, 30, 30, 0]
    const keep = Uint8Array.from(xs, (_, i) => (i < 10 ? 1 : 0))
    expect(maskIsolated(Float32Array.from(xs.flatMap((x) => [x, 0, 0])), keep, 1)).toBe(3)
    expect([...keep]).toEqual(xs.map((x, i) => (x >= 20 && i < 10 ? 1 : 0)))
  })

  it('takes out the points at infinity where they make the cell endless', () => {
    const keep = new Uint8Array(4).fill(1)
    expect(maskIsolated(Float32Array.of(0, 0, 0, 1, 0, 0, 2, 0, 0, Infinity, 0, 0), keep, Infinity)).toBe(1)
    expect([...keep]).toEqual([1, 1, 1, 0])
  })

  it('leaves the cloud as it is when no point would stay', () => {
    const keep = new Uint8Array(2).fill(1)
    expect(maskIsolated(Float32Array.of(0, 0, 0, 50, 50, 50), keep, 1)).toBe(0)
    expect([...keep]).toEqual([1, 1])
  })
})

describe('octreeLoad', () => {
  const box = (from, to, visit) => {
    for (let x = from[0]; x <= to[0]; x++)
      for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) visit([x, y, z])
  }
  const around = (p, visit) =>
    box(
      p.map((v) => v - 2),
      p.map((v) => v + 2),
      visit,
    )
  const counts = (nodes) => {
    const places = new Set()
    let entries = 0
    for (const c of nodes.values())
      around(c, (o) => {
        places.add(o.join())
        if (nodes.has(o.join())) entries++
      })
    return { nodes: nodes.size, entries, places: places.size }
  }
  // Every level as the solver builds it: the cells within two of a sample's, and above a
  // node four cells an axis around its own, on the side it lies in it.
  const levelsOf = (cells, depth) => {
    let nodes = new Map()
    for (const cell of cells) around(cell, (c) => nodes.set(c.join(), c))
    const levels = [nodes]
    for (let l = 1; l <= depth; l++) {
      const above = new Map()
      for (const c of nodes.values()) {
        const from = c.map((v) => (v % 2 ? (v - 1) / 2 - 1 : v / 2 - 2))
        box(
          from,
          from.map((v) => v + 3),
          (o) => above.set(o.join(), o),
        )
      }
      levels.push((nodes = above))
    }
    return levels
  }

  it.each([
    ['flat', 150, [30, 40, 3]],
    ['upright', 150, [2, 25, 45]],
    ['a cube', 150, [12, 12, 12]],
    ['single points far apart', 25, [90, 70, 80]],
    ['one point', 1, [0, 0, 0]],
  ])('counts every level of %s', (_name, n, size) => {
    const pos = scatter(n, size)
    const cells = Array.from({ length: n }, (_, i) => [0, 1, 2].map((k) => Math.floor(pos[3 * i + k] + 1)))
    const load = octreeLoad(pos, { origin: [-1, -1, -1], leaf: 1 }, 3)
    const nodes = levelsOf(cells, 3)
    expect(load.samples).toBe(n)
    expect(load.levels).toMatchObject(nodes.map(counts))
    expect(load).toMatchObject({ nodes: load.levels[0].nodes, entries: load.levels[0].entries })
    // The columns of a region, along the two longest axes: never fewer than there are.
    const [a, b] = load.axes
    const inside = (c) => c[a] >= 5 && c[a] < 20 && c[b] < 12
    const part = load.loadIn(5, 20, -Infinity, 12)
    const least = levelsOf(
      cells.filter((c) => c[a] >= 7 && c[a] < 18 && c[b] < 10),
      3,
    ).map(counts)
    expect(part.nodes).toBe([...nodes[0].values()].filter(inside).length)
    part.levels.forEach((level, l) => {
      for (const key of ['nodes', 'entries', 'places'])
        expect(level[key], `${key} of level ${l}`).toBeGreaterThanOrEqual(least[l].nodes && least[l][key])
    })
    expect(load.loadIn(-Infinity, Infinity, -Infinity, Infinity).levels).toEqual(load.levels)
  })

  it('counts the lists of samples that outgrow their first four places, and those near a node', () => {
    // Nine samples in one cell and three in another: with the mark of the node, 16 places.
    const pos = Float32Array.from([...Array(9).fill([0.5, 0.5, 0.5]), ...Array(3).fill([8.5, 0.5, 0.5])].flat())
    const { levels } = octreeLoad(pos, { origin: [-1, -1, -1], leaf: 1 }, 5)
    expect(levels[0]).toMatchObject({ ids: 16, crowd: 12 })
    // All in one cell at last.
    expect(levels.at(-1)).toMatchObject({ ids: 16, crowd: 12 })
  })
})

describe('the memory of a solve', () => {
  // Peak heaps (MB) of the former solver, which kept its nodes in tables: the plan is still
  // fitted to them, as tiles are cut by it (meshTiles.test.js holds the present solver's
  // heaps against it). Of the 32- and the 64-bit build in Chrome 159 (null: not held), the
  // samples, and nodes/entries/places/ids/crowd of every level of octreeLoad: aerial scenes at
  // depths 8 and 9, an object at 7 and 8 and a surface with single points around it.
  const MEASURED = [
    [
      727,
      944,
      77427,
      '309434/32899432/517999/12648/189 84459/9043789/140025/105672/513 23371/2443231/41599/112520/1863 7241/724267/14497/111792/10206 2694/252780/6262/110112/44955 1204/104770/3300/114096/77427 672/53940/2112/95296/77427 497/37961/1705/115712/77427 392/28594/1452/131072/77427',
    ],
    [
      2677,
      3385,
      186814,
      '1092209/110452837/1973260/4128/189 325388/34517288/532821/263424/378 86836/9215212/144033/283552/1620 24090/2500794/42697/281904/6615 7337/731323/14364/277872/27297 2601/242927/5989/276616/110862 1209/104521/3261/279392/186814 679/54317/2123/262176/186814 497/37961/1705/294944/186814 392/28594/1452/262176/186814',
    ],
    [
      1934,
      2480,
      204711,
      '869002/100584052/1121065/48960/216 159459/18586295/211128/251560/513 31818/3577202/48420/293544/2106 7917/838049/14421/298168/14256 2519/243897/5611/294904/88776 1041/90145/2857/276040/204711 561/43989/1849/294928/204711 392/28594/1452/262160/204711',
    ],
    [
      3804,
      4448,
      129000,
      '1449970/107990146/5247782/91072/378 1032822/110683686/1438931/169480/756 199483/23408903/248055/179592/1944 35215/3936181/49931/186232/5238 7567/782815/13271/191864/18171 2233/209505/5017/205448/66609 949/80697/2669/228672/129000 561/43989/1849/200976/129000 392/28594/1452/132096/129000',
    ],
    [
      3159,
      3930,
      302712,
      '1321032/135124844/2343125/11376/162 388173/40795993/646282/457120/405 105488/11062688/176583/457816/1701 29379/3022643/51904/444232/7317 9095/905013/17677/436040/29268 3199/301629/7155/428672/94338 1351/117885/3575/419720/267192 749/60929/2277/394248/302712 497/37961/1705/458760/302712 392/28594/1452/524296/302712',
    ],
    [
      3304,
      4125,
      285370,
      '1396849/147971533/2320422/80568/216 368984/40318802/575885/380752/486 91815/9933619/148006/417912/1809 24407/2564337/42833/412472/8721 7459/748785/14780/406016/34101 2733/256903/6321/405112/139536 1211/105615/3311/395880/285370 672/53940/2112/348416/285370 497/37961/1705/462848/285370 392/28594/1452/524288/285370',
    ],
    [
      null,
      12540,
      644398,
      '4290873/460118607/6596473/136776/216 945180/111457816/1169402/770944/540 165417/19325275/217382/915296/2025 32603/3668519/49346/930392/13905 8022/849882/14549/926408/96525 2533/245217/5629/942248/445230 1042/90214/2858/894776/644398 561/43989/1849/917512/644398 392/28594/1452/1048584/644398',
    ],
  ].map(([mb32, mb64, samples, text]) => {
    const levels = text.split(' ').map((level) => {
      const [nodes, entries, places, ids, crowd] = level.split('/').map(Number)
      return { nodes, entries, places, ids, crowd }
    })
    const [{ nodes, entries }] = levels
    return [nodes, { samples, nodes, entries, levels }, { 32: mb32, 64: mb64 }]
  })

  it.each(MEASURED)(
    'covers the former solver’s heap of %i nodes, with a third to spare at most',
    (_nodes, load, measured) => {
      for (const bits of [32, 64]) {
        if (measured[bits] == null) continue
        const share = (measured[bits] * 1e6) / poissonHeapBytes(load, bits)
        expect(share).toBeLessThan(1)
        expect(share).toBeGreaterThan(0.75)
      }
    },
  )

  it.each(MEASURED)('has a solver for %i nodes, the 32-bit one only where it holds them', (_nodes, load, measured) => {
    const { bits, bytes } = solverFor(load, true)
    if (measured[32] == null) expect(bits).toBe(64)
    expect(bytes).toBe(poissonHeapBytes(load, bits))
    expect(bytes).toBeLessThanOrEqual(HEAP64_BYTES)
    expect(solverFor(load, false).bytes).toBe(bits === 32 ? bytes : Infinity)
  })

  it('takes more where nothing trims the surface', () => {
    const load = MEASURED[0][1]
    // The former solver took 9.1 GB of the 64-bit build, and its 32-bit one ran out. Another block
    // of that depth, with half as much again of surface to go on, passed the 17.2 GB there are.
    expect(poissonHeapBytes(load, 64, { open: true })).toBeGreaterThan(17.2e9)
    expect(poissonHeapBytes(load, 64, { open: true })).toBeLessThan(19e9)
    expect(solverFor(load, true).bits).toBe(32)
    expect(solverFor(load, true, { open: true }).bits).toBe(64)
  })
})
