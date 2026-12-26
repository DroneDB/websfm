// Where a worker's 'notice' and 'reserve' events go on the page (computeClient.js hands
// every job's here): a step's reduced result, and the projected peak of its plan; and
// `wasm`, the bytes of the pool's WebAssembly memories after each job. Its own module, so a
// listener does not need the client itself.
export const workerNotices = { handler: null, reserve: null, wasm: null }
