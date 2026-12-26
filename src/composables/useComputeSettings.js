import { prefGet, prefSet, prefRemove } from '../utils/localPrefs.js'
import { computed, ref, watch } from 'vue'
import { getActivePinia } from 'pinia'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { DEFAULT_BUDGET_BYTES, MAX_BUDGET_BYTES, deviceBudget } from '../core/dense/memBudget.js'
import { capacityForWorking } from '../core/memLedger.js'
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
const deviceBudgetInfo = deviceBudget({
  deviceMemoryGB: typeof navigator !== 'undefined' ? Number(navigator.deviceMemory) : null,
  jsHeapLimitBytes: typeof performance !== 'undefined' ? Number(performance.memory?.jsHeapSizeLimit) : null,
})

// The limit may go up to the RAM the browser reports (deviceMemory, itself rounded down
// and capped at 32), at least the pool's share where it reports nothing.
export const MAX_BUDGET_GB = Math.max(POOL_BUDGET_GB, deviceBudgetInfo.deviceMemoryGB ?? 0)

const storedBudgetGb = Number(prefGet(BUDGET_KEY))
const hasStoredBudget = Number.isFinite(storedBudgetGb) && storedBudgetGb > 0
// The automatic budget: the tab total whose steps work with the device's share.
const AUTO_BUDGET_GB = capacityForWorking(deviceBudgetInfo.budgetBytes) / GiB
const ownBudgetGb = ref(hasStoredBudget ? Math.min(MAX_BUDGET_GB, storedBudgetGb) : AUTO_BUDGET_GB)
const ownBudgetAuto = ref(!hasStoredBudget)
const ownScope = ref(hasStoredBudget ? prefGet(SCOPE_KEY) : TAB)

const openProjectEntry = () => (getActivePinia() ? useProjectsStore().currentProject : null)
/** The limits of the open project, or null: a project without them behaves as ever. */
export const projectLimits = () => openProjectEntry()?.dataset?.limits ?? null
// The budget of an open project with limits: its own change, else theirs.
function projectBudgetGb() {
  const link = openProjectEntry()?.dataset
  if (!link?.limits) return null
  return Math.min(MAX_BUDGET_GB, link.memBudgetGb ?? link.limits.memBudgetGb)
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
  }
}
setMemoryRuntime(runtimeBudget)

// useGpu: prefer the experimental WebGPU backends (brute-force + LightGlue matching,
// PatchMatch depth maps) automatically on capable browsers. A property of *this browser/GPU*,
// not of a project or run — so it lives here rather than duplicated as a per-modal
// checkbox. Both consumers fall back to CPU automatically when adapter acquisition or
// an operation fails, and an explicit user opt-out remains persisted.
const GPU_KEY = 'websfm.compute.useGpu'
const storedGpu = prefGet(GPU_KEY)
// Prefer WebGPU on first use when the browser exposes it. The worker still performs
// the authoritative adapter/device probe and safely falls back to WASM, while a
// stored true/false remains an explicit user choice on later visits.
const gpuApiAvailable = typeof navigator !== 'undefined' && !!navigator.gpu
const useGpu = ref(storedGpu == null ? gpuApiAvailable : storedGpu === 'true')

watch(useGpu, (v) => prefSet(GPU_KEY, String(!!v)))

// 0 means automatic (one worker per available core minus the UI thread, capped
// at MAX_POOL_SIZE). A lower manual value is useful on memory-constrained devices.
const WORKERS_KEY = 'websfm.compute.workerCount'
const storedWorkers = Number(prefGet(WORKERS_KEY))
const workerCount = ref(storedWorkers > 0 ? Math.min(MAX_POOL_SIZE, Math.round(storedWorkers)) : 0)

export function useComputeSettings() {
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
    if (hasStoredBudget && storedBudgetGb > MAX_BUDGET_GB) {
      log(
        `Memory budget: the saved ${storedBudgetGb} GB is more than the ${MAX_BUDGET_GB} GB this browser reports; ` +
          `using ${MAX_BUDGET_GB} GB.`,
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
    workerCount,
    setWorkerCount,
    MAX_POOL_SIZE,
  }
}
