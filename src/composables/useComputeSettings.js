import { prefGet, prefSet, prefRemove } from '../utils/localPrefs.js'
import { computed, ref } from 'vue'
import { getActivePinia } from 'pinia'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { isSoftwareRenderer } from '../workers/gpu/softwareAdapter.js'
import { DEFAULT_BUDGET_BYTES, MAX_BUDGET_BYTES, deviceBudget } from '../core/dense/memBudget.js'
import { capacityForWorking, deviceTotalBytes, workingBytesFor } from '../core/memLedger.js'
import { setMemoryRuntime } from '../stores/memory.js'
import { recommendSettings } from '../core/recommend.js'
import { useLog } from './useLog.js'
import { configureWorkerPoolSize, MAX_POOL_SIZE } from '../workers/computeClient.js'

// Machine-level compute limits (not per-run tuning), so they live in Settings and
// persist to localStorage — shared across every run rather than re-entered per modal.
//
// A project with the limits of this computer (its dataset link: core/dronedb/launchRecord.js)
// starts on their budget, and a change made while it is open is its own, so the user's
// setting for every other project stays.
//
// memBudgetGb: what the whole tab may use (core/memLedger.js). Every step takes what is
// left of it, and reduces its work or refuses to start rather than let the browser end the
// tab. It's a property of *this machine's* RAM, not of a given project — hence a global
// setting.
//
// A budget stored without the scope key below (or a project's without its scope field) was
// entered or sent as the working memory of one step: it keeps that meaning until it is set
// again.
const BUDGET_KEY = 'websfm.dense.memBudgetGb'
const SCOPE_KEY = 'websfm.dense.memBudgetScope'
const TAB = 'tab'
const GiB = 1024 ** 3
const DEFAULT_BUDGET_GB = DEFAULT_BUDGET_BYTES / GiB
// What runs held in ArrayBuffers may use (a Chrome tab holds 16 GB of them).
export const POOL_BUDGET_GB = MAX_BUDGET_BYTES / GiB

// Read browser-only hardware signals here, on the main thread; core receives only
// injected numbers and remains DOM-free. Both APIs are intentionally optional.
const readings = deviceBudget({
  deviceMemoryGB: typeof navigator !== 'undefined' ? Number(navigator.deviceMemory) : null,
  jsHeapLimitBytes: typeof performance !== 'undefined' ? Number(performance.memory?.jsHeapSizeLimit) : null,
})
// What a step works with comes from the reading, the tab's total from the class of computer.
const deviceBudgetInfo = { ...readings, capacityBytes: deviceTotalBytes(readings.deviceMemoryGB) }

// The limit may go up to the RAM the browser reports (deviceMemory, itself rounded down
// and capped at 32), at least the total whose steps fill the pool's share where it reports
// less or nothing. A value that is a step's working memory has that share itself.
export const MAX_BUDGET_GB = Math.max(
  Math.ceil(capacityForWorking(MAX_BUDGET_BYTES) / GiB),
  deviceBudgetInfo.deviceMemoryGB ?? 0,
)
const MAX_STEP_GB = Math.max(POOL_BUDGET_GB, deviceBudgetInfo.deviceMemoryGB ?? 0)
const maxGbFor = (scope) => (scope === TAB ? MAX_BUDGET_GB : MAX_STEP_GB)

const storedBudgetGb = Number(prefGet(BUDGET_KEY))
const hasStoredBudget = Number.isFinite(storedBudgetGb) && storedBudgetGb > 0
const storedMaxGb = maxGbFor(prefGet(SCOPE_KEY))
// The automatic budget: a total below the memory of the computer, with its own working part
// (memBudget.js deviceBudget), which is more than the table gives such a total. A step gets
// that part as far as the total has it free.
const AUTO_BUDGET_GB = deviceBudgetInfo.capacityBytes / GiB
const ownBudgetGb = ref(hasStoredBudget ? Math.min(storedMaxGb, storedBudgetGb) : AUTO_BUDGET_GB)
// What a step works with under the user's own total: at least the automatic working part
// from the automatic total up and its share below, so that a higher budget never gives a
// step less.
const ownWorkingBytes = (totalBytes) =>
  Math.max(
    workingBytesFor(totalBytes),
    deviceBudgetInfo.budgetBytes * Math.min(1, totalBytes / deviceBudgetInfo.capacityBytes),
  )
