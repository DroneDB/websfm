// The GPU memory plan of a depth run's maps (core/vramPlan.js): the tile a kernel call
// takes within the device's limits and the run's GPU memory, or the CPU where none fits,
// and what a lost device does to it.

import { limitAfterLoss, planDepthVram } from '../../core/vramPlan.js'
import { formatBytes } from '../../core/formatBytes.js'

/**
 * @param {object} a
 * @param {object} a.bk  the run's backend (depthBackend.js): `fit` leaves the GPU in it
 * @param {{vramBytes, lastLossAt}} [a.gpu]  settings.gpu of the run (stores/gpuStep.js)
 * @param {object} a.map  the largest map of the run, of planDepthVram
 * @param {number} a.tilePx  the run's own tile (0: whole maps)
 * @returns {{tilePx, bytes, bufferBytes, vramBytes, fit(), lost(err): boolean}} `tilePx`
 *   the tile the calls take from here on, `bytes` and `bufferBytes` what one call holds
 *   (0 on the CPU)
 */
export function createDepthVram({ bk, gpu, map, tilePx, emit, now = Date.now }) {
  let vramBytes = gpu?.vramBytes ?? null
  let lastLossAt = gpu?.lastLossAt ?? null
  const handled = new WeakSet() // the losses counted: two maps under way see one
  const log = (text, level = 'info') => emit('log', [text, level, 'Dense'])
  const run = {
    tilePx,
    bytes: 0,
    bufferBytes: 0,
    maxBindingBytes: 0, // the largest buffer the device binds; 0 on the CPU
    get vramBytes() {
      return vramBytes
    },
    fit() {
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
        log(
          `Depth maps: a call needs ${needs} in the smallest tiles, more than this GPU gives — running on the CPU (WASM)`,
          'warn',
        )
        bk.backend = undefined
        run.tilePx = tilePx
        run.bytes = run.bufferBytes = run.maxBindingBytes = 0
        return
      }
      if (plan.tile !== run.tilePx)
        log(
          `Depth maps: tiles of ${plan.tile.toLocaleString('en')} px, so that a call fits the GPU (${needs}); ` +
            'a map in tiles is not the map in one piece',
          'warn',
        )
      run.tilePx = plan.tile
      run.bytes = plan.bytes
      run.bufferBytes = plan.bufferBytes
      const most = Math.min(limits.bindingBytes ?? Infinity, limits.bufferBytes ?? Infinity)
      run.maxBindingBytes = most < Infinity ? most : 0
    },
    // The device was lost (`err.loss`: what the browser said of that device): true when the
    // run goes on on the GPU, within half the memory; false after a second loss soon after,
    // with which the run leaves the GPU.
    lost(err) {
      if (err?.loss && handled.has(err.loss)) return true
      const at = now()
      const next = limitAfterLoss({ limitBytes: vramBytes, plannedBytes: run.bytes, lastLossAt, now: at })
      lastLossAt = at
      emit('gpuLoss', [{ at, vramBytes: next }])
      if (next == null) {
        // Twice soon after one another: the rest of the run is the CPU's.
        if (bk.backend) bk.gpuFallbacks++
        bk.backend = undefined
        return false
      }
      if (err?.loss) handled.add(err.loss)
      vramBytes = next
      log(
        `Depth maps: the GPU device was lost — the rest of this run plans within ${formatBytes(next)} of GPU ` +
          'memory, on a new device',
        'warn',
      )
      run.fit()
      if (!bk.backend) bk.gpuFallbacks++ // the run leaves the GPU
      return true
    },
  }
  return run
}
