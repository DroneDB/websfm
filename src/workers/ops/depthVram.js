// The GPU memory plan of a depth run's maps (core/vramPlan.js): the tile a kernel call
// takes within the device's limits and the run's GPU memory, or the CPU where none fits,
// and what a lost device does to it.

import { afterLoss, planDepthVram } from '../../core/vramPlan.js'
import { formatBytes } from '../../core/formatBytes.js'
import { fallback, leaveGpu } from './depthBackend.js'

/**
 * @param {object} a
 * @param {object} a.bk  the run's backend (depthBackend.js): `fit` leaves the GPU in it, and
 *   the page is told once, with the cause
 * @param {{vramBytes, atLeastBytes, lastLossAt, returned}} [a.gpu]  settings.gpu of the run
 *   (stores/gpuStep.js); `returned`: it is back on the GPU after a second lost device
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
  let counted = false // this run has counted a loss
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
    // The device was lost (`err.loss`: what the browser said of that device): the run goes on
    // on a new device within half the memory, or on the CPU (core/vramPlan.js afterLoss): a
    // second loss soon after until the browser gives a GPU again, a later one to the end.
    lost(err) {
      // Off the GPU there is no further loss: maps under way can name none, as where the
      // browser gives no new device.
      if (bk.left || (err?.loss && handled.has(err.loss))) return true
      // After a counted loss, an error that names no device is a request for a new one that
      // was refused or failed: no further loss. The run waits, with the limit as it is.
      if (counted && !err?.loss) {
        run.plan = { state: null, alone: true }
        leaveGpu(bk, 'device-lost', emit, true)
        bk.gpuFallbacks++
        return true
      }
      counted = true
      const at = now()
      const { vramBytes: half, next } = afterLoss({
        limitBytes: vramBytes,
        plannedBytes: Math.max(run.bytes, run.plannedBytes),
        atLeastBytes: gpu?.atLeastBytes,
        lastLossAt,
        returned: !!gpu?.returned,
        now: at,
      })
      lastLossAt = at
      if (err?.loss) handled.add(err.loss)
      if (half) vramBytes = half
      emit('gpuLoss', [{ at, vramBytes: half }])
      // The maps under way keep the old plan, whose calls no other device takes.
      run.plan = { state: null, alone: true }
      if (next === 'device') {
        fallback(
          emit,
          `Depth maps: the GPU device was lost — the rest of this run plans within ${formatBytes(half)} of GPU ` +
            'memory, on a new device',
        )
        run.fit('device-lost')
      } else leaveGpu(bk, 'device-lost', emit, next === 'wait')
      if (!bk.backend) bk.gpuFallbacks++ // the run leaves the GPU
      return true
    },
  }
  return run
}
