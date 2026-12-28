// The GPU memory plan of a depth run's maps (core/vramPlan.js): the tile a kernel call
// takes within the device's limits and the run's GPU memory, or the CPU where none fits,
// and what a lost device does to it.

import { limitAfterLoss, planDepthVram } from '../../core/vramPlan.js'
import { formatBytes } from '../../core/formatBytes.js'
import { fallback, leaveGpu } from './depthBackend.js'

/**
 * @param {object} a
 * @param {object} a.bk  the run's backend (depthBackend.js): `fit` leaves the GPU in it, and
 *   the page is told once, with the cause
 * @param {{vramBytes, atLeastBytes, lastLossAt}} [a.gpu]  settings.gpu of the run (stores/gpuStep.js)
 * @param {object} a.map  the run's maps, of planDepthVram (core/dense/depthVramMap.js)
 * @param {number} a.tilePx  the run's own tile (0: whole maps)
 * @returns {{tilePx, bytes, bufferBytes, vramBytes, plan, fit(), lost(err): boolean}} `tilePx`
 *   the tile the calls take from here on, `bytes` and `bufferBytes` the most that one call
 *   holds (0 on the CPU), `plannedBytes` all that the run holds, where it says it. `plan`:
 *   what a call planned like this carries (depthMapGpu.js), `state` the device it is for and
 *   `alone` whether each call has the GPU to itself. Smaller tiles are told as 'depthTiles'
 *   ({ tilePx, over, needBytes, limitBytes }), as they change the maps.
 */
export function createDepthVram({ bk, gpu, map, tilePx, emit, now = Date.now }) {
  let vramBytes = gpu?.vramBytes ?? null
  let lastLossAt = gpu?.lastLossAt ?? null
  const handled = new WeakSet() // the losses counted: two maps under way see one
  const run = {
    tilePx,
    bytes: 0,
    bufferBytes: 0,
    plannedBytes: 0,
    maxBindingBytes: 0, // the largest buffer the device binds; 0 on the CPU
    maxCallBytes: 0, // the GPU memory a call may hold; 0: no limit is known, or on the CPU
    plan: { state: null, alone: false },
    get vramBytes() {
      return vramBytes
    },
    fit(cause = 'too-small') {
      if (!bk.backend) return
      const device = bk.limits ?? {}
      const limits = {
        vramBytes,
        bufferBytes: device.maxBufferSize,
        bindingBytes: device.maxStorageBufferBindingSize,
      }
      const plan = planDepthVram({ ...map, tilePx, limits })
      const needs = `${formatBytes(plan.bytes)} of GPU memory and a buffer of ${formatBytes(plan.bufferBytes)}`
      if (!plan.gpu) {
        fallback(
          emit,
          `Depth maps: a call needs ${needs} in the smallest tiles, more than this GPU gives — running on the CPU (WASM)`,
        )
        leaveGpu(bk, cause, emit)
        run.tilePx = tilePx
        run.bytes = run.bufferBytes = run.maxBindingBytes = run.maxCallBytes = 0
        return
      }
      if (plan.tile !== run.tilePx) emit('depthTiles', [{ tilePx: plan.tile, ...plan.short }])
      run.tilePx = plan.tile
      run.bytes = plan.bytes
      run.bufferBytes = plan.bufferBytes
      const most = Math.min(limits.bindingBytes ?? Infinity, limits.bufferBytes ?? Infinity)
      run.maxBindingBytes = most < Infinity ? most : 0
      run.maxCallBytes = vramBytes ?? 0
    },
    // The device was lost (`err.loss`: what the browser said of that device): true when the
    // run goes on on the GPU, within half the memory; false after a second loss soon after.
    lost(err) {
      if (err?.loss && handled.has(err.loss)) return true
      const at = now()
      const next = limitAfterLoss({
        limitBytes: vramBytes,
        plannedBytes: Math.max(run.bytes, run.plannedBytes),
        atLeastBytes: gpu?.atLeastBytes,
        lastLossAt,
        now: at,
      })
      lastLossAt = at
      emit('gpuLoss', [{ at, vramBytes: next }])
      // The maps under way keep the old plan, whose calls no other device takes. Also after a
      // second loss, so that a map that tries the GPU again gets the device there is then.
      run.plan = { state: null, alone: true }
      if (next == null) return false
      if (err?.loss) handled.add(err.loss)
      vramBytes = next
      fallback(
        emit,
        `Depth maps: the GPU device was lost — the rest of this run plans within ${formatBytes(next)} of GPU ` +
          'memory, on a new device',
      )
      run.fit('device-lost')
      if (!bk.backend) bk.gpuFallbacks++ // the run leaves the GPU
      return true
    },
  }
  return run
}
