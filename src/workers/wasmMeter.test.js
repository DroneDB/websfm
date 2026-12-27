import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { meterWasmMemory } from './wasmMeter.js'

const PAGE = 65536
// (module (memory (export "memory") 2) (func (export "grow") (memory.grow (i32.const 3)) (drop)))
const MODULE = Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 2, 7, 17, 2, 6, 109, 101, 109, 111, 114, 121,
  2, 0, 4, 103, 114, 111, 119, 0, 0, 10, 9, 1, 7, 0, 65, 3, 64, 0, 26, 11,
])

it('counts the memories of modules and of arrays, at their largest, once each', async () => {
  const { Memory, instantiate } = WebAssembly
  const W = { Memory, instantiate: (...args) => instantiate(...args) }
  const meter = meterWasmMemory(W)
  expect(meter.takePeak()).toBe(0)
  const { instance } = await W.instantiate(MODULE)
  expect(meter.takePeak()).toBe(2 * PAGE)
  instance.exports.grow()
  const own = new W.Memory({ initial: 4, maximum: 4 })
  expect(own).toBeInstanceOf(W.Memory)
  expect(instance.exports.memory).toBeInstanceOf(W.Memory)
  expect(meter.takePeak()).toBe(9 * PAGE)
  expect(own.buffer.byteLength).toBe(4 * PAGE)
  // One held in a worker below this one, for a while: in this peak, not in the next.
  meter.elsewhere(3 * PAGE)
  expect(meter.takePeak()).toBe(12 * PAGE)
  expect(meter.takePeak()).toBe(9 * PAGE)
})

it('does not keep a dropped array from a collection in the job that makes the next one', async () => {
  setFlagsFromString('--expose_gc')
  const gc = runInNewContext('gc')
  const nextJob = () => new Promise((resolve) => setTimeout(resolve))
  const { Memory } = WebAssembly
  const W = { Memory }
  const meter = meterWasmMemory(W)
  const array = (pages) => new Uint8Array(new W.Memory({ initial: pages, maximum: pages }).buffer)
  const index = new WeakRef(array(5).buffer)
  await nextJob() // a WeakRef holds its target through the job that made it
  const slab = array(3)
  gc()
  expect(index.deref()).toBeUndefined()
  await nextJob()
  await nextJob()
  expect(meter.takePeak()).toBe(8 * PAGE) // both were there when the second was made
  expect(meter.takePeak()).toBe(3 * PAGE)
  expect(slab).toHaveLength(3 * PAGE)
})
