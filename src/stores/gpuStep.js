// What a GPU step plans with (core/vramPlan.js): the limits of the workers' device, the
// GPU memory it may hold (a debug flag, else the machine profile's, measured once for a
// computer), and when the tab last lost a device.

import { isDedicatedGpu, isIntegratedGpu } from '../core/integratedGpu.js'
import { formatBytes } from '../core/formatBytes.js'
import { COMPUTE_TUNING } from '../core/tuning.js'
import { endIdleWorkers, gpuDescribe, gpuProbeVram, isAbort, runSignal, setGpuCaps } from '../workers/computeClient.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { whenLockFree } from '../utils/heldLock.js'
import { gpuName } from '../utils/systemInfo.js'
import { endIdleBesideSteps, holdMemory, releaseMemory, setGpuShared } from './memory.js'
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
// Whether the GPU left work out without an error in this session (workers/gpu/workQueue.js).
let leftOut = false
/** A step lost its device at `at` (ms since the epoch). */
export const noteGpuLoss = (at) => (lastLossAt = at)

const least = (...sizes) => {
  const known = sizes.filter((n) => n > 0)
  return known.length ? Math.min(...known) : null
}

/**
 * The limits of one run of a step, as they change: `limits` (of findGpu, null without a GPU,
 * with `inRam` where the computer's memory is what limits the GPU's), and
 *  - `plan(make)`: what the step plans, `make(limits)` (core/vramPlan.js);
 *  - `within(bytes)`: the limits where the step leaves the GPU `bytes` of a memory they share
 *    (memory.js gpuRoom; null: they do not), for a plan that may not be taken;
 *  - `leave(bytes)`: the same for `limits` from here on;
 *  - `lost({ at, vramBytes })` after a lost device (`vramBytes` null after a second one soon
 *    after);
 *  - `careful` and `leftOut()`: below;
 *  - `keep(vramBytes, save)` for a step with a journal: the limit the journal holds, which
 *    counts where it is the lower one, and where a lower one is written.
 * `again` of the options: the run waits for the GPU that it lost (gpu/device.js).
 * `holdsState` of the options: the step's workers already hold a part of it. `probe` false:
 * only what is kept, nothing is measured.
 */
export async function createGpuRunLimits(options) {
  const { gpu = null, measureAgain = null } = (await findGpu(options)) ?? {}
  let found = gpu
  let lowered = null // what lost devices left, in this run or in its journal
  let room = null
  let save = null
  const limitsOf = (vramBytes, left = room) => {
    const limit = least(vramBytes, lowered, left)
    return found && { ...found, vramBytes: limit, inRam: left != null && limit === left }
  }
  const run = {
    get limits() {
      return limitsOf(found?.vramBytes)
    },
    // A measured size is the word of one moment, in which another program may have held or
    // used the GPU. So before it changes a result (smaller tiles) or sends the step to the
    // CPU, it is measured again, once a session, and the larger value counts.
    async plan(make) {
      const plan = make(run.limits)
      if (!measureAgain || measuredAgain || found.vramBytes !== run.limits.vramBytes) return plan
      const without = make(limitsOf(null))
      if (plan.gpu === without.gpu && plan.tile === without.tile && !plan.fitted) return plan
      measuredAgain = true
      options.log('GPU memory: measured again, as the plan would be held to it', 'info', options.source)
      found = { ...found, ...(await measureAgain()) }
      return make(run.limits)
    },
    within: (bytes) => limitsOf(found?.vramBytes, bytes),
    leave(bytes) {
      room = bytes
    },
    keep(vramBytes, write) {
      save = write
      lowered = least(lowered, vramBytes)
    },
    leftOut() {
      leftOut = true
    },
    /** Whether a step's GPU work goes out with care: a loss in this session, or in its journal. */
    get careful() {
      return leftOut || lastLossAt != null || lowered != null
    },
    lost({ at, vramBytes }) {
      noteGpuLoss(at)
      if (!found) return
      found = { ...found, lastLossAt: at }
      if (vramBytes == null) return
      lowered = vramBytes
      save?.(vramBytes)
    },
  }
  return run
}

