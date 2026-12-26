// The buffers that are really in use at a moment of a test, in Node: every array buffer
// that is still reachable, after a full collection.

import process from 'node:process'
import v8 from 'node:v8'
import vm from 'node:vm'

v8.setFlagsFromString('--expose-gc')
v8.setFlagsFromString('--no-concurrent-array-buffer-sweeping')
export const collectGarbage = vm.runInNewContext('gc')

/** Bytes in array buffers, shared ones included (WebAssembly memories are not). */
export function liveBufferBytes() {
  collectGarbage()
  return process.memoryUsage().arrayBuffers
}

const TYPES = [
  'ArrayBuffer',
  'SharedArrayBuffer',
  'Uint8Array',
  'Uint8ClampedArray',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
]
/**
 * The constructors of array buffers and typed arrays that call `onLarge(bytes)` after each
 * allocation of `minBytes` or more, to stand in for the global ones ({ name: constructor }).
 */
export function watchedConstructors(onLarge, minBytes) {
  return Object.fromEntries(
    TYPES.map((name) => [
      name,
      new Proxy(globalThis[name], {
        construct(T, args) {
          const made = new T(...args)
          // (a view on a buffer allocates nothing)
          if (made.byteLength >= minBytes && !(args[0]?.byteLength >= 0 && !ArrayBuffer.isView(args[0])))
            onLarge(made.byteLength)
          return made
        },
      }),
    ]),
  )
}
