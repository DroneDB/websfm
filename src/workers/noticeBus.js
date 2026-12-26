// Where a worker's 'notice' and 'reserve' events go on the page (computeClient.js hands
// every job's here): a step's reduced result, and the projected peak of its plan; and
// `wasm`, after each job: a function that gives the bytes of the pool's WebAssembly memories
// for a step that runs since a moment (workerPool.clock), the workers that ended in it
// included. Its own module, so a listener does not need the client itself.
export const workerNotices = { handler: null, reserve: null, wasm: null }

// What the page's memory ledger asks of the pool, when it needs to know (computeClient.js
// fills it in; until then there is no pool, and nothing held):
//  - `clock()`: the moment now, to ask about the workers since;
//  - `heaps(since)` → { idle, workers, used }: the bytes of WebAssembly memory that idle
//    workers keep from before `since`, how many such workers there are, and the bytes in
//    the workers that took a job from then on (background work apart);
//  - `endIdle(since)`: ends those idle workers. → the number ended.
export const workerPool = {
  clock: () => 0,
  heaps: () => ({ idle: 0, workers: 0, used: 0 }),
  endIdle: () => 0,
}
