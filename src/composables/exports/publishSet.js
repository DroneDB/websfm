// The files of the products a project publishes to a dataset: what can be published
// (core/products/publishPlan.js) and, one product at a time, its files as Blobs. They are
// written by the same code as the downloads (exports/rasters.js, exports/clouds.js); only
// the choice of format and names is made here.

import { demCogBlob } from './rasters.js'
import { cloudFileBlob, meshExportInput } from './clouds.js'
import { useReconstructionStore } from '../../stores/useReconstructionStore.js'
import { useLog } from '../useLog.js'
import { exportMeshFile, releaseIdleWorkers } from '../../workers/computeClient.js'
import { readZipIndex, zipEntryBlob } from '../../utils/zip.js'
import { similarityForExport } from '../../core/products/exportFrame.js'
import {
  MESH_BASE,
  MESH_FOLDER,
  MESH_SIDECAR,
  meshSidecarCrs,
  publishPath,
  publishPlan,
  publishReason,
  publishRecord,
} from '../../core/products/publishPlan.js'
import { ensureProjection, isGeographic, metresPerCrsUnit, projDefinition } from '../../core/crs.js'

// The frame clouds and meshes are written in: the project's CRS with a georeference that
// fits, else the local one a download gives them. Never fits a georeference.
async function publishFrame(recon) {
  const placement = similarityForExport(await recon.effectiveFrameSpec())
  const crs = placement.source === 'georef' && placement.crs !== 'local' ? placement.crs : null
  if (!crs) return { placement, crs: null }
  await ensureProjection(crs)
  return {
    placement,
    crs,
    geographic: isGeographic(crs),
    metresPerUnit: metresPerCrsUnit(crs),
    definition: projDefinition(crs),
  }
}

/** What can be published now (publishPlan). */
export async function listPublishable({ recon = useReconstructionStore() } = {}) {
  return publishPlan({
    clouds: recon.clouds,
    rasterProducts: recon.rasterProducts,
    mainProductIds: recon.mainProductIds,
    statusOf: (record) => recon.productStatus(record),
    frame: await publishFrame(recon),
  })
}

// The hole value of a published DEM. A number, not the NaN of a stored DEM: the server's
// build of a raster tagged NaN keeps no nodata value, and its holes read as heights of 0.
const DEM_NODATA = -9999

async function rasterFiles(kind, record, { log }) {
  // The orthophoto is stored as the file to publish: an RGBA Cloud-Optimized GeoTIFF.
  const blob =
    kind === 'ortho'
      ? record.cog
      : await demCogBlob(record, { nodata: DEM_NODATA, onLog: (m, l, c) => log(m, l, c ?? 'Export') })
  return [{ path: publishPath(kind), blob }]
}

async function cloudFiles(record, frame, { log }) {
  const blob = await cloudFileBlob(
    record,
    { format: 'laz', includeColor: true, applyGeoref: true },
    { exportSimilarity: async () => frame.placement, log },
  )
  return [{ path: publishPath('cloud'), blob }]
}

// The mesh as separate files, the .obj first, and the offset its coordinates are relative
// to. Without a CRS there is no sidecar to say an offset, so there is none: the mesh is
// written as a download is, in the coordinates of the point cloud published with it.
async function writeMesh(input, frame, options) {
  if (frame.crs) return exportMeshFile({ ...input, model: { unitScale: frame.metresPerUnit } }, options)
  const { blob, ext } = await exportMeshFile(input, options)
  if (ext !== 'zip') return { files: [{ name: `${MESH_BASE}.obj`, blob }], offset: [0, 0, 0] }
  const files = []
  for (const entry of await readZipIndex(blob)) files.push({ name: entry.name, blob: await zipEntryBlob(blob, entry) })
  return { files, offset: [0, 0, 0] }
}

// The sidecar first: the server's build of the model reads it, so it must be there when the
// .obj arrives. The .obj last, after the materials it names.
async function meshFiles(record, frame, { log, signal }) {
  const { mesh, texture } = await meshExportInput(record)
  signal?.throwIfAborted()
  const {
    files: [obj, ...materials],
    offset,
  } = await writeMesh({ mesh, texture, format: 'obj', sim: frame.placement.sim, name: MESH_BASE }, frame, {
    onLog: (m, l, c) => log(m, l, c ?? 'Export'),
  })
  const files = [...materials, obj].map((f) => ({ path: `${MESH_FOLDER}/${f.name}`, blob: f.blob }))
  if (!frame.crs) return files
  const sidecar = JSON.stringify({ crs: meshSidecarCrs(frame), offset })
  return [{ path: MESH_SIDECAR, blob: new Blob([sidecar], { type: 'application/json' }) }, ...files]
}

// `promise`, or the signal's reason as soon as it aborts.
function unlessAborted(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

const refuse = (code, message) => Object.assign(new Error(message), { code })

/**
 * The files of one product, in the order to upload them.
 *
 * An aborted `signal` rejects at once with its reason (an AbortError). It does not end a
 * job a worker is already running: a caller under the app's run Cancel passes runSignal()
 * and calls stopRun() (workers/computeClient.js), which does.
 * @param {{ kind: string, productId: string }} item an entry of listPublishable
 * @param {{ recon?: any, log?: Function, signal?: AbortSignal|null }} [options]
 * @returns {Promise<{ path: string, blob: Blob }[]>} paths relative to the folder
 *   published into. Rejects with an Error whose `code` is 'removed' or a reason of
 *   publishReason when the product changed since it was listed.
 */
export async function produceProduct(
  { kind, productId },
  { recon = useReconstructionStore(), log = useLog().log, signal = null } = {},
) {
  signal?.throwIfAborted()
  const produce = async () => {
    const raster = kind !== 'cloud' && kind !== 'mesh'
    const frame = raster ? { crs: null } : await publishFrame(recon)
    signal?.throwIfAborted()
    const record = publishRecord(kind, productId, recon)
    if (!record) throw refuse('removed', 'the product to publish was removed')
    const reason = publishReason(kind, record, frame)
    if (reason) throw refuse(reason, `"${record.name}" cannot be published (${reason})`)
    if (raster) return rasterFiles(kind, record, { log })
    return (kind === 'cloud' ? cloudFiles : meshFiles)(record, frame, { log, signal })
  }
  try {
    return await unlessAborted(produce(), signal)
  } finally {
    // A large product leaves its worker's memory at the high-water mark: give it back
    // before the next one (nothing happens while a job is still running).
    releaseIdleWorkers()
  }
}
