// What a GPU step plans with (core/vramPlan.js): the limits of the workers' device, the
// GPU memory it may hold (a debug flag, else the machine profile's, measured once for a
// computer), and when the tab last lost a device.

import { isDedicatedGpu, isIntegratedGpu } from '../core/integratedGpu.js'
import { formatBytes } from '../core/formatBytes.js'
import { COMPUTE_TUNING } from '../core/tuning.js'
import { gpuDescribe, gpuProbeVram, isAbort, runSignal, setGpuCaps } from '../workers/computeClient.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { whenLockFree } from '../utils/heldLock.js'
import { gpuName } from '../utils/systemInfo.js'
import { holdMemory, releaseMemory, setGpuShared } from './memory.js'
import { applyTuningOverrides } from './tuningOverrides.js'
import { loadProfile, machineKey, saveGpu } from './stepDecision.js'

const MiB = 2 ** 20
// The most the measurement takes: of a GPU that surely has its own memory, more than a step
// needs on most projects; of any other, which may take the computer's, a part that does not
// disturb it.
const CEILING_BYTES = { dedicated: 8192 * MiB, other: 2048 * MiB }
// One measurement at a time over all tabs, held and counted under this name.
const PROBE = 'gpu-memory-probe'

let lastLossAt = null
/** A step lost its device at `at` (ms since the epoch). */
export const noteGpuLoss = (at) => (lastLossAt = at)

/**
 * The limits of one run of a step, as they change: `limits` (of gpuStepLimits, null without
 * a GPU), `lost({ at, vramBytes })` after a lost device (`vramBytes` null after a second
 * one soon after), and `keep(vramBytes, save)` for a step with a journal: the limit the
 * journal holds, which counts where it is the lower one, and where a lower one is written.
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
      if (limits && vramBytes > 0) limits = { ...limits, vramBytes: Math.min(limits.vramBytes ?? Infinity, vramBytes) }
    },
    lost({ at, vramBytes }) {
      noteGpuLoss(at)
      if (!limits) return
      limits = { ...limits, lastLossAt: at, ...(vramBytes != null && { vramBytes }) }
      if (vramBytes != null) save?.(vramBytes)
    },
  }
}

/**
 * → null without a GPU (or with `useGpu` off), else { vramBytes, atLeastBytes, bufferBytes,
 * bindingBytes, lastLossAt }: `vramBytes` null where no limit is known: it could not be
 * measured, or the measurement did not fill the GPU, whose size then is `atLeastBytes`, a
 * limit only for what follows a lost device (limitAfterLoss). Also sets the artificial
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
  const kind = await gpuKind()
  setGpuShared(kind === 'integrated')
  const gpu = vram
    ? { usableVramBytes: vram }
    : await measuredGpu(info, { kind, log, source, worker, limitS: flags.measureLimitS })
  const usable = gpu?.usableVramBytes ?? null
  const [vramBytes, atLeastBytes] = gpu?.atLeast ? [null, usable] : [usable, null]
  if (buffer || binding || vram)
    log(
      `Artificial GPU limits (Debug ▸ Flags): ${formatBytes(info.bindingBytes)} a binding, ` +
        `${formatBytes(info.bufferBytes)} a buffer, ${vramBytes ? formatBytes(vramBytes) : 'unknown'} of GPU memory`,
      'warn',
      source,
    )
  return { vramBytes, atLeastBytes, bufferBytes: info.bufferBytes, bindingBytes: info.bindingBytes, lastLossAt }
}

// 'integrated', 'dedicated', or null for a GPU that nothing certain is known of.
let glName = null // WebGL's, asked for once
async function gpuKind() {
  const adapter = await requestGpuAdapter()
  if (!adapter) return null
  const gpu = { info: adapter.info, renderer: await (glName ??= gpuName()) }
  return isIntegratedGpu(gpu) ? 'integrated' : isDedicatedGpu(gpu) ? 'dedicated' : null
}

// What the profile keeps of the GPU's memory, measured where it has nothing; or null.
async function measuredGpu(info, options) {
  const key = await machineKey(info, info.engine)
  const kept = () => loadProfile(key)?.gpu
  const has = (gpu) => !!gpu?.probedAt
  // Two measurements at once would each see the other's pieces and copies. Another tab may
  // have kept its own meanwhile.
  if (has(kept())) return kept()
  const signal = runSignal()
  return whenLockFree(PROBE, async () => (has(kept()) ? kept() : measure(key, info, options)), { signal })
}

// Measures the GPU memory and keeps it in the profile, unless it says nothing of the GPU
// (core/vramProbe.js): a next step then measures again. → what was measured, or null
async function measure(key, info, { kind, log, source, worker, limitS }) {
  const ceilingBytes = CEILING_BYTES[kind] ?? CEILING_BYTES.other
  if (kind !== 'dedicated') holdMemory(PROBE, { vram: ceilingBytes })
  const from = performance.now()
  let measured
  try {
    measured = await gpuProbeVram({ ceilingBytes, limitMs: limitS * 1000 }, { worker })
  } catch (err) {
    if (isAbort(err)) throw err
    log(`GPU memory could not be measured (${err?.message ?? err})`, 'warn', source)
    return null
  } finally {
    releaseMemory(PROBE)
  }
  if (!measured) return null
  const { usableVramBytes: usable, atLeast, uploadBps, readbackBps } = measured
  if (usable) saveGpu(key, { ...measured, maxBufferBytes: info.maxBufferBytes, probedAt: new Date().toISOString() })
  log(
    usable
      ? `GPU memory: ${atLeast ? 'at least ' : ''}${formatBytes(usable)} usable, upload ${formatBytes(uploadBps)}/s, ` +
          `readback ${formatBytes(readbackBps)}/s (measured in ${((performance.now() - from) / 1000).toFixed(1)} s)`
      : 'GPU memory: not measured (this browser cannot time it, or the GPU is busy), so no step is held to it',
    'info',
    source,
  )
  return usable ? measured : null
}

/** A step whose need of GPU memory nothing tells says so, as it runs without a plan. */
export const sayNoGpuPlan = (what, { log, source }) =>
  log(`${what}: the GPU memory it needs on the GPU is not known, so none is planned`, 'info', source)
