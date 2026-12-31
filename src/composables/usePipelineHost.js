// What runs a processing step, without the window around it: the runs with their progress
// (usePipeline), the state they read (useWorkspaceState, useRibbonState), the workflow
// runner (useWorkflowWiring) and the console's environment the operation registry acts
// through (useConsoleEnv). App.vue builds it with its tabs, map and dispatch; the bench
// page (tests/bench/bench.js) builds the same with none of them, so a bench run goes
// through the operation registry exactly as a script's or the assistant's does.
import { ref, shallowRef, computed, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useMatchesStore } from '../stores/useMatchesStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import { usePipeline } from './usePipeline.js'
import { useWorkspaceState } from './useWorkspaceState.js'
import { useRibbonState } from './useRibbonState.js'
import { useWorkflowWiring } from './useWorkflowWiring.js'
import { useConsoleEnv } from './useConsoleEnv.js'
import { dialogRunTitle } from './useDialogBusy.js'
import { guardPixelRuns } from './dronedb/pixelRuns.js'
import { useGcpsStore } from '../stores/useGcpsStore.js'
import { useModalsStore } from '../stores/useModalsStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { stepSettings } from '../stores/memory.js'
import { featureCheck } from '../core/sfm/featureForecast.js'
import { projectLimits } from './useComputeSettings.js'
import { confirmDialog } from './useConfirmations.js'
import { showToast } from './useToasts.js'
import { useLog } from './useLog.js'
import { t, tx } from './useI18n.js'
import { msg } from '../core/i18n/msg.js'
import { render } from '../core/i18n/index.js'
import { setBlockStartSettings } from '../core/workflow.js'
import { isImageEnabled } from '../core/imageEnabled.js'
import { gcpAccuracyPrompt, gcpReadiness } from '../core/gcpReadiness.js'
import { pluralize } from '../core/textFormat.js'
import {
  DETAIL_SCALE,
  askedDepthScale,
  blockStartSettings,
  capacityCheck,
  depthMapScale,
  fittingDetail,
  isAlignmentStep,
} from '../core/dronedb/capacityGate.js'
import { AUTO_DETAIL, BASE_DETAIL, detailName } from '../core/dense/depthDetail.js'

// The steps as the log names them, with the console source of each.
const STEPS = {
  detect: ['Detect Features', 'Detection'],
  match: ['Match Features', 'Matching'],
  sparse: ['Sparse Model', 'Sparse'],
  depth: ['Depth Maps', 'Dense'],
  dense: ['Dense Model', 'Dense'],
  dem: ['DEM', 'Products'],
  ortho: ['Orthophoto', 'Products'],
  mesh: ['Build Mesh', 'Products'],
  texture: ['Texture Mesh', 'Products'],
}

function reasonOf(step, v) {
  if (v.reason === 'features') {
    const reason = msg('capacity.reason.features', { n: v.keypoints / 1e6, max: v.maxKeypoints / 1e6 })
    return v.suggestedCap
      ? msg('capacity.reason.fewerFeatures', { reason, k: v.suggestedCap })
      : msg('capacity.reason.fewerPhotos', { reason })
  }
  const why =
    v.reason === 'memory'
      ? msg('capacity.reason.memory')
      : v.reason === 'detail'
        ? msg('capacity.reason.detail', { detail: detailName(v.detail), max: detailName(v.maxDetail) })
        : msg(`capacity.reason.${v.reason === 'size' ? 'size' : step === 'depth' ? 'depth' : 'maps'}`, {
            detail: detailName(v.detail),
            w: v.gigapixels,
            max: v.maxGigapixels,
          })
  if (v.suggestedDetail) return msg('capacity.reason.offer', { reason: why, detail: detailName(v.suggestedDetail) })
  return v.reason === 'memory' || v.reason === 'size' ? why : msg('capacity.reason.noDetail', { reason: why })
}

/**
 * Before the first adjustment of a project with limits that uses GCPs without accuracy:
 * such points have no effect, and nothing in the result says so. Asks in a dialog where
 * the user is there to answer (`interactive`), else logs it and goes on.
 * @returns true to go on, false when the user gave up (a promise while a dialog is open)
 */
