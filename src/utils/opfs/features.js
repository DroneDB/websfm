// Keypoints, keypoint colours, descriptors and the packed matches document.
import { trackPersistence, persistenceLock, ignoreMissing } from '../persistence.js'
import { photoOfStem } from '../../core/features/featureFiles.js'
import { writeBinaryDocument, readBinaryDocument } from '../binaryDocument.js'
import {
  FLOATS_PER_KP,
  getProjectDir,
  getSubDir,
  readBin,
  readJson,
  removeFileIn,
  writeBin,
  writeFileIn,
  writeJson,
} from './base.js'

// ── Keypoints ─────────────────────────────────────────────────────────────────
// A file's name is the photo's, with the ID of the detection once it has one (`stem`:
// core/features/featureFiles.js). keypoints/{stem}.bin is the Keypoints `data` buffer itself (Float32, KP_STRIDE = 6:
// x, y, nx, ny, scale, response) and keypoint_colors/{stem}.bin its `rgb` (Uint8,
// N×3): core/features/keypoints.js. Saving writes them as they are, loading wraps the
// bytes — no object per keypoint either way.

// The files of a photo are saved together (stores/images/featureSaves.js, which tracks the save).
export async function saveKeypoints(projectId, stem, keypoints) {
  await writeFileIn(await getSubDir(projectId, 'keypoints'), stem + '.bin', keypoints.data)
}

// The Float32 data buffer, or null when the file is missing or malformed.
export async function loadKeypoints(projectId, stem) {
  try {
    const dir = await getSubDir(projectId, 'keypoints')
    const buffer = await (await (await dir.getFileHandle(stem + '.bin')).getFile()).arrayBuffer()
    if (buffer.byteLength % (FLOATS_PER_KP * 4)) return null
    return new Float32Array(buffer)
  } catch {
    return null
  }
}

// The stems that have a keypoint file — one directory listing, no file opened. A
// project open reads this instead of the keypoints themselves (they load per image on
// demand, useImagesStore.ensureKeypoints), so a missing sidecar still turns into
// "re-run detection" at open rather than at the first viewer that asks.
export async function listKeypointFiles(projectId) {
  const stems = new Set()
  try {
    const dir = await getSubDir(projectId, 'keypoints')
    for await (const name of dir.keys()) if (name.endsWith('.bin')) stems.add(name.slice(0, -4))
  } catch {
    /* no directory ⇒ none */
  }
  return stems
}

// ── Keypoint colours ────────────────────────────────────────────────────────
// Per-keypoint RGB sampled at detection (Uint8Array, N×3), parallel to keypoints;
// used to colour the sparse cloud. Absent ⇔ the keypoints carry no colour.

export async function saveColors(projectId, stem, keypoints) {
  const dir = await getSubDir(projectId, 'keypoint_colors')
  if (keypoints.rgb) await writeFileIn(dir, stem + '.bin', keypoints.rgb)
  else await removeFileIn(dir, stem + '.bin')
}

// The Uint8 rgb buffer, or null.
export async function loadColors(projectId, stem) {
  try {
    const dir = await getSubDir(projectId, 'keypoint_colors')
    return new Uint8Array(await (await (await dir.getFileHandle(stem + '.bin')).getFile()).arrayBuffer())
  } catch {
    return null
  }
}

// ── Descriptors ───────────────────────────────────────────────────────────────
// descriptors/{stem}.u8: SIFT as uint8 RootSIFT (N×128 bytes, × 512: COLMAP's rule,
// core/features/siftDescriptors.js). descriptors/{stem}.bin: Float32 (N×dim floats): the
// learned detectors'. The file name says the encoding; an image has one of the two
// (saving one removes the other). Not loaded into the image object: fetched on demand
// when matching.
const DESC_FILES = Object.freeze({ u8: '.u8', f32: '.bin' })
const stemOf = (name) => name.replace(/\.(u8|bin)$/, '')

export async function saveDescriptors(projectId, stem, descriptors) {
  const dir = await getSubDir(projectId, 'descriptors')
  const bytes = descriptors instanceof Uint8Array
  await writeFileIn(dir, stem + (bytes ? DESC_FILES.u8 : DESC_FILES.f32), descriptors)
  // After the write: a tab that dies between the two keeps the newer file, which
  // loadDescriptors picks by its time.
  await removeFileIn(dir, stem + (bytes ? DESC_FILES.f32 : DESC_FILES.u8))
}

// The stems that have a descriptor file: one directory listing, no file opened.
export async function listDescriptorFiles(projectId) {
  const stems = new Set()
  try {
    const dir = await getSubDir(projectId, 'descriptors')
    for await (const name of dir.keys()) stems.add(stemOf(name))
  } catch {
    /* no directory ⇒ none */
  }
  return stems
}

async function descriptorFile(dir, name) {
  try {
    return await (await dir.getFileHandle(name)).getFile()
  } catch {
    return null
  }
}

