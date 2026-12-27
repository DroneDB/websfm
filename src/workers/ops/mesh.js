import init, * as mesh32 from '../../wasm/mesh/mesh.js'
import {
  completeMesh,
  prepareMesh,
  solveMesh,
  solveTask,
  stitchMeshTiles,
  tileShare,
  wholeTask,
} from '../../core/products/mesh.js'
import { isOpen, poissonHeapBytes } from '../../core/products/meshHeap.js'
import { HEAP32_BYTES, HEAP64_BYTES, MOST64_BYTES, octreeLoad, solverFor } from '../../core/products/meshMemory.js'
import { poissonGrid } from '../../core/products/meshTiles.js'
import { markSolveMemory, solverOutOfMemory } from '../../core/products/meshQuality.js'
import { bigArrayCaps } from '../../core/bigArray.js'
import { msg, userError } from '../../core/i18n/msg.js'
import { memoryNotice, memoryRefusal, planWithReductions } from '../../core/memLedger.js'
import { MESH_TUNING } from '../../core/tuning.js'

// The pool of the threaded solver: at most this many threads, and what their stacks and
// scratch take beside the heap of a solve.
const MESH_THREADS = 8
const THREADS_BYTES = 256 * 2 ** 20

// The threaded build of the 32-bit solver (src/wasm/mesh-mt): the same mesh, byte for byte, on
// a pool of workers that share its memory. That takes a cross-origin isolated page; elsewhere,
// or if the pool does not start, → null, and the plain build solves.
async function startThreadedSolver() {
  const threads = Math.min(MESH_THREADS, (globalThis.navigator?.hardwareConcurrency ?? 1) - 1)
  if (typeof SharedArrayBuffer === 'undefined' || globalThis.crossOriginIsolated !== true || threads < 2) return null
  try {
    const wasm = await import('../../wasm/mesh-mt/mesh.js')
    await wasm.default()
    await wasm.initThreadPool(threads)
    return { wasm, threads }
  } catch (err) {
    console.warn(`Mesh: the threaded solver did not start (${err?.message ?? err}); using one thread`)
    return null
  }
}

