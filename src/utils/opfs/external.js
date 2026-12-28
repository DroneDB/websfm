// External reference rasters: the index, height planes, sources and COGs.
import { trackPersistence, ignoreMissing } from '../persistence.js'
import { getSubDir, readBin, removeFileIn, writeBin, writeFileIn, writeJson } from './base.js'

// ── External reference rasters ────────────────────────────────────────────────
// Imported georeferenced DEMs / orthophotos: evidence the user brought in, which
// the pipeline never overwrites. Same lazy shape as the depth-map planes, and
// for the same reason — a REMA tile is hundreds of MB, so eagerly loading it on
// project open would undo the dense memory budget.
//
// Metadata → external/index.json:
//   { version: 1, rasters: [RasterMeta] }   (RasterMeta incl. previewDataUrl)
// Pixel plane → external/{id}.bin, or the file that the record names (`planeFile`) once
//   the pixels were written again; read only by ensureRasterLoaded(id).
// Original file → external/{id}.src, kept as the source of truth so
//   "Treat as DEM / orthophoto" can re-decode (a DEM plane is Float32, an ortho
//   plane is RGBA — the interpretations are NOT interchangeable in memory, so a
//   flip is a re-decode, not a relabel). Same arrangement as an ingested TIFF,
//   whose original stays in OPFS behind the derived display/compute blobs.
//
// A file that changes is written under a new name, and the index that names it follows. A
// file goes only once the index on disk no longer names it (pruneExternalFiles).

export async function saveExternalIndex(projectId, index) {
  return trackPersistence('saveExternalIndex:' + String(projectId), async () => {
    const dir = await getSubDir(projectId, 'external')
    await writeJson(dir, 'index.json', index)
  })
}

/** The file of a raster's pixel plane. */
export const planeFileOf = (raster) => raster.planeFile ?? `${raster.id}.bin`

/** A name for a raster's plane that no file has yet. */
export const newPlaneFile = (raster) => `${raster.id}-${crypto.randomUUID()}.bin`

// Null when there is none: no file, or an empty one of a tab that died before its first write.
// Throws when it is there and cannot be read: what it names is unknown then, not nothing.
export async function loadExternalIndex(projectId) {
  let handle
  try {
    handle = await (await getSubDir(projectId, 'external')).getFileHandle('index.json')
  } catch (error) {
    ignoreMissing(error)
    return null
  }
  const text = await (await handle.getFile()).text()
  if (!text) return null
  const index = JSON.parse(text)
  if (!Array.isArray(index?.rasters)) throw new Error('it holds no list')
  return index
}

// Write one raster's plane (`name`: planeFileOf). Does not detach `buffer`, so the
// caller's in-memory source stays usable straight after the import.
export async function saveExternalPlane(projectId, name, buffer) {
  return trackPersistence('saveExternalPlane:' + String(projectId) + ':' + name, async () => {
    const dir = await getSubDir(projectId, 'external')
    await writeBin(dir, name, buffer)
  })
}

export async function loadExternalPlane(projectId, name) {
  try {
    const dir = await getSubDir(projectId, 'external')
    return await readBin(dir, name)
  } catch {
    return null
  }
}

// Whether it is there, whole (`bytes`) — an ortho imported for tiled display has no plane by design,
// and reading hundreds of MB just to learn that one exists would undo lazy loading.
export async function hasExternalPlane(projectId, name, bytes) {
  try {
    const handle = await (await getSubDir(projectId, 'external')).getFileHandle(name)
    return (await handle.getFile()).size === bytes
  } catch {
    return false
  }
}

// The original imported file, kept so a kind flip can re-decode.
export async function saveExternalSource(projectId, id, blob) {
  return trackPersistence('saveExternalSource:' + String(projectId) + ':' + String(id), async () => {
    const dir = await getSubDir(projectId, 'external')
    await writeFileIn(dir, `${id}.src`, blob)
  })
}

export async function saveExternalCog(projectId, id, blob) {
  return trackPersistence('saveExternalCog:' + String(projectId) + ':' + id, async () => {
    await writeFileIn(await getSubDir(projectId, 'external'), `${id}.cog`, blob)
  })
}
export async function loadExternalCog(projectId, id) {
  try {
    return await (await (await getSubDir(projectId, 'external')).getFileHandle(`${id}.cog`)).getFile()
  } catch {
    return null
  }
}

export async function loadExternalSource(projectId, id) {
  try {
    const dir = await getSubDir(projectId, 'external')
    const fh = await dir.getFileHandle(`${id}.src`)
    return await fh.getFile()
  } catch {
    return null
  }
}

// Drop every file (plane, original, tiled display) that belongs to none of `rasters()`: those
// of the index on disk and, where they differ, of the store, asked for right before each file
// goes, as one can be added meanwhile.
export async function pruneExternalFiles(projectId, rasters) {
  return trackPersistence('pruneExternalFiles:' + String(projectId), async () => {
    const isOf = (name) => (r) => [planeFileOf(r), `${r.id}.src`, `${r.id}.cog`].includes(name)
    try {
      const dir = await getSubDir(projectId, 'external')
      const stale = []
      for await (const name of dir.keys()) {
        if (/\.(?:bin|src|cog)$/.test(name)) stale.push(name)
      }
      for (const name of stale) if (!rasters().some(isOf(name))) await removeFileIn(dir, name)
    } catch (error) {
      ignoreMissing(error)
    }
  })
}

export async function deleteExternalAll(projectId) {
  return trackPersistence('deleteExternalAll:' + String(projectId), async () => {
    try {
      const dir = await getSubDir(projectId, 'external')
      await removeFileIn(dir, 'index.json')
      await pruneExternalFiles(projectId, () => [])
    } catch (error) {
      ignoreMissing(error)
    }
  })
}