// A Uint8Array (.u8) or a Float32Array (.bin), or null when there is neither.
export async function loadDescriptors(projectId, stem) {
  try {
    const dir = await getSubDir(projectId, 'descriptors')
    const [u8, f32] = await Promise.all([
      descriptorFile(dir, stem + DESC_FILES.u8),
      descriptorFile(dir, stem + DESC_FILES.f32),
    ])
    if (u8 && (!f32 || u8.lastModified >= f32.lastModified)) return new Uint8Array(await u8.arrayBuffer())
    if (f32 && f32.size % 4 === 0) return new Float32Array(await f32.arrayBuffer())
    return null
  } catch {
    return null
  }
}

export async function deleteDescriptors(projectId, stem) {
  return trackPersistence('deleteDescriptors:' + String(projectId) + ':' + String(stem), async () => {
    const dir = await getSubDir(projectId, 'descriptors')
    for (const ext of Object.values(DESC_FILES)) await removeFileIn(dir, stem + ext)
  })
}

const FEATURE_DIRS = ['keypoints', 'keypoint_colors', 'descriptors']

/** Remove the keypoints, colours and descriptors of one detection of a photo. */
export async function deleteFeatures(projectId, stem) {
  return trackPersistence('deleteFeatures:' + String(projectId) + ':' + String(stem), async () => {
    for (const name of FEATURE_DIRS) {
      const dir = await getSubDir(projectId, name)
      for (const ext of Object.values(DESC_FILES)) await removeFileIn(dir, stem + ext)
    }
  })
}

/** Remove the feature files that `isKept(stem, uuid)` refuses, asked right before each goes. */
export async function pruneFeatures(projectId, isKept) {
  return trackPersistence('pruneFeatures:' + String(projectId), async () => {
    for (const folder of FEATURE_DIRS) {
      const dir = await getSubDir(projectId, folder)
      const names = []
      for await (const name of dir.keys()) names.push(name)
      for (const name of names) {
        const stem = stemOf(name)
        if (stem !== name && !isKept(stem, photoOfStem(stem))) await removeFileIn(dir, name)
      }
    }
  })
}

// ── Matches ───────────────────────────────────────────────────────────────────
// One packed binary document, `matches/matches.json` + its generation buffers
// (layout: core/features/matchStorage.js). Written whole by the store (coalesced);
// a buffer passed as `{ reuse }` keeps an earlier generation's file, so excluding a
// pair rewrites only the flags. The store tracks the save (utils/persistence.js), as only it
// can do a failed one again: these buffers can be slices of a file that is gone by then.

export async function saveMatchDocument(projectId, meta, buffers) {
  return persistenceLock(`matches:${projectId}`, async () => {
    const dir = await getSubDir(projectId, 'matches')
    return writeBinaryDocument(dir, 'matches.json', meta, buffers, { writeJson, writeBin })
  })
}

// The document's INDEX — every column except the matches themselves — plus the
// matches column as a File (nothing read), from which a pair is one Blob slice
// (core/features/matchStorage.js has the offsets). { meta, buffers, files,
// matchesFile } or null when the project has no match document; throws when the
// document is there but unreadable (a buffer missing or the wrong size).
export async function loadMatchIndex(projectId, indexKeys) {
  return persistenceLock(`matches:${projectId}`, async () => {
    let dir, meta
    try {
      dir = await getSubDir(projectId, 'matches')
      meta = await readJson(dir, 'matches.json')
    } catch {
      return null
    }
    if (!meta?.binaryFiles) return null
    const files = meta.binaryFiles
    const index = Object.fromEntries(Object.entries(files).filter(([key]) => indexKeys.includes(key)))
    const buffers = await readBinaryDocument(dir, { binaryFiles: index }, readBin)
    const matchesFile = files.matches ? await matchFileIn(dir, files.matches) : null
    delete meta.binaryFiles
    return { meta, buffers, files, matchesFile }
  })
}

// The committed matches column of one generation, as a File (see loadMatchIndex).
export async function loadMatchesFile(projectId, file) {
  return matchFileIn(await getSubDir(projectId, 'matches'), file)
}

async function matchFileIn(dir, file) {
  if (!file?.name || /[/\\]/.test(file.name)) throw new Error('Invalid match document manifest')
  const f = await (await dir.getFileHandle(file.name)).getFile()
  if (f.size !== file.bytes) throw new Error('Incomplete saved buffer: matches')
  return f
}

// Under the lock the match saves take, so a save in flight is not cut in half.
export async function clearAllMatches(projectId) {
  return trackPersistence('clearAllMatches:' + String(projectId), () =>
    persistenceLock(`matches:${projectId}`, async () => {
      try {
        const dir = await getProjectDir(projectId)
        await dir.removeEntry('matches', { recursive: true })
      } catch (error) {
        ignoreMissing(error)
      }
    }),
  )
}
