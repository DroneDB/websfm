// What a project can publish to a dataset, and under which names: the main product of each
// kind, whether its file can carry its coordinate system, and whether it is outdated.
// Pure: plain records in, plain values out (composables/exports/publishSet.js writes the
// files).

import { mainOf } from './productSet.js'
import { crsTagInfo } from './geotiff.js'
import { isStreamed } from '../lod/streamed.js'
import { estimateExportBytes } from '../io/exportSize.js'

/** The kinds, in the order they are listed. A DEM of all points is a DSM, of the ground points a DTM. */
export const PUBLISH_KINDS = ['ortho', 'dsm', 'dtm', 'cloud', 'mesh']

const FILES = { ortho: 'orthophoto.tif', dsm: 'dsm.tif', dtm: 'dtm.tif', cloud: 'point_cloud.laz' }
const FORMATS = { ortho: 'GeoTIFF', dsm: 'GeoTIFF', dtm: 'GeoTIFF', cloud: 'LAZ', mesh: 'OBJ' }

// The mesh keeps a folder of its own with a fixed name, by which a later run tells its
// textures from photos.
export const MESH_FOLDER = 'websfm_model'
export const MESH_BASE = 'model'
export const MESH_SIDECAR = `${MESH_FOLDER}/${MESH_BASE}.geo.json`

/** The path of a kind's file, relative to the folder published into (not the mesh's). */
export const publishPath = (kind) => FILES[kind]

const demOf = (points) => (p) => (p.points ?? 'all') === points
// Which list holds a kind's records, their record kind, and which of them count.
const SOURCES = {
  ortho: { list: 'rasterProducts', kind: 'ortho' },
  dsm: { list: 'rasterProducts', kind: 'dem', accept: demOf('all') },
  dtm: { list: 'rasterProducts', kind: 'dem', accept: demOf('ground') },
  cloud: { list: 'clouds', kind: 'dense', accept: (c) => c.count > 0 },
  mesh: { list: 'clouds', kind: 'mesh', accept: (c) => c.count > 0 },
}

/** The record `id` names among those of a publish kind, else null. */
export function publishRecord(kind, id, records) {
  const source = SOURCES[kind]
  return records[source.list].find((r) => r.id === id && r.kind === source.kind && (source.accept?.(r) ?? true)) ?? null
}

/**
 * The `crs` of a mesh's sidecar: a definition in metres, as the mesh's coordinates are, of
 * a projected CRS. A CRS in another unit is written as its own projection in metres (the
 * false easting and northing of a proj4 definition are metres whatever its unit). Null
 * when there is none to write.
 * @param {{ crs: string|null, geographic?: boolean, metresPerUnit?: number|null, definition?: string|null }} frame
 */
export function meshSidecarCrs({ crs, geographic = false, metresPerUnit = null, definition = null }) {
  if (!crs || geographic || !(metresPerUnit > 0)) return null
  if (metresPerUnit === 1) return /^EPSG:\d+$/i.test(crs) ? crs : definition
  if (!definition?.startsWith('+')) return null
  return `${definition.replace(/\s*\+(units|to_meter|vunits|vto_meter)=\S+/g, '').trim()} +units=m`
}

/**
 * Why a product cannot be published, or null. `frame` is the one a cloud or a mesh would be
 * written in ({ crs: null } without a georeference, which they may be published without).
 *   'no-crs'            a raster in the local frame: it has no place on a map
 *   'no-file'           an orthophoto without its stored file
 *   'crs-not-writable'  the file cannot name the CRS
 *   'crs-geographic'    a mesh needs metres, and its CRS is in degrees
 *   'imported'          reference data imported into the project, in its own coordinates
 * @returns {string|null}
 */
export function publishReason(kind, record, frame) {
  if (kind === 'cloud' || kind === 'mesh') {
    if (record.imported || isStreamed(record)) return 'imported'
    if (!frame.crs) return null
    if (kind === 'cloud') return /^EPSG:\d+$/i.test(frame.crs) ? null : 'crs-not-writable'
    if (frame.geographic) return 'crs-geographic'
    return meshSidecarCrs(frame) ? null : 'crs-not-writable'
  }
  const { crs, code } = crsTagInfo(record)
  if (!crs) return 'no-crs'
  if (!code) return 'crs-not-writable'
  return kind === 'ortho' && !record.cog ? 'no-file' : null
}

const textured = (mesh) => !!(mesh.uv && mesh.texture)

function filesOf(kind, record, frame) {
  if (kind !== 'mesh') return [FILES[kind]]
  const name = (suffix) => `${MESH_FOLDER}/${MESH_BASE}${suffix}`
  const materials = textured(record)
    ? [
        name('.mtl'),
        ...record.texture.pages.map((p, k) => name(`_atlas${k}.${p.type === 'image/png' ? 'png' : 'jpg'}`)),
      ]
    : []
  return [...(frame.crs ? [MESH_SIDECAR] : []), ...materials, name('.obj')]
}

// A rough size, to set beside the free space: the stored file where there is one.
function estimatedBytes(kind, record) {
  if (kind === 'cloud') return estimateExportBytes({ kind: 'cloud', format: 'laz', points: record.count })
  if (kind === 'mesh') {
    const geometry = { kind: 'mesh', format: 'obj', vertices: record.nVerts, triangles: record.count }
    return estimateExportBytes(geometry) + (textured(record) ? record.texture.data.length : 0)
  }
  return record.cog?.size ?? record.width * record.height * Float32Array.BYTES_PER_ELEMENT
}

/**
 * What can be published: of each kind the main product, else the newest one.
 * @param {{ clouds: any[], rasterProducts: any[], mainProductIds: Record<string, string>,
 *   statusOf: (record: any) => { outdated: boolean, reason: any },
 *   frame: { crs: string|null, geographic?: boolean, metresPerUnit?: number|null, definition?: string|null } }} project
 * @returns {{ kind: string, productId: string, name: string, format: string, files: string[],
 *   estimatedBytes: number, crs: string|null, available: boolean, reason: string|null,
 *   outdated: boolean, outdatedReason: any, selected: boolean }[]}
 *   `files` in upload order; `selected`: published unless the user says otherwise.
 */
export function publishPlan({ clouds, rasterProducts, mainProductIds, statusOf, frame }) {
  const lists = { clouds, rasterProducts }
  return PUBLISH_KINDS.flatMap((kind) => {
    const source = SOURCES[kind]
    const list = source.accept ? lists[source.list].filter(source.accept) : lists[source.list]
    const record = mainOf(list, source.kind, mainProductIds[source.kind])
    if (!record) return []
    const reason = publishReason(kind, record, frame)
    const { outdated, reason: outdatedReason } = statusOf(record)
    const crs = kind === 'cloud' || kind === 'mesh' ? frame.crs : crsTagInfo(record).crs
    return [
      {
        kind,
        productId: record.id,
        name: record.name,
        format: FORMATS[kind],
        files: filesOf(kind, record, frame),
        estimatedBytes: estimatedBytes(kind, record),
        crs,
        available: !reason,
        reason,
        outdated,
        outdatedReason,
        selected: !reason && !outdated,
      },
    ]
  })
}