// Relative cost of the staged phases, for an honest progress fraction. A multigrid
// layer costs ~3× the one before it (nodes grow with the surface area at each level);
// the octree build and the extraction + cleanup scale like a share of the finest
// layer. Measured on the depth-8 bench terrain (crates/mesh/tests/bench_phases.rs,
// 2026-10-07): coarse layers ~0.6 s, finest 6.8 s, build 1.2 s, extraction 2.4 s.
const LAYER_GROWTH = 3
const BUILD_SHARE = 0.15 // × the finest layer's cost
const EXTRACT_SHARE = 0.4 // × the finest layer's cost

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
function stagedPoisson(emit, wasm) {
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
    grid,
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
      const bytes = mesher.finish(trimDist, densityRatio, holeAreaRatio, minComponentShare, medianSupport)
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

const STOPPED_32 = 'the 32-bit solver stopped, most likely out of its 4 GB heap: solving again on the 64-bit one'
const outOfMemory = (err, wasm) => err instanceof WebAssembly.RuntimeError && solverOutOfMemory(wasm.last_panic())

// Mesh op (screened Poisson). Owns the mesh wasm modules (lazy init, like
// reconstruction.js gates its own wasm). Pure meshing lives in core/products/mesh.js;
// the worker just marshals buffers and injects the wasm solver. No rasterise dep.
// Two builds of the solver: the 32-bit one (crates/mesh), and the Memory64 one
// (src/wasm/mesh-64, heap up to 16 GiB) where the browser has Memory64. They give the same
// mesh, byte for byte. The 64-bit one is ~17 % slower (Poisson 100 k points 30.2 vs 25.6 s,
// Chrome 156), so it runs only a solve the 32-bit heap is not sure to hold: the octree is
// counted before the solve (core/products/meshMemory.js), so that none is lost to a heap
// that runs out halfway. Should one run out all the same, the 64-bit build takes over once
// the store has reserved what that takes, else the mesh is made of smaller solves
// (stores/reconstruction/meshRun.js). A trap leaves a wasm instance unusable, so a worker
// that goes on after one keeps to the 64-bit build.
export function makeMeshOps() {
  let initPromise = null
  const ensureWasm = () => (initPromise ??= init())
  let init64 = null
  const ensureWasm64 = () =>
    (init64 ??= import('../../wasm/mesh-64/mesh.js').then(async (m) => {
      await m.default()
      return m
    }))
  let initThreaded = null
  const ensureThreaded = () => (initThreaded ??= startThreadedSolver())
  let broken32 = false
  // → the 64-bit solver, or null where the browser has no Memory64.
  async function ensureSolvers() {
    await ensureWasm()
    return bigArrayCaps().memory64 ? ensureWasm64().catch(() => null) : null
  }

  // The solver of one solve or one tile: picks the build once the size is known, from the
  // `load` that comes with the samples (core/products/mesh.js wholeTask) or counted here.
  // `roomBytes`: what the solve may take, which nothing here starts above. `bits`: 64 for the
  // 64-bit build whatever the size. A solve whose 32-bit heap runs out goes back to the
  // caller, marked with what the 64-bit build needs (meshQuality.js), so that the memory is
  // reserved and the stopped heap gone before that starts. Only where this worker does the
  // whole mesh (`reserveHere`) does it go on here, with the stopped heap counted beside.
  // `threaded` (startThreadedSolver): for a solve over the whole cloud; tiles are solved side
  // by side already.
  function poissonFor(emit, wasm64, { roomBytes = Infinity, bits: asked = 32, reserveHere = null, threaded } = {}) {
    return (args) => {
      const grid = () =>
        args.grid ? { origin: args.grid.slice(0, 3), leaf: args.grid[3] } : poissonGrid(args.pos, args.depth)
      const load = args.load ?? octreeLoad(args.pos, grid(), args.depth)
      const trims = { open: isOpen(args) }
      const big = !!wasm64 && (asked === 64 || broken32 || solverFor(load, true, trims).bits === 64)
      const need = Math.min(poissonHeapBytes(load, big ? 64 : 32, trims), big ? MOST64_BYTES : Infinity)
      const pool = !big && need + THREADS_BYTES <= HEAP32_BYTES ? threaded : null
      const wasm32 = pool?.wasm ?? mesh32
      emit('log', [
        `Mesh: ${args.tile ? `tile ${args.tile.index + 1}/${args.tile.count} ` : ''}Poisson heap ≤ ` +
          `${(need / 2 ** 30).toFixed(1)} GB (${load.nodes.toLocaleString('en')} octree nodes, ` +
          `${load.entries.toLocaleString('en')} matrix entries) → ${big ? '64-bit (Memory64)' : '32-bit'} solver` +
          (pool ? ` on ${pool.threads} threads` : '') +
          (broken32 ? ' (the 32-bit one ran out of memory earlier in this worker)' : ''),
        'info',
        'Products',
      ])
      const tooLarge = (err, more) => markSolveMemory(err, { depth: args.depth, ...more })
      const run64 = (bytes) => {
        const all = bytes + (broken32 ? HEAP32_BYTES : 0)
        if (all > roomBytes) throw tooLarge(new Error('not started'), { bits: broken32 ? 0 : 64, needBytes: all })
        if (broken32) reserveHere(all)
        try {
          return stagedPoisson(emit, wasm64)(args)
        } catch (err) {
          if (!outOfMemory(err, wasm64)) throw err
          // The whole heap was not enough.
          throw tooLarge(err, { needBytes: MOST64_BYTES })
        }
      }
      if (big) return run64(need)
      if (need > roomBytes) throw tooLarge(new Error('not started'), { bits: 32, needBytes: need })
      try {
        return stagedPoisson(emit, wasm32)(args)
      } catch (err) {
        // Any other panic is a bug that the other build would only repeat.
        if (!outOfMemory(err, wasm32)) throw err
        const need64 = poissonHeapBytes(load, 64, trims)
        if (!wasm64) throw tooLarge(err, { needBytes: Math.max(need64, 4 * 2 ** 30) })
        if (!reserveHere) throw tooLarge(err, { bits: 64, needBytes: need64 })
        broken32 = true
        emit('log', [`Mesh: ${STOPPED_32} (${err.message})`, 'warn', 'Products'])
        return run64(need64)
      }
    }
  }

  // The mesh prepared so that the memory free for the step (`settings.stepBytes`) holds its
  // solves: at the depth asked, in one solve or in tiles, else at the highest depth below it
  // that fits. What changes the result is said before the solve. `maxSolveBytes`: the most
  // of any solve, where a larger one ran out of memory against its plan. `worstCase`: the
  // depth asked is not tried where it may not fit (core/products/mesh.js prepareMesh).
  function prepareWithin(dense, settings, memory64, emit, { maxSolveBytes = Infinity, worstCase = false } = {}) {
    const log = (m, l, c) => emit('log', [m, l, c])
    const need = [] // of each depth tried
    const at = (depth) => () => {
      const own = {
        ...settings,
        memory64,
        oneSolveBytes: Math.min(HEAP64_BYTES, maxSolveBytes),
        tileHeapBytes: Math.min(settings.tileHeapBytes ?? MESH_TUNING.tileHeapBytes, maxSolveBytes),
        worstCase: worstCase || !!depth,
        ...(depth ? { depth } : {}),
      }
      const ctx = prepareMesh(dense, own, log)
      need.push(ctx.heldBytes + ctx.wholeBytes)
      return { bytes: ctx.fits ? ctx.heldBytes + ctx.solveBytes : Infinity, ctx }
    }
    const asked = at(0)()
    const lower = []
    for (let d = asked.ctx.depth - 1; d >= MESH_TUNING.autoDepthRange[0]; d--) lower.push(at(d))
    // Not Infinity, which a plan that no solver holds would fit.
    const found = planWithReductions(Math.min(settings.stepBytes ?? Infinity, Number.MAX_VALUE), {
      same: [asked],
      reduced: lower,
    })
    // The step's memory, or less: what one heap of this browser holds beside the input.
    const heapBytes = Math.min(memory64 ? HEAP64_BYTES : HEAP32_BYTES, maxSolveBytes)
    const available = Math.min(settings.stepBytes ?? Infinity, asked.ctx.heldBytes + heapBytes)
    if (!found.ok) throw userError(memoryRefusal('mesh', Math.min(...need), available, 'mesh'))
    const { ctx } = found.plan
    let change = null
    if (ctx !== asked.ctx) change = msg('memory.change.meshDepth', { depth: ctx.depth, asked: asked.ctx.depth })
    else if (ctx.tiledForMemory || (ctx.tiling && maxSolveBytes < Infinity))
      change = msg('memory.change.meshTiles', { n: ctx.tiling.tiles.length })
    if (change) emit('notice', [memoryNotice('mesh', change, need[0], available)])
    emit('reserve', [{ step: 'mesh', bytes: ctx.heldBytes + ctx.solveBytes }]) // one solve at a time
    return ctx
  }

  // Build a triangle mesh from the dense cloud. Input carries the dense buffers
  // (transferred in by the store); we round-trip them home (same convention as
  // densify) so the store keeps its dense cloud usable afterwards.
  // One worker for all of it: the pool has no other (meshPrepare: over a pool).
  async function meshify([input], { emit }) {
    const wasm64 = await ensureSolvers()
    const { dense, settings = {} } = input
    if (!dense?.pos || !(dense.count > 0)) {
      emit('log', ['Mesh: no dense cloud to mesh', 'warn', 'Products'])
      throw new Error('meshify: empty dense cloud')
    }
    emit('progress', [0, 1, msg('progress.label.poisson')])
    const t0 = performance.now()
    // Nothing is tried: after a trap this worker has no 64-bit build to go on with.
    const ctx = prepareWithin(dense, settings, !!wasm64, emit, { worstCase: true })
    const reserveHere = (bytes) => emit('reserve', [{ step: 'mesh', bytes: ctx.heldBytes + bytes }])
    const threaded = ctx.tiling ? null : await ensureThreaded()
    const solver = poissonFor(emit, wasm64, { roomBytes: ctx.roomBytes, reserveHere, threaded })
    const mesh = solveMesh(dense, ctx, solver, (m, l, c) => emit('log', [m, l, c]))
    emit('log', [
      `Mesh: built ${mesh.nVerts} vertices / ${mesh.count} triangles ` +
        `in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
      'info',
      'Products',
    ])
    emit('progress', [1, 1, msg('progress.label.done')])

    // Transfer the mesh buffers out AND the dense buffers back home.
    const transfer = []
    if (mesh.pos?.buffer) transfer.push(mesh.pos.buffer)
    if (mesh.idx?.buffer) transfer.push(mesh.idx.buffer)
    if (mesh.col?.buffer) transfer.push(mesh.col.buffer)
    const denseHome = { pos: dense.pos, col: dense.col || null, nrm: dense.nrm || null }
    if (dense.pos?.buffer) transfer.push(dense.pos.buffer)
    if (dense.col?.buffer) transfer.push(dense.col.buffer)
    if (dense.nrm?.buffer) transfer.push(dense.nrm.buffer)

    return { result: { mesh, denseHome }, transfer }
  }

  // Over the pool (stores/reconstruction/meshRun.js): this worker conditions the input and
  // plans, and keeps the dense cloud and the context under `runId`. It returns what the
  // solves need, `task` for one solve or `share` for the tiles (core/products/mesh.js
  // tileTask), and their memory: { depth, solveBytes (the largest solve), heldBytes (beside
  // the solves) }. meshTile runs a task anywhere, meshFinish makes the mesh here. A solve is
  // never run here: its heap keeps its largest size for as long as its worker lives.
  // `{ runId, maxSolveBytes, worstCase }` alone prepares a held run again, in smaller solves;
  // `tried`: the solve is started though it may not fit.
  const runs = new Map()
  async function meshPrepare([input], { emit }) {
    const wasm64 = await ensureSolvers()
    const { runId, maxSolveBytes, worstCase } = input
    const { dense, settings = {}, t0 = performance.now() } = runs.get(runId) ?? input
    if (!dense?.pos || !(dense.count > 0)) throw new Error('meshPrepare: empty dense cloud')
    const ctx = prepareWithin(dense, settings, !!wasm64, emit, { maxSolveBytes, worstCase })
    const share = ctx.tiling ? tileShare(ctx, (m, l, c) => emit('log', [m, l, c])) : null
    runs.clear() // one mesh run at a time; a cancelled one's context goes
    runs.set(runId, { dense, settings, ctx, share, t0 })
    const { solveBytes, heldBytes, tried } = ctx
    const plan = { depth: ctx.depth, solveBytes, heldBytes, tried }
    if (share) return { result: { ...plan, share }, transfer: [] }
    const task = wholeTask(ctx)
    // The samples' normals are the input's own where nothing was thinned: those stay.
    const own = Object.values(task.input).filter((a) => a !== dense.nrm)
    return { result: { ...plan, task }, transfer: own.map((a) => a.buffer) }
  }
  // One task → { part or solved, stats, solveMs } (the buffers handed over). `roomBytes`:
  // what is reserved for this solve; `bits`: 64 after the 32-bit build stopped on it.
  async function meshTile([{ task, roomBytes, bits }], { emit }) {
    const wasm64 = await ensureSolvers()
    const threaded = task.whole ? await ensureThreaded() : null
    const t = performance.now()
    const r = solveTask(task, poissonFor(emit, wasm64, { roomBytes, bits, threaded }))
    const { pos, idx } = r.part ?? r.solved
    return { result: { ...r, solveMs: performance.now() - t }, transfer: [pos.buffer, idx.buffer] }
  }
  async function meshFinish([{ runId, results }], { emit }) {
    const run = runs.get(runId)
    if (!run) throw new Error('meshFinish: this worker holds no such mesh run')
    runs.delete(runId)
    const log = (m, l, c) => emit('log', [m, l, c])
    const seconds = (from) => ((performance.now() - from) / 1000).toFixed(1)
    const t = performance.now()
    const tiled = !!run.share
    const solved = tiled ? stitchMeshTiles(run.share, results, log) : results[0].solved
    const solveMs = tiled ? performance.now() - run.t0 : results[0].solveMs
    const mesh = completeMesh(run.dense, run.ctx, solved, solveMs, log)
    log(
      `Mesh: built ${mesh.nVerts} vertices / ${mesh.count} triangles in ${seconds(run.t0)}s ` +
        `(${tiled ? 'joining' : 'colouring'} ${seconds(t)}s)`,
      'info',
      'Products',
    )
    // The dense cloud is left to the GC: the store sent a copy, or a shared view of its own.
    return { result: { mesh }, transfer: [mesh.pos, mesh.idx, mesh.col] }
  }

  return { meshify, meshPrepare, meshTile, meshFinish }
}
