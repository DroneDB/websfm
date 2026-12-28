// What a GPU step plans with (core/vramPlan.js): the limits of the workers' device, the
// GPU memory it may hold (a debug flag, else the machine profile's, measured once for a
// computer), and when the tab last lost a device.

import { isIntegratedGpu } from '../core/integratedGpu.js'
import { formatBytes } from '../core/formatBytes.js'
import { COMPUTE_TUNING } from '../core/tuning.js'
import { gpuDescribe, gpuProbeVram, isAbort, setGpuCaps } from '../workers/computeClient.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { gpuName } from '../utils/systemInfo.js'
import { applyTuningOverrides } from './tuningOverrides.js'
import { loadProfile, machineKey, saveGpu } from './stepDecision.js'

const MiB = 2 ** 20
// The most the measurement takes: more than any step plans, and on a GPU that shares the
// computer's memory, a part that does not disturb it.
const CEILING_BYTES = { dedicated: 8192 * MiB, integrated: 2048 * MiB }

let lastLossAt = null
/** A step lost its device at `at` (ms since the epoch). */
export const noteGpuLoss = (at) => (lastLossAt = at)

/**
 * The limits of one run of a step, as they change: `limits` (of gpuStepLimits, null without
 * a GPU), `lost({ at, vramBytes })` after a lost device (`vramBytes` null after a second
 * one soon after), and `keep(vramBytes, save)` for a step with a journal: the limit the
 * journal holds, and where a lower one is written. `onSecondLoss()` hears of a second loss
 * soon after another.
 */
export async function createGpuRunLimits(options) {
  let limits = await gpuStepLimits(options)
  let save = null
  return {
    get limits() {
      return limits
    },
    keep(vramBytes, write) {
      save = write
      if (limits && vramBytes > 0) limits = { ...limits, vramBytes }
    },
    lost({ at, vramBytes }) {
      noteGpuLoss(at)
      if (!limits) return
      limits = { ...limits, lastLossAt: at, ...(vramBytes != null && { vramBytes }) }
      if (vramBytes != null) save?.(vramBytes)
      else options.onSecondLoss?.()
    },
  }
}

/**
 * → null without a GPU (or with `useGpu` off), else { vramBytes, bufferBytes, bindingBytes,
 * lastLossAt }: `vramBytes` null where it could not be measured. Also sets the artificial
 * limits of the debug flags on the workers, for the jobs that follow. `worker`: the one the
 * step runs on.
 */
export async function gpuStepLimits({ useGpu, log, source, worker = 0 }) {
  const flags = applyTuningOverrides('compute', COMPUTE_TUNING)
  const bytes = (mib) => (mib > 0 ? mib * MiB : null)
  const buffer = bytes(flags.gpuBufferMiB),
    binding = bytes(flags.gpuBindingMiB),
    vram = bytes(flags.gpuVramMiB)
  setGpuCaps(
    buffer || binding
      ? { ...(buffer && { maxBufferSize: buffer }), ...(binding && { maxStorageBufferBindingSize: binding }) }
      : null,
  )
  if (!useGpu) return null
  let info
  try {
    info = await gpuDescribe({ worker })
  } catch (err) {
    // The step goes on with its own checks: it is only planned without the limits.
    if (isAbort(err)) throw err
    log(`The GPU's limits could not be read (${err?.message ?? err})`, 'warn', source)
    return null
  }
  if (!info) return null
  const vramBytes = vram ?? (await measuredVram(info, { log, source, worker, limitS: flags.measureLimitS }))
  if (buffer || binding || vram)
    log(
      `Artificial GPU limits (Debug ▸ Flags): ${formatBytes(info.bindingBytes)} a binding, ` +
        `${formatBytes(info.bufferBytes)} a buffer, ${vramBytes ? formatBytes(vramBytes) : 'unknown'} of GPU memory`,
      'warn',
      source,
    )
  return { vramBytes, bufferBytes: info.bufferBytes, bindingBytes: info.bindingBytes, lastLossAt }
}

// The profile's usable GPU memory, measured and kept where the profile has none.
async function measuredVram(info, { log, source, worker, limitS }) {
  const key = await machineKey(info, info.engine)
  const kept = loadProfile(key)?.gpu
  if (kept?.probedAt) return kept.usableVramBytes
  const adapter = await requestGpuAdapter()
  const integrated = !!adapter && isIntegratedGpu({ info: adapter.info, renderer: await gpuName() })
  const from = performance.now()
  let measured
  try {
    measured = await gpuProbeVram(
      {
        ceilingBytes: CEILING_BYTES[integrated ? 'integrated' : 'dedicated'],
        limitMs: limitS * 1000,
      },
      { worker },
    )
  } catch (err) {
    if (isAbort(err)) throw err
    log(`GPU memory could not be measured (${err?.message ?? err})`, 'warn', source)
    return null
  }
  if (!measured) return null
  saveGpu(key, { ...measured, maxBufferBytes: info.maxBufferBytes, probedAt: new Date().toISOString() })
  const { usableVramBytes: usable, uploadBps, readbackBps } = measured
  log(
    usable
      ? `GPU memory: ${formatBytes(usable)} usable, upload ${formatBytes(uploadBps)}/s, ` +
          `readback ${formatBytes(readbackBps)}/s (measured in ${((performance.now() - from) / 1000).toFixed(1)} s)`
      : 'GPU memory: not measured in this browser, so no step is held to it',
    'info',
    source,
  )
  return usable
}