export function confirmGcpAccuracy({ interactive = true } = {}) {
  const projects = useProjectsStore()
  const link = projects.currentProject?.dataset
  if (!link?.limits || link.gcpAccuracyAsked) return true
  const gcpsStore = useGcpsStore()
  const marked = new Set(gcpsStore.gcps.filter((g) => gcpReadiness(g).marks > 0).map((g) => g.id))
  const points = gcpAccuracyPrompt(gcpsStore.gcps).points.filter((p) => marked.has(p.id))
  if (!points.length) return true
  if (!interactive) {
    useLog().log(
      `${pluralize(points.length, 'GCP')} without accuracy (${points.map((p) => p.name).join(', ')}): ` +
        'no effect on the adjustment. Set the accuracy in View ▸ Control & Markers',
      'warn',
      'Georeferencing',
    )
    return true
  }
  const projectId = projects.currentProjectId
  return new Promise((resolve) => {
    useModalsStore().askGcpAccuracy({
      points,
      answer(choice) {
        if (!choice || projects.currentProjectId !== projectId) return resolve(false)
        if (choice.preset) for (const p of points) gcpsStore.setGcpAccuracyPreset(p.id, choice.preset)
        projects
          .setDatasetLink(projectId, { gcpAccuracyAsked: true })
          .catch((err) => useLog().log(`Could not keep the answer (${err?.message ?? err})`, 'warn', 'Project'))
        resolve(true)
      },
    })
  })
}

// What the runs of usePipeline are checked against: the limits of the open project
// (core/dronedb/capacityGate.js), measured on its photos and depth maps as they are now,
// and the accuracy of its GCPs. `interactive()`: whether the user started the run and
// can answer a dialog; a workflow, a console line or a script is told in the log.
function createRunGuards({ interactive }) {
  const imagesStore = useImagesStore()
  const recon = useReconstructionStore()
  const projects = useProjectsStore()
  const modals = useModalsStore()

  const allPhotos = () =>
    imagesStore.images.map((im) => ({
      id: im.id,
      uuid: im.uuid,
      width: im.meta?.width,
      height: im.meta?.height,
      keypoints: im.kpStatus === 'done' ? im.kpCount : null,
      enabled: isImageEnabled(im),
    }))
  const enabledPhotos = () => allPhotos().filter((p) => p.enabled)
  // Sparse Model takes the features of every enabled photo: too many of them are told before
  // they are detected, as its own plan can speak only after the matching.
  function checkFeatures(settings) {
    // A selection is detected again whatever it has, and the others keep what they have.
    const only = settings.onlyIds?.length ? new Set(settings.onlyIds) : null
    const isAgain = (p) => (only ? only.has(p.id) : !!settings.overwrite)
    const photos = enabledPhotos().map((p) => (isAgain(p) ? { ...p, keypoints: null } : p))
    const detect = { ...settings, sceneType: settings.sceneType ?? projects.currentSceneType ?? null }
    return featureCheck(photos, detect, {
      roomBytes: stepSettings().ramBudgetBytes,
      heapLimitBytes: globalThis.performance?.memory?.jsHeapSizeLimit ?? null,
    })
  }

  // After the alignment only the photos it placed get depth maps.
  function placedPhotos() {
    const photos = enabledPhotos()
    const placed = recon.sparseCameras
    return placed.size ? photos.filter((p) => placed.has(p.uuid)) : photos
  }

  // The detail the depth maps were made with: from the maps, else (a project opened
  // without them) from the run's record.
  function mapScale() {
    const maps = recon.depthMapsMeta.length ? recon.depthMapsMeta : [...recon.depthMaps.values()]
    return depthMapScale(maps, placedPhotos()) ?? DETAIL_SCALE[recon.depthSummary?.settings?.quality] ?? null
  }
  const depthScale = (settings) => askedDepthScale(settings, placedPhotos())

  // The automatic detail takes High only within the limits: its least is what is checked,
  // unless the project keeps a detail already.
  const withDetail = (settings) =>
    settings?.quality === AUTO_DETAIL ? { ...settings, quality: recon.keptDepthDetail() ?? BASE_DETAIL } : settings

  function stop(step, verdict, rerun) {
    const reason = reasonOf(step, verdict)
    const [name, source] = STEPS[step]
    useLog().log(`${name} not started: ${render(reason)}`, 'warn', source)
    if (interactive()) offer(step, verdict, reason, rerun)
    return render(reason)
  }

  function offer(step, { suggestedDetail: detail, suggestedCap: cap }, reason, rerun) {
    if (!detail && !cap) return showToast(msg('capacity.title'), { detail: reason, kind: 'error', ms: 8000 })
    const projectId = projects.currentProjectId
    const label = step === 'depth' ? 'capacity.useDetail' : 'capacity.remakeDepth'
    confirmDialog({
      title: t('capacity.title'),
      message: tx(reason),
      confirmLabel: cap ? t('capacity.useKeypoints', { k: cap }) : t(label, { detail: tx(detailName(detail)) }),
      danger: false,
    }).then((ok) => {
      if (!ok || projects.currentProjectId !== projectId) return
      if (cap || step === 'depth') return rerun(cap ?? detail)
      // The later steps take the detail of the depth maps: those are made again first.
      modals.depthMapsPrefill = { quality: detail, maxDim: null }
      modals.depthMapsOpen = true
    })
  }

  return {
    limits: projectLimits,
    projectId: () => projects.currentProjectId,
    depthScale: (settings) => depthScale(withDetail(settings)),
    check(step, asked) {
      const settings = withDetail(asked)
      const limits = projectLimits()
      if (!limits) return null
      const scale = step === 'depth' ? depthScale(settings) : mapScale()
      const photos = isAlignmentStep(step) ? enabledPhotos() : placedPhotos()
      const verdict = capacityCheck({ step, limits, photos, scale })
      return verdict ?? (step === 'detect' ? checkFeatures(settings) : null)
    },
    stop,
    // A step that its own memory plan refused. → the reason, or null without limits.
    stopMemory(step) {
      const limits = projectLimits()
      if (!limits) return null
      const scale = mapScale()
      const suggestedDetail = scale ? fittingDetail(placedPhotos(), limits, scale) : null
      return stop(step, { reason: 'memory', suggestedDetail })
    },
    confirmAdjust: () => confirmGcpAccuracy({ interactive: interactive() }),
  }
}

