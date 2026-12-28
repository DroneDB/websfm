// Depth-map planes (Stage A) and their index.
import { trackPersistence, persistenceLock, ignoreMissing } from '../persistence.js'
import { pluralize } from '../../core/textFormat.js'
import { DEPTH_BIN_KEYS, planeBytes } from '../../core/dense/depthMapCodec.js'
import { getProjectDir, getSubDir, moveFile, readJson, removeFileIn, writeBin, writeJson } from './base.js'
import { hasRunJournal } from './runs.js'

// ── Depth-map planes ──────────────────────────────────────────────────────────
// The dense Stage A output: minutes of PatchMatch per image, so it is persisted
// rather than recomputed (the one exception to "everything recomputable is
// recomputed" — see core/dense/depthMapCodec.js for the layout and why).
// Metadata → depthmaps/index.json:
//   { version: 1, sparseCloudId, sparseCreatedAt, settings,
//     maps: [{ uuid, width, height, K, R, t, hasNormals }] }
// The per-pixel planes go in sibling binaries, `{uuid}.{depth|cost|nrm|rgb}.bin`,
// so the store can read the index (tiny) on project open and hydrate the planes
// (hundreds of MB) only when densify / ortho actually need them.

async function removeStaleDepthBins(dir, keepUuids) {
  const stale = []
  for await (const name of dir.keys()) {
    const m = name.match(/^(.+)\.(?:depth|cost|nrm|rgb)\.bin$/)
    if (m && !keepUuids.has(m[1])) stale.push(name)
  }
  for (const name of stale) await removeFileIn(dir, name)
}

// Every change of the index is made under this lock: each reads or replaces what the one before
// it left.
const indexLock = (projectId, work) => persistenceLock(`depth-index:${projectId}`, work)
async function writeIndex(dir, index) {
  await writeJson(dir, 'index.json', index)
  await removeStaleDepthBins(dir, new Set(index.maps.map((m) => m.uuid)))
}

// `entries`: [{ uuid, buffers: { depth, cost, nrm, rgb } }] — buffers as
// ArrayBuffers (writing does not detach them, so the caller's cache stays live).
export async function saveDepthPlanes(projectId, index, entries) {
  return trackPersistence('saveDepthPlanes:' + String(projectId), () =>
    indexLock(projectId, async () => {
      const dir = await getSubDir(projectId, 'depthmaps')
      await removeFileIn(dir, 'index.json') // as beginDepthPlanes: no index over half a set
      for (const { uuid, buffers } of entries) {
        for (const key of DEPTH_BIN_KEYS) {
          const buf = buffers?.[key]
          const name = `${uuid}.${key}.bin`
          if (buf && buf.byteLength) await writeBin(dir, name, buf)
          else await removeFileIn(dir, name) // e.g. nrm absent
        }
      }
      await writeIndex(dir, index) // and drop planes of images no longer mapped
    }),
  )
}

// Streamed Stage A writes one map's planes as it finishes and the
// index last, so a run that dies midway never leaves an index pointing at a
// half-written set; `beginDepthPlanes` drops the old index first for the same reason.
export async function beginDepthPlanes(projectId) {
  return trackPersistence('beginDepthPlanes:' + String(projectId), () =>
    indexLock(projectId, async () => removeFileIn(await getSubDir(projectId, 'depthmaps'), 'index.json')),
  )
}

// Write the given planes of one map (`{ depth, cost, nrm, rgb }` ArrayBuffers or
// views). A key set to null is removed (e.g. no normals); an absent key is untouched,
// which is how the filter pass rewrites depth alone.
export async function saveDepthPlane(projectId, uuid, buffers) {
  return trackPersistence('saveDepthPlane:' + String(projectId) + ':' + String(uuid), async () => {
    const dir = await getSubDir(projectId, 'depthmaps')
    for (const key of DEPTH_BIN_KEYS) {
      if (!(key in buffers)) continue
      const buf = buffers[key],
        name = `${uuid}.${key}.bin`
      if (buf && buf.byteLength) await writeBin(dir, name, buf)
      else await removeFileIn(dir, name)
    }
  })
}

// The geometric-consistency pass (stores/reconstruction/depthRun.js) writes the planes that it
// changes beside the first-pass ones, as `<uuid>.g.<key>.bin`: later maps of the same pass still
// read first-pass planes (and a File read after its file was rewritten fails). Each takes its
// place once no map reads the one before it (stores/reconstruction/depthRelease.js). What an
// interrupted run leaves staged is for the run that is continued from its journal: with no
// journal it goes as the project is opened (removeOrphanStagedDepthPlanes), and
// commitDepthIndex's stale sweep drops it too.
// The cross-view filter stages its planes the same way, as `<uuid>.f.<key>.bin`
// (tag 'f'), so a filter that stops partway leaves every saved map unfiltered and
// can simply run again.
export async function saveStagedDepthPlane(projectId, uuid, buffers, tag = 'g') {
  return saveDepthPlane(projectId, `${uuid}.${tag}`, buffers)
}

