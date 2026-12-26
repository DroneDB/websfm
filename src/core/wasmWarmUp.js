// The start of a WebAssembly module whose first real calls run in several workers at once:
// init, then one run of its kernel on a tiny made-up input, whose result is thrown away.
//
// The engine first compiles a function to quick, unoptimised code and puts the optimised
// code in place only at the function's next call: a call that runs keeps the code it
// started with. The counters that ask for the optimised code are shared by all workers
// that use the module, so workers that begin their first real calls together run the slow
// code for the whole call and also contend on those counters. A tiny run beforehand gets
// the optimised code asked for while a run costs next to nothing.

// The optimised code is built in the background and nothing says when it is there: a real
// call right after the warm-up would still start ahead of it. A few ms are enough on a
// desktop processor; this leaves room for a slow one.
const COMPILE_WAIT_MS = 50

// → a function that does all of it once (per worker: a module's state is its worker's) and
// resolves to what `init` resolved to. `warmUp` is synchronous and is given the arguments
// of the first call; one that fails is noted and the real call goes ahead.
export function initAndWarmUp(init, warmUp) {
  let ready = null
  const start = async (args) => {
    const wasm = await init()
    try {
      warmUp(...args)
      await new Promise((resolve) => setTimeout(resolve, COMPILE_WAIT_MS))
    } catch (err) {
      console.debug(`WebAssembly warm-up failed (${err?.message ?? err}); going on without it`)
    }
    return wasm
  }
  return (...args) => (ready ??= start(args))
}