// The window's state, as a page without one has it: no tab, no map, no film tools.
const headlessUi = () => ({
  tabs: { activeTab: ref(null), activeView: ref('viewer') },
  filmSensors: computed(() => []),
  sensorForImage: () => null,
  activeImageGcps: computed(() => []),
  mapMode: ref('geo'),
  mapMeasureTargets: ref([]),
})

/**
 * `ui`: the window's state the ribbon guards read (App's tabs, film tools, map), or none
 * for a page without a window. `dispatch(id, value)`: a ribbon command (an interactive
 * workflow block opens its dialog through it); without one, refused. `afterWorkflow`: what
 * follows the end of a workflow (useIntermediateFiles), or nothing.
 */
export function usePipelineHost({ ui = headlessUi(), dispatch = null, afterWorkflow } = {}) {
  const imagesStore = useImagesStore()
  const { images } = storeToRefs(imagesStore)
  const recon = useReconstructionStore()
  const send =
    dispatch ??
    ((id) => {
      throw new Error(`"${id}" needs the app's window`)
    })

  // The user is there to answer unless a workflow runs (a console line or a script runs
  // as one); a paused interactive block waits for the user's own run.
  let workflow = null
  const interactive = () =>
    !workflow?.workflowRunning.value || workflow.workflowRunner.pause.value?.kind === 'interactive'

  // New workflow blocks start where the open project's limits say.
  watch(projectLimits, (limits) => setBlockStartSettings(blockStartSettings(limits)), { immediate: true })

  const pipeline = guardPixelRuns(
    usePipeline({
      guards: createRunGuards({ interactive }),
      images,
      detectAll: imagesStore.detectAll,
      matchAll: useMatchesStore().matchAll,
      reconstruct: recon.reconstruct,
      computeDepthMaps: recon.computeDepthMaps,
      densify: recon.densify,
      generateDem: recon.generateDem,
      generateOrtho: recon.generateOrtho,
      generateMesh: recon.generateMesh,
      editClouds: recon.editClouds,
      textureMesh: recon.textureMesh,
    }),
    { images: () => images.value, cameras: () => recon.mainSparseCloud?.cameras },
  )

  // Everything derived from store state alone (workspace readiness, match summaries,
  // counts the dialogs gate on): the ribbon, the console, workflows and dialogs read it.
  const workspace = useWorkspaceState()

  // Set once the workflow runner is wired below.
  const workflowRunning = shallowRef(null)

  // What the ribbon and the console guard on (core/help/commands.js NEED_CHECKS), and the
  // image tab's overlay state the ribbon's contextual tab shows.
  const ribbon = useRibbonState({
    tabs: ui.tabs,
    workspace: {
      imagesLoading: workspace.imagesLoading,
      selected: workspace.selected,
      kpImageCount: workspace.kpImageCount,
      footprintCount: workspace.footprintCount,
      sparseReady: workspace.sparseReady,
      cloudReady: workspace.cloudReady,
      denseReady: workspace.denseReady,
      editableClouds: workspace.editableClouds,
      demReady: workspace.demReady,
      meshReady: workspace.meshReady,
      orthoReady: workspace.orthoReady,
      productReady: workspace.productReady,
    },
    filmSensors: ui.filmSensors,
    sensorForImage: ui.sensorForImage,
    activeImageGcps: ui.activeImageGcps,
    mapMode: ui.mapMode,
    mapMeasureTargets: ui.mapMeasureTargets,
    running: () => pipeline.progressOpen.value || !!dialogRunTitle.value || !!workflowRunning.value?.value,
  })

  // Workflows: the runner and the builder's handlers. Interactive blocks open their
  // command's dialog through the same dispatch as the ribbon.
  workflow = useWorkflowWiring({
    ready: {
      kpImageCount: workspace.kpImageCount,
      sparseReady: workspace.sparseReady,
      cloudReady: workspace.cloudReady,
      denseReady: workspace.denseReady,
      meshReady: workspace.meshReady,
      demReady: workspace.demReady,
      orthoReady: workspace.orthoReady,
      posedImageCount: workspace.posedImageCount,
    },
    pipeline: {
      runDetect: pipeline.runDetect,
      runMatch: pipeline.runMatch,
      runReconstruct: pipeline.runReconstruct,
      runComputeDepthMaps: pipeline.runComputeDepthMaps,
      runDensify: pipeline.runDensify,
      runGenerateDem: pipeline.runGenerateDem,
      runGenerateOrtho: pipeline.runGenerateOrtho,
      runGenerateMesh: pipeline.runGenerateMesh,
      runEditClouds: pipeline.runEditClouds,
      runTextureMesh: pipeline.runTextureMesh,
      cancelRun: pipeline.cancelRun,
      progress: pipeline.progress,
    },
    openInteractive: (...args) => send(...args),
    afterRun: afterWorkflow,
  })

  workflowRunning.value = workflow.workflowRunning

  // Work in flight (a run's progress modal, a workflow, or a dialog's own run such as Read
  // text): open, switch and delete wait.
  const isComputing = () => pipeline.progressOpen.value || !!dialogRunTitle.value
  const isBusy = () => isComputing() || workflow.workflowRunning.value

  // The console's command line acts through this: the same dispatch and guard state as
  // the ribbon, plus the workflow runner and the stores its verbs read (run, stats, set,
  // pair, select). The operation registry runs through it too (useOperations.js).
  const consoleEnv = useConsoleEnv({
    dispatch: (...args) => send(...args),
    commandState: ribbon.commandState,
    workflowRunner: workflow.workflowRunner,
    matchStats: workspace.matchStats,
    isBusy,
    isComputing,
    workflowState: workflow.workflowState,
  })

  return { pipeline, workspace, ribbon, workflow, isBusy, consoleEnv }
}
