// The start of a WebAssembly module whose first real calls run in several workers at once:
// init, then one run of its kernel on a tiny made-up input, whose result is thrown away.
//
// The engine first compiles a function to quick, unoptimised code and puts the optimised
// code in place only at the function's next call: a call that runs keeps the code it
// started with. The counters that ask for the optimised code are shared by all workers
// that use the module, so workers that begin their first real calls together run the slow
// code for the whole call and also contend on those counters. A tiny run beforehand gets
// the optimised code asked for while a run costs next to nothing.

// How long the first job waits after the warm-up: the optimised code is built in the
// background and nothing says when it is there, and a real call made at once would start
// ahead of it. A few ms are enough on a desktop processor. Where the compile takes longer
// than this, only the gain is lost, never a result. The wait is part of the first job's
// time (`workerMs`), not of the `ms` of detectSift, whose clock starts after it.
const COMPILE_WAIT_MS = 50

// → a function that does all of it once (per worker: a module's state is its worker's) and
// resolves to what `init` resolved to. `warmUp` is synchronous. A trap in it is passed on:
// it leaves the instance undefined, so the worker has to be replaced, as after any other
// trap (compute.worker.js). Any other failure is noted and the real call goes ahead.
export function initAndWarmUp(init, warmUp) {
  let ready = null
  const start = async () => {
    const wasm = await init()
    try {
      warmUp()
      await new Promise((resolve) => setTimeout(resolve, COMPILE_WAIT_MS))
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) throw err
      console.debug(`WebAssembly warm-up failed (${err?.message ?? err}); going on without it`)
    }
    return wasm
  }
  return () => (ready ??= start())
}