// Once no map reads it, a staged plane replaces the one before it (a rename where OPFS has
// FileSystemFileHandle.move, else a copy). Idempotent: a plane already promoted has no staged
// file left, so a promotion that stopped partway can run again.
export async function promoteStagedDepthPlanes(projectId, uuids, tag = 'g', keys = DEPTH_BIN_KEYS) {
  return trackPersistence('promoteStagedDepthPlanes:' + String(projectId), async () => {
    const dir = await getSubDir(projectId, 'depthmaps')
    for (const uuid of uuids) {
      for (const key of keys) {
        const staged = `${uuid}.${tag}.${key}.bin`,
          name = `${uuid}.${key}.bin`
        try {
          await dir.getFileHandle(staged)
        } catch (error) {
          ignoreMissing(error)
          continue
        }
        await removeFileIn(dir, name)
        await moveFile(dir, staged, dir, name)
      }
    }
  })
}

// The staged planes of a project with no journal of a depth run. A journal is on disk before
// the first plane of its run is staged, so the folder is listed before the journal is looked
// for: what a run stages meanwhile is not removed.
// A clean-up is no save and never fails, as a failed one is shown as unsaved changes and stops
// an export: what cannot be read or removed now is left for the next open.
export async function removeOrphanStagedDepthPlanes(projectId) {
  return trackPersistence('removeOrphanStagedDepthPlanes:' + String(projectId), async () => {
    try {
      const dir = await (await getProjectDir(projectId)).getDirectoryHandle('depthmaps')
      const staged = []
      for await (const name of dir.keys()) if (/\.[gf]\.(?:depth|cost|nrm|rgb)\.bin$/.test(name)) staged.push(name)
      if (!staged.length || (await hasRunJournal(projectId, 'depth'))) return
      for (const name of staged) await removeFileIn(dir, name).catch(() => {})
    } catch {
      // No folder, or it cannot be listed, or the journal not be looked for: nothing is removed.
    }
  })
}

// Commit a streamed set: the index, then drop planes of images it does not list.
export async function commitDepthIndex(projectId, index) {
  return trackPersistence('commitDepthIndex:' + String(projectId), () =>
    indexLock(projectId, async () => writeIndex(await getSubDir(projectId, 'depthmaps'), index)),
  )
}

// Take a photo's map out of the index. One after another: each writes the index that the one
// before it left, or the last of several photos removed at once would name the maps of the others.
export async function forgetDepthMap(projectId, uuid) {
  return trackPersistence(`forgetDepthMap:${projectId}:${uuid}`, () =>
    indexLock(projectId, async () => {
      const index = await loadDepthIndex(projectId)
      if (!index?.maps?.some((m) => m.uuid === uuid)) return
      const maps = index.maps.filter((m) => m.uuid !== uuid)
      await writeIndex(await getSubDir(projectId, 'depthmaps'), { ...index, maps })
    }),
  )
}

export async function loadDepthIndex(projectId) {
  try {
    const dir = await getSubDir(projectId, 'depthmaps')
    return await readJson(dir, 'index.json')
  } catch {
    return null
  }
}

const REQUIRED_KEYS = ['depth', 'cost', 'rgb']

/**
 * Which maps have their files: → (uuid, tag?) => boolean, from one directory listing.
 * `tag` ('g' or 'f'): a staged plane counts for the one it replaces, as while a promotion
 * is under way. `<uuid>.g` asks for a staged map alone.
 */
export async function depthFilesPresent(projectId) {
  const names = new Set()
  try {
    for await (const name of (await getSubDir(projectId, 'depthmaps')).keys()) names.add(name)
  } catch (error) {
    ignoreMissing(error)
  }
  const has = (stem) => REQUIRED_KEYS.map((key) => names.has(`${stem}.${key}.bin`))
  return (uuid, tag = null) => {
    const staged = tag ? has(`${uuid}.${tag}`) : []
    return has(uuid).every((there, k) => there || !!staged[k])
  }
}

// Read handles, not planes. Validate every required sidecar before computation. A map
// without files is an error, never left out: its product would lack the photo.
export async function loadDepthFiles(projectId, metas) {
  const dir = await getSubDir(projectId, 'depthmaps'),
    out = []
  let gone = 0
  for (const meta of metas) {
    const files = {}
    for (const key of DEPTH_BIN_KEYS) {
      try {
        files[key] = await (await dir.getFileHandle(`${meta.uuid}.${key}.bin`)).getFile()
      } catch (error) {
        ignoreMissing(error)
        files[key] = null
      }
    }
    if (REQUIRED_KEYS.every((k) => !files[k]?.size)) {
      gone++
      continue
    }
    const want = planeBytes(meta.width, meta.height)
    for (const key of DEPTH_BIN_KEYS) {
      if (key === 'nrm' && !files.nrm?.size) continue // normals are optional
      if (files[key]?.size !== want[key])
        throw new Error(`Corrupt depth map ${meta.uuid} (${key}); recompute depth maps`)
    }
    out.push({ ...meta, files })
  }
  if (gone)
    throw new Error(
      `The files of ${gone.toLocaleString('en')} of ${pluralize(metas.length, 'depth map')} are gone; run Depth Maps again`,
    )
  return out
}

export async function deleteDepthPlanes(projectId) {
  return trackPersistence('deleteDepthPlanes:' + String(projectId), () =>
    indexLock(projectId, async () => {
      try {
        const dir = await getSubDir(projectId, 'depthmaps')
        await removeFileIn(dir, 'index.json')
        await removeStaleDepthBins(dir, new Set())
      } catch (error) {
        ignoreMissing(error)
      }
    }),
  )
}
