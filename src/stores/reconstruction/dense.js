import { createDepthRun } from './depthRun.js'
import { createMeshRun } from './meshRun.js'
import { createFusionRun } from './fusionRun.js'
import { isAbort } from '../../workers/computeClient.js'

// The dense pipeline, split out of useReconstructionStore: Stage A depth maps
// (PatchMatch MVS in the workers, persisted per image), the saved-map filter,
// fusion into the dense cloud (streamed over the worker pool when the maps are on
// disk), and Poisson meshing. Each run checks it is still current — same project,
// same main sparse model — before it commits anything.
//
// Deps are the store's own refs and helpers; the store keeps the state.
export function createDense({
  beginStreamedDepthMaps,
  clipToRegion,
  clouds,
  denseSummary,
  depthMapInput,
  depthMaps,
  depthMapsMeta,
  depthMapsRegion,
  depthSummary,
  images,
  imagesStore,
  isPersisting,
  loadDepthIndexIntoMeta,
  log,
  mainSparseCloud,
  meshSource,
  meshSources,
  surveyUp,
  save,
  persistDepthMaps,
  projects,
  reconStatus,
  sensors,
  summary,
  upsertDenseCloud,
  upsertMeshCloud,
  textureForMesh,
  withRegion,
  activeRegion,
  areaSuggestion,
  withLodBuildsHeld,
  holdCloudPoints,
  extractCloudPoints,
  keepInOctree,
}) {
  // A run's Cancel rejects with an AbortError (computeClient.js cancelRun): a cancel,
  // logged as one, the status back to idle — not an error.
  const cancelled = (err, what, area = 'Products') => {
    if (!isAbort(err)) return false
    log(`${what} cancelled`, 'info', area)
    reconStatus.value = 'idle'
    return true
  }
  // Depth maps, meshing and fusion,
  // each in its own file beside this one.
  const {
    computeDepthMaps,
    depthCameraKeys,
    depthPhotoCount,
    warnPhotosLeftOut,
    filterSavedDepthMaps,
    keptDepthDetail,
    previewDepthDetail,
  } = createDepthRun({
    activeRegion,
    areaSuggestion,
    beginStreamedDepthMaps,
    cancelled,
    depthMaps,
    depthMapsMeta,
    depthMapsRegion,
    depthSummary,
    images,
    imagesStore,
    isPersisting,
    loadDepthIndexIntoMeta,
    log,
    mainSparseCloud,
    persistDepthMaps,
    projects,
    reconStatus,
    sensors,
    summary,
    withRegion,
  })
  const { generateMesh, meshDepthInputs } = createMeshRun({
    activeRegion,
    cancelled,
    clipToRegion,
    clouds,
    denseSummary,
    log,
    mainSparseCloud,
    meshSource,
    meshSources,
    reconStatus,
    save,
    textureForMesh,
    upsertMeshCloud,
    // An object capture has no flight, and no edges of one to keep.
    vertical: () => (projects.currentSceneType === 'object' ? null : surveyUp()),
    withLodBuildsHeld,
    holdCloudPoints,
    extractCloudPoints,
  })
  const { densify, densifyParallel } = createFusionRun({
    cancelled,
    denseSummary,
    depthMapInput,
    depthMaps,
    images,
    loadDepthIndexIntoMeta,
    log,
    mainSparseCloud,
    warnPhotosLeftOut,
    projects,
    reconStatus,
    save,
    summary,
    upsertDenseCloud,
    withRegion,
    keepInOctree,
  })

  return {
    computeDepthMaps,
    depthCameraKeys,
    depthPhotoCount,
    warnPhotosLeftOut,
    filterSavedDepthMaps,
    keptDepthDetail,
    previewDepthDetail,
    densifyParallel,
    densify,
    generateMesh,
    meshDepthInputs,
  }
}