const ownBudgetAuto = ref(!hasStoredBudget)
const ownScope = ref(hasStoredBudget ? prefGet(SCOPE_KEY) : TAB)

const openProjectEntry = () => (getActivePinia() ? useProjectsStore().currentProject : null)
/** The limits of the open project, or null: a project without them behaves as ever. */
export const projectLimits = () => openProjectEntry()?.dataset?.limits ?? null
// The budget of an open project with limits: its own change, else theirs.
function projectBudgetGb() {
  const link = openProjectEntry()?.dataset
  if (!link?.limits) return null
  return Math.min(maxGbFor(budgetScope()), link.memBudgetGb ?? link.limits.memBudgetGb)
}
// Whether the value in force is a tab total (else the working memory of a step).
function budgetScope() {
  const link = openProjectEntry()?.dataset
  if (!link?.limits) return ownScope.value
  return link.memBudgetGb != null ? link.memBudgetScope : link.limitsScope
}
const setProjectBudgetGb = (memBudgetGb) =>
  useProjectsStore()
    .setDatasetLink(useProjectsStore().currentProjectId, {
      memBudgetGb,
      memBudgetScope: memBudgetGb == null ? null : TAB,
    })
    .catch((err) => useLog().log(`Could not keep the memory budget (${err?.message ?? err})`, 'warn', 'System'))

// U2/U3 consume the real device-memory reading, not the user's safety-limit
// override: recommendation quality describes hardware, while memBudgetBytes is a
// hard pre-flight gate the user remains free to tighten or raise.
const recommendationBudget = Object.freeze({
  deviceMemoryGB: deviceBudgetInfo.deviceMemoryGB,
  source: deviceBudgetInfo.source,
})

let budgetLogged = false

// What a run is given (core/runSettings.js): the budget, and what of it may sit in
// ArrayBuffers (never past what a Chrome tab can hold, memBudget.js MAX_BUDGET_BYTES,
// whatever was entered). A tab total is named as one; an older value is the working memory.
function runtimeBudget() {
  const gb = Number(projectBudgetGb() ?? ownBudgetGb.value) || DEFAULT_BUDGET_GB
  const bytes = Math.max(0.25, gb) * GiB
  return {
    memBudgetBytes: Math.min(MAX_BUDGET_BYTES, bytes),
    ramBudgetBytes: bytes,
    ...(budgetScope() === TAB ? { memCapacityBytes: bytes } : {}),
    ...(budgetScope() === TAB && !projectLimits() ? { memWorkingBytes: Math.round(ownWorkingBytes(bytes)) } : {}),
  }
}
setMemoryRuntime(runtimeBudget, {
  automaticBytes: deviceBudgetInfo.capacityBytes,
  reportedBytes: deviceBudgetInfo.deviceMemoryGB > 0 ? deviceBudgetInfo.deviceMemoryGB * GiB : undefined,
})

// useGpu: prefer the experimental WebGPU backends (brute-force + LightGlue matching,
// PatchMatch depth maps) automatically on capable browsers. A property of *this browser/GPU*,
// not of a project or run — so it lives here rather than duplicated as a per-modal
// checkbox. Both consumers fall back to CPU automatically when adapter acquisition or
// an operation fails, and an explicit user opt-out remains persisted.
const GPU_KEY = 'websfm.compute.useGpu'
const storedGpu = prefGet(GPU_KEY)
// Prefer WebGPU on first use, unless this browser is known for good to have no GPU (no
// API, or an adapter that renders in software). The worker performs the authoritative
// adapter/device probe and safely falls back to WASM, so an empty answer here, which may
// be the GPU process still starting, turns nothing off. A stored true/false remains an
// explicit user choice on later visits; the answer of the probe is never stored.
const chosenGpu = ref(storedGpu == null ? null : storedGpu === 'true')
const hasGpuApi = !!globalThis.navigator?.gpu
const softwareOnly = ref(false)
// What the last probe found, for a dialog to show: a run goes by `useGpu`. The browser's
// API stands for it until the probe has answered.
const gpuFound = ref(hasGpuApi)
let adapterSeen = false
async function probeGpu() {
  if (adapterSeen) return
  const adapter = await requestGpuAdapter({ allowSoftware: true })
  adapterSeen = !!adapter
  softwareOnly.value = adapterSeen && isSoftwareRenderer(adapter)
  gpuFound.value = adapterSeen && !softwareOnly.value
}
const useGpu = computed({
  get: () => chosenGpu.value ?? (hasGpuApi && !softwareOnly.value),
  set: (v) => {
    chosenGpu.value = !!v
    prefSet(GPU_KEY, String(!!v))
  },
})

