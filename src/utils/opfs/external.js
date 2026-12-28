// External reference rasters: the index, height planes, sources and COGs.
import { trackPersistence, ignoreMissing } from '../persistence.js'
import { getSubDir, readBin, removeFileIn, unreadableName, writeBin, writeFileIn, writeJson } from './base.js'
import { checkNotHeld, isHeld, loadGuarded, wasUnread } from './unreadable.js'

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

const INDEX_PATH = 'external/index.json'
const UNREADABLE_INDEX = unreadableName('index.json')

export async function saveExternalIndex(projectId, index) {
  return trackPersistence('saveExternalIndex:' + String(projectId), async () => {
    checkNotHeld(projectId, INDEX_PATH)
    const dir = await getSubDir(projectId, 'external')
    await writeJson(dir, 'index.json', index)
  })
}

/** The file of a raster's pixel plane. */
export const planeFileOf = (raster) => raster.planeFile ?? `${raster.id}.bin`

/** A name for a raster's plane that no file has yet. */
export const newPlaneFile = (raster) => `${raster.id}-${crypto.randomUUID()}.bin`

// null when the project has none, or it is there but cannot be read (opfs/unreadable.js
// keeps it, and the rasters' files stay too: see pruneExternalFiles).
export async function loadExternalIndex(projectId) {
  let dir
  try {
    dir = await getSubDir(projectId, 'external')
  } catch {
    return null
  }
  return loadGuarded(projectId, dir, 'external', 'index.json')
}

/** Whether the last read of the index failed, though it was there: held or damaged. */
export const wasExternalIndexUnread = (projectId) => wasUnread(projectId, INDEX_PATH)

/** Whether it failed and the index could not be copied either, so that nothing is written over it. */
export const isExternalIndexHeld = (projectId) => isHeld(projectId, INDEX_PATH)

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
// goes, as one can be added meanwhile. While an index that could not be read lies beside them
// (UNREADABLE_INDEX), the rasters it lists are not among these though they are the user's:
// nothing is dropped then.
export async function pruneExternalFiles(projectId, rasters) {
  return trackPersistence('pruneExternalFiles:' + String(projectId), async () => {
    const isOf = (name) => (r) => [planeFileOf(r), `${r.id}.src`, `${r.id}.cog`].includes(name)
    try {
      const dir = await getSubDir(projectId, 'external')
      const names = []
      for await (const name of dir.keys()) names.push(name)
      if (names.includes(UNREADABLE_INDEX)) return
      await removeSidecars(dir, names, (name) => rasters().some(isOf(name)))
    } catch (error) {
      ignoreMissing(error)
    }
  })
}

async function removeSidecars(dir, names, isKept) {
  for (const name of names) if (/\.(?:bin|src|cog)$/.test(name) && !isKept(name)) await removeFileIn(dir, name)
}

export async function deleteExternalAll(projectId) {
  return trackPersistence('deleteExternalAll:' + String(projectId), async () => {
    checkNotHeld(projectId, INDEX_PATH)
    try {
      const dir = await getSubDir(projectId, 'external')
      const names = []
      for await (const name of dir.keys()) names.push(name)
      await removeFileIn(dir, 'index.json')
      await removeFileIn(dir, UNREADABLE_INDEX)
      await removeSidecars(dir, names, () => false)
    } catch (error) {
      ignoreMissing(error)
    }
  })
}
