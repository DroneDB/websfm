// The staged screened Poisson solve as a worker runs it, on any build of the solver
// (mesh.js, meshThreads.worker.js).

import { msg } from '../../core/i18n/msg.js'

// Relative cost of the staged phases, for an honest progress fraction. A multigrid
// layer costs ~3× the one before it (nodes grow with the surface area at each level);
// the octree build and the extraction + cleanup scale like a share of the finest
// layer. Measured on the depth-8 bench terrain (crates/mesh/tests/bench_phases.rs,
// 2026-10-07): coarse layers ~0.6 s, finest 6.8 s, build 1.2 s, extraction 2.4 s.
const LAYER_GROWTH = 3
const BUILD_SHARE = 0.15 // × the finest layer's cost
const EXTRACT_SHARE = 0.4 // × the finest layer's cost

// What the join of a solve in tiles takes of the crate (core/products/mesh.js
// stitchMeshTiles): the marching cubes of the bands between the tiles with the trim's
// judgement (its buffer, read there), and the hole filling over the joined surface.
// `wasm()`: the module that takes the next call.
export const joinOn = (wasm) => ({
  march: ({ cells, values, grid, pos, nrm, wgt, trim }) =>
    wasm().march_cells(cells, values, Float64Array.from(grid), pos, nrm, wgt, Float64Array.from(trim)),
  fill: ({ pos, idx, mark }, ratio) => {
    const out = wasm().fill_holes(pos, idx, mark, ratio)
    return { holes: new DataView(out.buffer, out.byteOffset, 4).getUint32(0, true), held: out.subarray(4) }
  },
})

// Drive the staged Poisson solve, emitting progress between multigrid layers. Injected
// into core `generateMesh` as its `poissonFn`. Runs synchronously — the worker thread
// blocks here, but each `emit` posts a message that the MAIN thread paints as it
// arrives, so the bar advances per layer instead of freezing on one opaque call. Cancel
// is still a hard `terminateAll` (the worker can't service messages mid-solve); staging
// just bounds each blocking chunk to one layer. `mesher.free()` releases the wasm-side
// octree in a finally. Returns { bytes, stats } (stats: crates/mesh `MeshStats`).
// `wasm` is the module of the build that runs it (32- or 64-bit). A panic aborts the solve
// as a bare `RuntimeError: unreachable`; the error then carries the crate's own message
// (`last_panic`). After a trap the mesher is still marked borrowed and free() throws: that
// must not hide the error that matters.
// A tile of a tiled solve (`grid`, `tile`: core/products/meshTiles.js) is built on the
// scene's grid, trims against the scene's `medianSupport` (0: its own samples'), and its
// progress is its share of the whole bar.
export function stagedPoisson(emit, wasm) {
  return ({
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
    tile,
  }) => {
    const of = tile ? (f) => (tile.index + f) / tile.count : (f) => f
    const tagged = (label) => (tile ? msg('progress.label.tile', { i: tile.index + 1, n: tile.count, label }) : label)
    const progress = (d, t, label, f) => emit('progress', [d, t, tagged(label), of(f)])
    progress(0, 1, msg('progress.label.octree', { depth }), 0)
    let mesher = null
    try {
      const w = wgt ?? new Float32Array(0)
      mesher = grid
        ? wasm.PoissonMesher.build_on_grid(pos, nrm, w, depth >>> 0, screening, Float64Array.from(grid))
        : wasm.PoissonMesher.build(pos, nrm, w, depth >>> 0, screening)
      const n = mesher.num_layers()
      const finest = Math.pow(LAYER_GROWTH, Math.max(0, n - 1))
      const layerCost = (i) => Math.pow(LAYER_GROWTH, i)
      const total = BUILD_SHARE * finest + (finest * LAYER_GROWTH - 1) / (LAYER_GROWTH - 1) + EXTRACT_SHARE * finest
      let done = BUILD_SHARE * finest
      // Emit each label BEFORE the work it names, not after. A label posted after
      // `solve_step` returns describes work already finished, so the *previous* label
      // stays on screen for the whole solve — which is why a slow run looked like it
      // was stuck in "Building octree" when the octree build is a fraction of a second.
      for (let i = 0; i < n; i++) {
        progress(i, n + 1, msg('progress.label.multigrid', { i: i + 1, n }), done / total)
        mesher.solve_step()
        done += layerCost(i)
      }
      progress(n, n + 1, msg('progress.label.extracting'), done / total)
      const bytes = mesher.finish(
        trimDist,
        densityRatio,
        holeAreaRatio,
        minComponentShare,
        medianSupport,
        nearKeep,
        Float64Array.from(up ?? []),
        Float64Array.from(seam ?? []),
      )
      const stats = mesher.stats()
      progress(n + 1, n + 1, msg('progress.label.surfaceExtracted'), 1)
      return { bytes, stats }
    } catch (err) {
      const why = err instanceof WebAssembly.RuntimeError ? wasm.last_panic?.() : ''
      if (why) err.message = `${err.message} (${why})`
      throw err
    } finally {
      try {
        mesher?.free()
      } catch {
        /* a trapped mesher stays borrowed; the instance is dropped below */
      }
    }
  }
}