/**
 * → null without a GPU (or with `useGpu` off), else { gpu, measureAgain }. `gpu`: { vramBytes,
 * atLeastBytes, bufferBytes, bindingBytes, lastLossAt }, with `vramBytes` null where no limit
 * is known: it could not be measured, or the measurement did not fill the GPU, whose size then
 * is `atLeastBytes`, a limit only for what follows a lost device (limitAfterLoss).
 * `measureAgain()` → the two sizes anew; null where a debug flag sets them. Also sets the
 * artificial limits of the debug flags on the workers, for the jobs that follow. `worker`: the
 * one the step runs on.
 */
async function findGpu(options) {
  const { useGpu, log, source, worker = 0, again = false } = options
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
    info = await gpuDescribe({ worker, again })
  } catch (err) {
    // The step goes on with its own checks: it is only planned without the limits.
    if (isAbort(err)) throw err
    log(`The GPU's limits could not be read (${err?.message ?? err})`, 'warn', source)
    return null
  }
  if (!info) return null
  const kind = await gpuKind()
  setGpuShared(kind === 'integrated')
  const measure = vram ? null : await measurements(info, { ...options, kind, limitS: flags.measureLimitS })
  const sizes = vram ? { vramBytes: vram, atLeastBytes: null } : sizesOf(await measure.once())
  if (buffer || binding || vram)
    log(
      `Artificial GPU limits (Debug ▸ Flags): ${formatBytes(info.bindingBytes)} a binding, ` +
        `${formatBytes(info.bufferBytes)} a buffer, ${sizes.vramBytes ? formatBytes(sizes.vramBytes) : 'no known limit'} of GPU memory`,
      'warn',
      source,
    )
  const { bufferBytes, bindingBytes } = info
  return {
    gpu: { ...sizes, bufferBytes, bindingBytes, lastLossAt },
    measureAgain: measure && (async () => sizesOf(await measure.again())),
  }
}

// 'integrated', 'dedicated', or null for a GPU that nothing certain is known of.
let glName = null // WebGL's, asked for once
async function gpuKind() {
  const adapter = await requestGpuAdapter()
  if (!adapter) return null
  const gpu = { info: adapter.info, renderer: await (glName ??= gpuName()) }
  return isIntegratedGpu(gpu) ? 'integrated' : isDedicatedGpu(gpu) ? 'dedicated' : null
}

// What the profile keeps of the GPU's memory as a limit, or as a size that it surely has.
const sizesOf = (gpu) => {
  const usable = gpu?.usableVramBytes ?? null
  return gpu?.atLeast ? { vramBytes: null, atLeastBytes: usable } : { vramBytes: usable, atLeastBytes: null }
}

// What this session measured beyond the profile: that nothing could be, so that not every
// step asks again; and that a size was measured a second time.
let unmeasurable = false
let measuredAgain = false
/** Tests only: as in a page just opened. */
export function _resetGpuForTests() {
  unmeasurable = measuredAgain = false
  lastLossAt = null
  leftOut = false
}

// The measurements of the GPU `info` that the machine profile keeps, each null where nothing
// is known: `once()`, where it keeps none, and `again()`, which keeps the larger one.
async function measurements(info, options) {
  const key = await machineKey(info, info.engine)
  const kept = () => {
    const gpu = loadProfile(key)?.gpu
    return gpu?.probedAt ? gpu : null
  }
  const keep = (gpu) => {
    saveGpu(key, { ...gpu, maxBufferBytes: info.maxBufferBytes, probedAt: new Date().toISOString() })
    return gpu
  }
  // Two measurements at once would each see the other's pieces and copies.
  const alone = (work) => whenLockFree(PROBE, work, { signal: runSignal() })
  return {
    async once() {
      if (kept() || unmeasurable || options.probe === false) return kept()
      return alone(async () => {
        if (kept()) return kept() // another tab's meanwhile
        const gpu = await probe(options)
        unmeasurable = !gpu
        return gpu && keep(gpu)
      })
    },
    again: () =>
      alone(async () => {
        const before = kept()
        const gpu = await probe(options)
        const larger = gpu && (gpu.atLeast || !(gpu.usableVramBytes <= before?.usableVramBytes))
        return larger ? keep(gpu) : before
      }),
  }
}

// One measurement, or null where it says nothing of the GPU (core/vramProbe.js). Idle workers
// with a device go first: what they made on it holds GPU memory.
async function probe({ kind, log, source, worker = 0, limitS, holdsState = false }) {
  if (holdsState) endIdleBesideSteps()
  else endIdleWorkers({ gpuOnly: true })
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
  const { usableVramBytes: usable, atLeast, uploadBps, readbackBps } = measured ?? {}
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
