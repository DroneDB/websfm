import init, * as mesh32 from '../../wasm/mesh/mesh.js'
import {
  completeMesh,
  prepareMesh,
  solveMesh,
  solveTask,
  stitchMeshTiles,
  tileArgs,
  tileShare,
  wholeArgs,
  wholeTask,
  withLargerLeaves,
} from '../../core/products/mesh.js'
import { joinOn, stagedPoisson } from './meshSolve.js'
import { THREADS_BYTES, solveOnThreads, threadCount } from './meshThreads.js'
import { isOpen, poissonHeapBytes } from '../../core/products/meshHeap.js'
import { HEAP32_BYTES, HEAP64_BYTES, MOST64_BYTES, octreeLoad, solverFor } from '../../core/products/meshMemory.js'
import { poissonGrid, solveTurns } from '../../core/products/meshTiles.js'
import { THREADS_FAILED, markSolveMemory, solverOutOfMemory } from '../../core/products/meshQuality.js'
import { bigArrayCaps } from '../../core/bigArray.js'
import { msg, userError } from '../../core/i18n/msg.js'
import { memoryNotice, memoryRefusal, planWithReductions } from '../../core/memLedger.js'
import { MESH_TUNING } from '../../core/tuning.js'

const STOPPED_32 = 'the 32-bit solver stopped, most likely out of its 4 GB heap: solving again on the 64-bit one'
const outOfMemory = (err, wasm) => err instanceof WebAssembly.RuntimeError && solverOutOfMemory(wasm.last_panic())
// An array or a table that JavaScript does not give, as each engine words it.
const arrayRefused = (err) => /allocation (failed|size)|array length|size exceeded|out of memory/i.test(err?.message)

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
  let broken32 = false
  // → the 64-bit solver, or null where the browser has no Memory64.
  async function ensureSolvers() {
    await ensureWasm()
    return bigArrayCaps().memory64 ? ensureWasm64().catch(() => null) : null
  }

  // What one solve needs, and of which build: from the `load` that comes with the samples
  // (core/products/mesh.js wholeTask) or counted here. `asked`: 64 for the 64-bit build
  // whatever the size.
  function sizeOf(args, wasm64, asked) {
    const grid = () =>
      args.grid ? { origin: args.grid.slice(0, 3), leaf: args.grid[3] } : poissonGrid(args.pos, args.depth)
    const load = args.load ?? octreeLoad(args.pos, grid(), args.depth)
    const trims = { open: isOpen(args) }
    const big = !!wasm64 && (asked === 64 || broken32 || solverFor(load, true, trims).bits === 64)
    const need = Math.min(poissonHeapBytes(load, big ? 64 : 32, trims), big ? MOST64_BYTES : Infinity)
    return { load, trims, big, need }
  }

  const sizeLine = (args, { load, big, need }, more = '') =>
    `Mesh: ${args.tile ? `tile ${args.tile.index + 1}/${args.tile.count} ` : ''}Poisson heap ≤ ` +
    `${(need / 2 ** 30).toFixed(1)} GB (${load.nodes.toLocaleString('en')} octree nodes, ` +
    `${load.entries.toLocaleString('en')} matrix entries) → ${big ? '64-bit (Memory64)' : '32-bit'} solver${more}`

  // The threaded build's solve over the whole cloud, or over a tile that is solved alone
  // (meshThreads.js; tiles side by side have the processor's cores already). → { solved: { bytes, stats } }; `solved` null where it is not for this
  // solve, or `failed` (its error; its heap is gone by then): another build then does it. `args` with the load counted
  // here. `heapElsewhere`: what counts the heap its solver had (compute.worker.js).
  async function solveThreaded(
    { emit, heapElsewhere },
    args,
    wasm64,
    { roomBytes = Infinity, bits: asked = 32, lock },
  ) {
    const threads = broken32 || asked === 64 ? 0 : threadCount()
    if (!threads) return { solved: null, args }
    const size = sizeOf(args, wasm64, asked)
    const sized = { ...args, load: size.load }
    if (size.big || size.need + THREADS_BYTES > Math.min(HEAP32_BYTES, roomBytes)) return { solved: null, args: sized }
    emit('log', [sizeLine(args, size, ` on ${threads} threads`), 'info', 'Products'])
    try {
      // The load is for this side's choice; the solver needs none.
      const { load: _, ...input } = sized
      const solved = await solveOnThreads(input, { threads, emit, lock })
      heapElsewhere?.(solved.heapBytes)
      return { solved, args: sized }
    } catch (err) {
      heapElsewhere?.(err.heapBytes ?? 0)
      // Its heap still stands: another beside it is not in the plan.
      if (err.standing) throw err
      emit('log', [`Mesh: the threaded solver failed, solving on one thread: ${err.message}`, 'warn', 'Products'])
      return { solved: null, args: sized, failed: err }
    }
  }

  // The solver of one solve or one tile on the builds without threads: picks the build once
  // the size is known (sizeOf). `roomBytes`: what the solve may take, which nothing here
  // starts above. `bits`: 64 for the 64-bit build whatever the size. A solve whose 32-bit
  // heap runs out goes back to the
  // caller, marked with what the 64-bit build needs (meshQuality.js), so that the memory is
  // reserved and the stopped heap gone before that starts. Only where this worker does the
  // whole mesh (`reserveHere`) does it go on here, with the stopped heap counted beside.
  function poissonFor(emit, wasm64, { roomBytes = Infinity, bits: asked = 32, reserveHere = null } = {}) {
    return (args) => {
      const size = sizeOf(args, wasm64, asked)
      const { load, trims, big, need } = size
      emit('log', [
        sizeLine(args, size, broken32 ? ' (the 32-bit one ran out of memory earlier in this worker)' : ''),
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
        return stagedPoisson(emit, mesh32)(args)
      } catch (err) {
        // Any other panic is a bug that the other build would only repeat.
        if (!outOfMemory(err, mesh32)) throw err
        const need64 = poissonHeapBytes(load, 64, trims)
        if (!wasm64) throw tooLarge(err, { needBytes: Math.max(need64, 4 * 2 ** 30) })
        if (!reserveHere) throw tooLarge(err, { bits: 64, needBytes: need64 })
        broken32 = true
        emit('log', [`Mesh: ${STOPPED_32} (${err.message})`, 'warn', 'Products'])
        return run64(need64)
      }
    }
  }

  // The crate's part of the join of a solve in tiles, on a build that still works when it is
  // called: a 32-bit one that a solve stopped stays unusable (ensureSolvers has run). A join
  // that does not get its memory is said as such a solve is; what the tiles made is lost
  // with it, and smaller tiles would not help: its memory grows with their borders.
  function joinSolver(wasm64, { depth, heldBytes, finishBytes }) {
    const wasm = () => (broken32 ? wasm64 : mesh32)
    return {
      ...joinOn(wasm),
      failed: (err) =>
        arrayRefused(err) || outOfMemory(err, wasm())
          ? markSolveMemory(err, { depth, needBytes: heldBytes + finishBytes })
          : err,
    }
  }

  // The mesh prepared so that the memory free for the step (`settings.stepBytes`) holds its
  // solves, in one solve or in tiles: at the octree asked, else at a coarser one. Auto's
  // solves may also follow one another at most MESH_TUNING.maxSolveTurns times, as
  // `settings.workingBytes` holds them side by side. Its leaves grow by what that takes (to a
  // quarter of an octave: every trial reads the cloud again), and the simplified mesh keeps its
  // size. A depth set by hand is lowered by whole levels.
  // What changes the result is said before the solve. `maxSolveBytes`: the most of any
  // solve, where a larger one ran out of memory against its plan. Each plan holds, beside a
  // solve, what follows the solves (ctx.finishBytes), however many workers run it.
  function prepareWithin(dense, settings, memory64, emit, { maxSolveBytes = Infinity } = {}) {
    const log = (m, l, c) => emit('log', [m, l, c])
    const stepBytes = settings.stepBytes ?? Infinity
    const coarsest = MESH_TUNING.autoDepthRange[0]
    const need = [] // of each octree tried
    const at = (planOctree) => {
      const own = {
        ...settings,
        memory64,
        oneSolveBytes: Math.min(HEAP64_BYTES, MESH_TUNING.largestSolveBytes, maxSolveBytes),
        threadBytes: threadCount() ? THREADS_BYTES : 0,
        tileHeapBytes: Math.min(settings.tileHeapBytes ?? MESH_TUNING.tileHeapBytes, maxSolveBytes),
        ...(planOctree && { planOctree }),
      }
      const ctx = prepareMesh(dense, own, log)
      need.push(ctx.heldBytes + ctx.wholeBytes + ctx.finishBytes)
      const turns = solveTurns(ctx, settings.workingBytes ?? stepBytes)
      const most = ctx.requestedDepth === 'auto' && ctx.depth > coarsest ? ctx.cfg.maxSolveTurns : Infinity
      if (ctx.fits && turns > most)
        log(
          `Mesh: this memory would solve ${ctx.tiling.tiles.length} tiles of leaves of ${ctx.leaf.toPrecision(3)} in ` +
            `${turns} turns (more than ${most}): trying larger leaves, for a mesh of the same size`,
          'info',
          'Products',
        )
      return { bytes: ctx.fits && turns <= most ? ctx.heldBytes + ctx.solveBytes + ctx.finishBytes : Infinity, ctx }
    }
    const fine = at()
    const { ctx: first } = fine
    const lower = []
    for (let level = 1; level <= first.depth - coarsest; level++)
      lower.push(() => at(withLargerLeaves(first, 2 ** level)))
    // Not Infinity, which a plan that no solver holds would fit.
    const available = Math.min(stepBytes, Number.MAX_VALUE)
    const found = planWithReductions(available, { same: [fine], reduced: lower })
    // Whether the solves of the octree asked fit, and only what follows them does not.
    const finishShort = first.finishShortBytes > 0
    // The step's memory, or less: what one solve takes beside the input.
    const heapBytes = Math.min(memory64 ? HEAP64_BYTES : HEAP32_BYTES, MESH_TUNING.largestSolveBytes, maxSolveBytes)
    const has = finishShort ? stepBytes : Math.min(stepBytes, first.heldBytes + heapBytes)
    if (!found.ok) throw userError(memoryRefusal('mesh', Math.min(...need), has, 'mesh'))
    let { ctx } = found.plan
    // Between that level and the one above it, which does not do.
    if (found.kind === 'reduced' && first.requestedDepth === 'auto')
      for (const less of [2 ** -0.5, 2 ** -0.25]) {
        const finer = at(withLargerLeaves(ctx, less))
        if (finer.bytes <= available) ctx = finer.ctx
      }
    let change = null
    if (found.kind === 'reduced')
      change =
        first.requestedDepth === 'auto'
          ? msg('memory.change.meshLeaf', {
              times: Number((ctx.leaf / first.leaf).toFixed(1)),
              finish: finishShort ? 'yes' : 'no',
            })
          : msg(finishShort ? 'memory.change.meshFinish' : 'memory.change.meshDepth', {
              depth: ctx.depth,
              asked: first.depth,
            })
    else if (ctx.tiledForMemory || (ctx.tiling && maxSolveBytes < Infinity))
      change = msg('memory.change.meshTiles', { n: ctx.tiling.tiles.length })
    if (change) emit('notice', [memoryNotice('mesh', change, finishShort ? first.finishShortBytes : need[0], has)])
    emit('reserve', [{ step: 'mesh', bytes: ctx.heldBytes + ctx.solveBytes }]) // one solve at a time
    return ctx
  }

  // Build a triangle mesh from the dense cloud. Input carries the dense buffers
  // (transferred in by the store); we round-trip them home (same convention as
  // densify) so the store keeps its dense cloud usable afterwards.
  // One worker for all of it: the pool has no other (meshPrepare: over a pool).
  async function meshify([input], { emit, heapElsewhere }) {
    const wasm64 = await ensureSolvers()
    const { dense, settings = {} } = input
    if (!dense?.pos || !(dense.count > 0)) {
      emit('log', ['Mesh: no dense cloud to mesh', 'warn', 'Products'])
      throw new Error('meshify: empty dense cloud')
    }
    emit('progress', [0, 1, msg('progress.label.poisson')])
    const t0 = performance.now()
    const ctx = prepareWithin(dense, settings, !!wasm64, emit)
    const reserveHere = (bytes) => emit('reserve', [{ step: 'mesh', bytes: ctx.heldBytes + bytes }])
    const { solved } = ctx.tiling
      ? { solved: null }
      : await solveThreaded({ emit, heapElsewhere }, wholeArgs(wholeTask(ctx)), wasm64, {
          roomBytes: ctx.roomBytes,
          lock: input.lock,
        })
    const solver = solved
      ? () => solved
      : Object.assign(poissonFor(emit, wasm64, { roomBytes: ctx.roomBytes, reserveHere }), {
          join: joinSolver(wasm64, ctx),
        })
    reserveHere(ctx.solveBytes + ctx.finishBytes)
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
  // `{ runId, maxSolveBytes }` alone prepares a held run again, in smaller solves.
  const runs = new Map()
  async function meshPrepare([input], { emit }) {
    const wasm64 = await ensureSolvers()
    const { runId, maxSolveBytes } = input
    const { dense, settings = {}, t0 = performance.now() } = runs.get(runId) ?? input
    if (!dense?.pos || !(dense.count > 0)) throw new Error('meshPrepare: empty dense cloud')
    const ctx = prepareWithin(dense, settings, !!wasm64, emit, { maxSolveBytes })
    const share = ctx.tiling ? tileShare(ctx, (m, l, c) => emit('log', [m, l, c])) : null
    runs.clear() // one mesh run at a time; a cancelled one's context goes
    runs.set(runId, { dense, settings, ctx, share, t0 })
    const { solveBytes, heldBytes, tileThreadBytes, finishBytes, simplifyTo } = ctx
    const plan = { depth: ctx.depth, solveBytes, heldBytes, tileThreadBytes, finishBytes, simplifyTo }
    if (share) return { result: { ...plan, share }, transfer: [] }
    const task = wholeTask(ctx)
    // The samples' normals are the input's own where nothing was thinned: those stay.
    const own = Object.values(task.input).filter((a) => a !== dense.nrm)
    return { result: { ...plan, task }, transfer: own.map((a) => a.buffer) }
  }
  // One task → { part or solved, stats, solveMs } (the buffers handed over). `roomBytes`:
  // what is reserved for this solve; `bits`: 64 after the 32-bit build stopped on it;
  // `threads`: whether it may take the threaded build (not for a tile beside others, nor
  // after that build failed on it); `lock`: meshThreads.js.
  async function meshTile([{ task, roomBytes, bits, threads = true, lock }], { emit, heapElsewhere }) {
    const wasm64 = await ensureSolvers()
    const t = performance.now()
    const threaded = threads
      ? await solveThreaded({ emit, heapElsewhere }, task.whole ? wholeArgs(task) : tileArgs(task), wasm64, {
          roomBytes,
          bits,
          lock,
        })
      : null
    // The caller sends it again, to a fresh worker where it can: this one's own heap may stand.
    if (threaded?.failed) throw Object.assign(threaded.failed, { code: THREADS_FAILED })
    const solve = threaded?.solved ? () => threaded.solved : poissonFor(emit, wasm64, { roomBytes, bits })
    const r = solveTask(task, solve)
    const { pos, idx } = r.part ?? r.solved
    const beside = r.seam ? [r.part.edges, r.part.mark, r.seam.cells, r.seam.values] : []
    return { result: { ...r, solveMs: performance.now() - t }, transfer: [pos, idx, ...beside].map((a) => a.buffer) }
  }
  async function meshFinish([{ runId, results }], { emit }) {
    const wasm64 = await ensureSolvers()
    const run = runs.get(runId)
    if (!run) throw new Error('meshFinish: this worker holds no such mesh run')
    runs.delete(runId)
    const log = (m, l, c) => emit('log', [m, l, c])
    const seconds = (from) => ((performance.now() - from) / 1000).toFixed(1)
    const t = performance.now()
    const tiled = !!run.share
    const solved = tiled ? stitchMeshTiles(run.share, results, joinSolver(wasm64, run.ctx), log) : results[0].solved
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