// 0 means automatic (one worker per available core minus the UI thread, capped
// at MAX_POOL_SIZE). A lower manual value is useful on memory-constrained devices.
const WORKERS_KEY = 'websfm.compute.workerCount'
const storedWorkers = Number(prefGet(WORKERS_KEY))
const workerCount = ref(storedWorkers > 0 ? Math.min(MAX_POOL_SIZE, Math.round(storedWorkers)) : 0)

export function useComputeSettings() {
  void probeGpu()
  const memBudgetGb = computed(() => projectBudgetGb() ?? ownBudgetGb.value)
  const memBudgetAuto = computed(() =>
    projectLimits() ? openProjectEntry().dataset.memBudgetGb == null : ownBudgetAuto.value,
  )
  // What every run is given: see runtimeBudget.
  const memoryRuntime = computed(runtimeBudget)
  const memBudgetBytes = computed(() => memoryRuntime.value.memBudgetBytes)
  const memBudgetRamBytes = computed(() => memoryRuntime.value.ramBudgetBytes)
  // A value kept from before the budget meant the tab's total.
  const memBudgetPerStep = computed(() => budgetScope() !== TAB)
  if (!budgetLogged) {
    const { log } = useLog()
    const suffix = hasStoredBudget
      ? ` Using the saved memory budget, ${storedBudgetGb} GB.`
      : ` The automatic memory budget of the tab is ${AUTO_BUDGET_GB.toFixed(1)} GB.`
    log(`${deviceBudgetInfo.note}${suffix}`, 'info', 'System')
    if (hasStoredBudget && storedBudgetGb > storedMaxGb) {
      log(
        `Memory budget: the saved ${storedBudgetGb} GB is more than the ${storedMaxGb} GB it may be on this ` +
          `computer; using ${storedMaxGb} GB.`,
        'warn',
        'System',
      )
    }
    budgetLogged = true
  }

  function setMemBudgetGb(v) {
    const n = Math.min(MAX_BUDGET_GB, Number(v))
    if (!(n > 0)) return
    if (projectLimits()) return void setProjectBudgetGb(n)
    ownBudgetGb.value = n
    ownBudgetAuto.value = false
    ownScope.value = TAB
    prefSet(BUDGET_KEY, String(n))
    prefSet(SCOPE_KEY, TAB)
  }
  function resetMemBudgetAuto() {
    if (projectLimits()) return void setProjectBudgetGb(null)
    prefRemove(BUDGET_KEY)
    prefRemove(SCOPE_KEY)
    ownBudgetGb.value = AUTO_BUDGET_GB
    ownBudgetAuto.value = true
    ownScope.value = TAB
  }
  // Canonical U2 bridge: callers provide the metadata-only profile; this
  // composable supplies the hardware signal C1 owns.
  function recommendForDataset(profile) {
    return recommendSettings(profile, recommendationBudget)
  }
  function setUseGpu(v) {
    useGpu.value = !!v
  }
  function setWorkerCount(v) {
    const n = Number(v)
    const next = n > 0 ? Math.max(1, Math.min(MAX_POOL_SIZE, Math.round(n))) : 0
    workerCount.value = next
    prefSet(WORKERS_KEY, String(next))
    return configureWorkerPoolSize(next)
  }
  return {
    memBudgetGb,
    memBudgetBytes,
    memBudgetRamBytes,
    memoryRuntime,
    memBudgetPerStep,
    memBudgetAuto,
    setMemBudgetGb,
    resetMemBudgetAuto,
    DEFAULT_BUDGET_GB,
    MAX_BUDGET_GB,
    POOL_BUDGET_GB,
    deviceBudgetInfo,
    recommendationBudget,
    recommendForDataset,
    useGpu,
    setUseGpu,
    gpuFound,
    workerCount,
    setWorkerCount,
    MAX_POOL_SIZE,
  }
}
