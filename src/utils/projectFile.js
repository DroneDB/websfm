// `.websfm` project file I/O — the impure half of core/io/projectArchive.js.
// Owns the archive format (through utils/zip.js), OPFS reads/writes, and the File System Access
// save target. Everything about *what* goes in the archive is in the core module.
//
// Neither direction holds the archive in memory, and that is load-bearing: a project
// is mostly source images, so a multi-GB export must never be assembled in memory.
// Export writes one OPFS file at a time to the sink (a quick CRC pass, then the
// bytes), ZIP64 past 4 GiB (utils/zip.js); a binary document (a metadata file and its
// generation files) goes in as one generation, under its save lock, so a save that
// lands while the archive is written cannot split it. Import reads the archive's central
// directory and copies each entry to OPFS as a slice of the file; only a deflated
// (JSON) entry is decompressed, and it is small. Archives from the earlier fflate
// writer read the same way.

import * as opfs from './opfs.js'
import { writeProjectSource } from './opfs/projects.js'
import { APP_BUILD } from './appBuild.js'
import {
  zipLocalHeader,
  zipCentralHeader,
  zipEndRecords,
  zipParts,
  zipStoredSize,
  crc32,
  crc32Blob,
  crc32Update,
  readZipIndex,
  zipEntryBlob,
} from './zip.js'
import {
  MANIFEST_NAME,
  INCOMING_DIR,
  ProjectFileError,
  buildManifest,
  archiveFileName,
  shouldSaveToDataset,
  shouldArchivePath,
  isProjectEntry,
  isProjectFile,
  archiveCompression,
  archiveSizeVerdict,
  isSafeArchiveEntry,
  validateManifest,
  formatBytes,
  summarizeSections,
  ARCHIVE_DERIVED_DIRS,
} from '../core/io/projectArchive.js'
import {
  DATASET_DOCUMENT_PATH,
  buildDatasetDocument,
  readDatasetDocument,
  referencePhotos,
  photoSummary,
  isSafeDatasetPath,
  isSafeId,
} from '../core/dronedb/projectSummary.js'
import { REVISION_SKIP_DIRS, revisionOf, withoutLocalFields } from '../core/dronedb/projectState.js'
import { createWorkflow, normalizeWorkflow } from '../core/workflow.js'
import { userError } from '../core/i18n/msg.js'
import { projectFormatOf, projectFormatProblem, PROJECT_FORMAT_VERSION } from '../core/projectFormat.js'
import { pluralize } from '../core/textFormat.js'
import { MOVED_DOCUMENTS } from '../core/projectLayout.js'
import { PROJECT_FILE_TUNING } from '../core/tuning.js'

// ── Save target ───────────────────────────────────────────────────────────────
// `showSaveFilePicker` streams straight to disk at constant memory and is the
// only way a multi-GB export is viable. Firefox/Safari have no picker, so they
// fall back to buffering the archive and handing it to an <a download> — which
// is why the size pre-flight matters more there.

async function openArchiveSink(suggestedName) {
  if (typeof window !== 'undefined' && window.showSaveFilePicker) {
    let handle
    try {
      handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: 'WebSfM project', accept: { 'application/zip': ['.websfm'] } }],
      })
    } catch (err) {
      if (err?.name === 'AbortError') return null // user cancelled — not an error
      handle = null // picker unavailable/blocked: buffer instead
    }
    if (handle) {
      // The one createWritable outside opfs.js, deliberately: this is a file the
      // user just picked, written once, streamed, and never touched by anything
      // else — none of the conditions opfs.js's per-path write queue exists for.
      const writable = await handle.createWritable()
      return {
        streaming: true,
        write: (chunk) => writable.write(chunk),
        close: () => writable.close(),
        abort: () => writable.abort?.().catch(() => {}),
      }
    }
  }
  // No save dialog (Firefox, Safari): the archive is gathered into a Blob 64 MB at a
  // time, which the browser may keep on disk, rather than as copies held in the page —
  // an 18 GB project held as ArrayBuffers ran the page out of memory ~11 GB in, and
  // the next file read failed with NotReadableError (quarry, 2026-10-17).
  let blob = new Blob([]),
    batch = [],
    batchBytes = 0
  const seal = () => {
    if (batch.length) {
      blob = new Blob([blob, ...batch])
      batch = []
      batchBytes = 0
    }
  }
  return {
    streaming: false,
    // Copy: a stream reader may hand out views of a buffer it reuses.
    write: (chunk) => {
      batch.push(chunk.slice())
      batchBytes += chunk.byteLength
      if (batchBytes >= 64 * 1024 * 1024) seal()
    },
    close: async () => {
      seal()
      blob = new Blob([blob], { type: 'application/zip' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = suggestedName
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    },
    abort: () => {
      blob = new Blob([])
      batch = []
      batchBytes = 0
    },
  }
}

// ── Export ────────────────────────────────────────────────────────────────────

// Collect the entry list first (File handles are lazy — `size` costs no read).
// Two passes buy an exact total for the size pre-flight and for progress, and a
// pruned walk when derived data is excluded.
// A binary document as it is now, to be read under its lock: the bytes of its metadata
// and the files that metadata names, as [{ relPath, source, file }] (`source` is where
// the file was found). Null when the document is gone.
async function readBinaryDocumentFiles(projectId, relPath, log) {
  const metaFile = await opfs.getProjectFile(projectId, relPath)
  if (!metaFile) {
    log(`  ${relPath} was removed while saving — left out`, 'debug')
    return null
  }
  const bytes = new Uint8Array(await metaFile.arrayBuffer())
  let listed = []
  try {
    listed = Object.values(JSON.parse(new TextDecoder().decode(bytes))?.binaryFiles ?? {})
  } catch {
    /* archived as it is */
  }
  const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/') + 1) : ''
  const files = [],
    seen = new Set()
  for (const f of listed) {
    if (!f?.name || /[/\\]/.test(f.name) || seen.has(f.name)) continue
    seen.add(f.name)
    // A reconstruction migrated to format 3 may still have its binary files at the
    // folder's top until its next save (utils/opfs/reconstruction.js); the archive
    // puts them beside the document, where they belong.
    let source = dir + f.name
    let file = await opfs.getProjectFile(projectId, source)
    if (!file && dir === 'reconstruction/') file = await opfs.getProjectFile(projectId, (source = f.name))
    if (!file || file.size !== f.bytes) {
      // Not a race (no save runs under this lock): the project itself lacks it.
      log(
        `  ${relPath} names ${dir + f.name}, which is ${file ? `${file.size} bytes, not ${f.bytes}` : 'missing'} ` +
          'in the project — saved as it is',
        'warn',
      )
      if (!file) continue
    }
    files.push({ relPath: dir + f.name, source, file })
  }
  return { bytes, files }
}

// Archived files up to this size are read into memory once (see the export loop).
const SNAPSHOT_IN_MEMORY_BYTES = PROJECT_FILE_TUNING.snapshotInMemoryMiB * 2 ** 20

async function collectEntries(projectId, includeDerived) {
  const skip = includeDerived ? null : (relPath, kind) => kind === 'directory' && ARCHIVE_DERIVED_DIRS.includes(relPath)
  const entries = []
  let totalBytes = 0
  for await (const { relPath, file, handle } of opfs.walkProjectFiles(projectId, { skip })) {
    if (!shouldArchivePath(relPath, { includeDerived })) continue
    entries.push({ relPath, file, handle, size: file.size })
    totalBytes += file.size
  }
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return { entries, totalBytes }
}

/**
 * Write one project's directory tree to a `.websfm` file.
 * Returns { cancelled } when the user dismissed the save dialog, else
 * { fileName, entryCount, sourceBytes, archiveBytes }.
 */
export async function exportProjectArchive({
  projectId,
  manifest,
  fileName,
  includeDerived = true,
  onProgress = null,
  onLog = null,
  // Injected in tests (and by a future folder-target export) so the zip writer can
  // be exercised without a save dialog. Default: the File System Access picker,
  // falling back to a buffered download.
  openSink = openArchiveSink,
}) {
  const log = (m, level = 'info') => onLog?.(m, level, 'Project')

  const { entries, totalBytes } = await collectEntries(projectId, includeDerived)
  if (!entries.length) throw new Error('project has no saved data to export')

  const verdict = archiveSizeVerdict(totalBytes)
  if (!verdict.ok) throw new Error(verdict.error)

  log(
    `Saving project: ${entries.length} files, ${formatBytes(totalBytes)}` +
      `${includeDerived ? '' : ' (cached/derived data excluded)'}`,
  )
  for (const { section, bytes } of summarizeSections(entries)) {
    log(`  ${section}: ${formatBytes(bytes)}`, 'debug')
  }

  const sink = await openSink(fileName)
  if (!sink) {
    log('Save cancelled')
    return { cancelled: true }
  }

  let archiveBytes = 0
  const enc = new TextEncoder()
  const central = []
  const write = async (bytes) => {
    await sink.write(bytes)
    archiveBytes += bytes.length
  }

  // One entry, in two halves. `prepareEntry` reads everything the entry needs before a
  // byte of it is written: sizes and CRC, and the bytes themselves of a deflated (JSON)
  // or small file, so the archive has no data descriptors and any reader, streaming or
  // not, can read it. A failure there leaves the archive untouched, so the caller can
  // retry from a fresh snapshot. `writeEntry` then writes it; a large file is streamed
  // a second time, and a failure part-way cannot be undone.
  async function prepareEntry(name, source) {
    const method = archiveCompression(name)
    if (method === 8) {
      const raw = source instanceof Uint8Array ? source : new Uint8Array(await source.arrayBuffer())
      const data = new Uint8Array(
        await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer(),
      )
      return { name, method, crc: crc32(raw), size: raw.length, data }
    }
    // A file that fits in memory is read once, so its checksum and its bytes are the
    // same version even if the project writes it again meanwhile.
    const data =
      source instanceof Uint8Array
        ? source
        : source.size <= SNAPSHOT_IN_MEMORY_BYTES
          ? new Uint8Array(await source.arrayBuffer())
          : source
    return {
      name,
      method,
      crc: data instanceof Uint8Array ? crc32(data) : await crc32Blob(data),
      size: data.size ?? data.length,
      data,
    }
  }

  async function writeEntry({ name, method, crc, size, data }) {
    const nameBytes = enc.encode(name)
    const compressedSize = data instanceof Blob ? data.size : data.length
    const offset = archiveBytes
    await write(zipLocalHeader(nameBytes, { crc, size, compressedSize, method }))
    if (data instanceof Blob) {
      // Stream the file rather than materialising it — a single scan can be 200 MB.
      try {
        const reader = data.stream().getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await write(value)
        }
      } catch (err) {
        if (!isStaleSnapshot(err)) throw err
        const changed = new Error(
          `${name} was rewritten while the project was being saved, after part of it was ` +
            'already written, so the project file cannot be finished. Save again once no step is running.',
        )
        changed.name = err.name
        changed.cause = err
        throw changed
      }
    } else await write(data)
    central.push(zipCentralHeader(nameBytes, { crc, size, compressedSize, offset, method }))
  }

  // A named error: "could not be read" alone says nothing about where.
  const namedError = (relPath, size, err) => {
    if (err?.cause && err.message.startsWith(relPath)) return err
    const e = new Error(`${relPath} (${(size / 1024 ** 2).toFixed(1)} MB): ${err?.message ?? err}`)
    e.name = err?.name ?? 'Error'
    e.cause = err
    return e
  }

  // A File is a snapshot: one taken at the walk is unreadable once the project writes
  // that file again (a depth map's filter pass, a cloud's octree) — and a large save
  // takes minutes. Take each file's snapshot when it is archived; one that went stale
  // before any of it was written is taken again. A file gone by then was superseded;
  // it is left out and said so. → false when left out.
  async function archiveFile(relPath, handle, file) {
    for (let attempt = 0; ; attempt++) {
      let current = file
      if (handle) {
        try {
          current = await handle.getFile()
        } catch (err) {
          if (err?.name !== 'NotFoundError') throw namedError(relPath, file.size, err)
          log(`  ${relPath} was removed while saving (superseded) — left out`, 'debug')
          return false
        }
      }
      let entry
      try {
        entry = await prepareEntry(relPath, current)
      } catch (err) {
        if (handle && attempt < 2 && isStaleSnapshot(err)) {
          log(`  ${relPath} changed while saving — reading it again`, 'debug')
          continue
        }
        throw namedError(relPath, current.size, err)
      }
      try {
        await writeEntry(entry)
      } catch (err) {
        throw namedError(relPath, current.size, err)
      }
      return true
    }
  }

  // A binary document (reconstruction.json, matches/matches.json, products/*.json)
  // goes in as one generation: under the lock its saves hold, its metadata as it is now
  // and exactly the files that metadata names (opfs.js, "Binary documents as one
  // unit"). The walk's own copies of its generation files are not used: by now they
  // may belong to an earlier save, or be collected. → the number of entries written.
  async function archiveBinaryDocument(relPath) {
    return opfs.withBinaryDocumentLock(projectId, relPath, async () => {
      const doc = await readBinaryDocumentFiles(projectId, relPath, log)
      if (!doc) return 0
      await writeEntry(await prepareEntry(relPath, doc.bytes))
      for (const { relPath: p, file } of doc.files) {
        try {
          await writeEntry(await prepareEntry(p, file))
        } catch (err) {
          throw namedError(p, file.size, err)
        }
      }
      return 1 + doc.files.length
    })
  }

  try {
    // Manifest first, so an import can recognise and reject the file after
    // reading only its first few kilobytes.
    await writeEntry(await prepareEntry(MANIFEST_NAME, enc.encode(JSON.stringify(manifest, null, 2))))

    const items = entries.filter((e) => !opfs.binaryDocumentOf(e.relPath))
    let done = 0,
      skipped = 0
    for (const { relPath, file, handle } of items) {
      if (opfs.binaryDocumentLockKey(projectId, relPath)) {
        if (!(await archiveBinaryDocument(relPath))) skipped++
      } else if (!(await archiveFile(relPath, handle, file))) skipped++
      done++
      onProgress?.({ done, total: items.length, label: relPath })
    }
    if (skipped) log(`Saving project: left out ${pluralize(skipped, 'file')} that changed while saving`, 'info')
    const cdOffset = archiveBytes
    let cdSize = 0
    for (const h of central) {
      await write(h)
      cdSize += h.length
    }
    await write(zipEndRecords(central.length, cdOffset, cdSize))
    await sink.close()
  } catch (err) {
    await sink.abort()
    throw err
  }

  log(
    `Project saved to ${fileName}: ${formatBytes(archiveBytes)} ` +
      `(${central.length} entries, from ${formatBytes(totalBytes)})`,
  )
  return { fileName, entryCount: central.length, sourceBytes: totalBytes, archiveBytes }
}

// A File snapshot that went stale: the file was rewritten (NotReadableError) or removed.
const isStaleSnapshot = (err) => err?.name === 'NotReadableError' || err?.name === 'NotFoundError'

// ── Import ────────────────────────────────────────────────────────────────────

const DEFAULT_IMPORT_LIMITS = Object.freeze({
  // The export has no entry limit (ZIP64 past 65,535): a project keeps about ten files
  // per image (quarry: 3,495 for 347), so this admits ~400k images. It is a bound on the
  // central directory read, not the bomb guard — the size and ratio limits below are.
  maxEntries: 4_000_000,
  maxDeflatedEntryBytes: 1024 * 1024 * 1024, // a deflated entry is decompressed whole
  maxTotalBytes: Infinity, // storage is checked by the writes themselves (see importProjectArchive)
  maxCompressionRatio: 1000,
  maxManifestBytes: 1024 * 1024,
})

// The archive's entries (central directory), checked against the limits before
// anything is written. Throws with a user-facing reason.
async function archiveIndex(file, limits) {
  const cfg = { ...DEFAULT_IMPORT_LIMITS, ...limits }
  let entries
  try {
    entries = await readZipIndex(file)
  } catch (err) {
    throw new Error(`not a readable project file (${err.message})`, { cause: err })
  }
  if (entries.length > cfg.maxEntries) throw new Error(`project file has too many entries (limit ${cfg.maxEntries})`)
  let total = 0
  for (const e of entries) {
    const limit =
      e.name === MANIFEST_NAME ? cfg.maxManifestBytes : e.method === 8 ? cfg.maxDeflatedEntryBytes : Infinity
    if (e.size > limit)
      throw new Error(`archive entry "${e.name}" expands to ${formatBytes(e.size)} (limit ${formatBytes(limit)})`)
    if (e.method === 8 && e.compressedSize > 0 && e.size / e.compressedSize > cfg.maxCompressionRatio) {
      throw new Error(`archive entry "${e.name}" has an unsafe compression ratio`)
    }
    total += e.size
  }
  if (total > cfg.maxTotalBytes)
    throw new Error(
      `project file expands to ${formatBytes(total)}, beyond the ${formatBytes(cfg.maxTotalBytes)} available`,
    )
  return { entries, total }
}

// One small JSON entry, parsed; null when it is absent, too large or not JSON. It is
// read on a file nothing has checked yet, so it is never decompressed past the limits.
async function readJsonEntry(file, entries, name, maxBytes) {
  const e = entries.find((x) => x.name === name)
  if (!e) return null
  const { maxCompressionRatio } = DEFAULT_IMPORT_LIMITS
  if (!(e.size <= maxBytes)) return null
  if (e.method === 8 && e.compressedSize > 0 && e.size / e.compressedSize > maxCompressionRatio) return null
  const bytes = await (await zipEntryBlob(file, e)).arrayBuffer()
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

const readManifest = (file, entries) =>
  readJsonEntry(file, entries, MANIFEST_NAME, DEFAULT_IMPORT_LIMITS.maxManifestBytes)

// Read the documents that decide whether a project file can be opened, by ranges only:
// the central directory, the manifest, data/dronedb.json and project.json.
const MAX_DATASET_DOCUMENT_BYTES = 64 * 1024 * 1024
const MAX_PROJECT_DOCUMENT_BYTES = 256 * 1024 * 1024

/**
 * Check a project file before any download: `file` is a Blob or anything with `size`
 * and `slice(start, end)` returning `arrayBuffer()` and `stream()`.
 * → { manifest, dataset (null for a file without data/dronedb.json), projectId (null
 * when the file names none that is safe as a folder), bytes, expandedBytes }. Throws ProjectFileError: 'not-project', 'newer-format',
 * 'newer-build' or 'invalid'.
 */
export async function readProjectFileInfo(file, { app = APP_BUILD } = {}) {
  // A failure of the source itself (network, session) is not a bad file: it is passed on.
  let readError = null
  const watched = (part) => ({
    size: part.size,
    slice: (start, end) => watched(part.slice(start, end)),
    stream: () => part.stream(),
    arrayBuffer: () =>
      part.arrayBuffer().catch((err) => {
        readError = err
        throw err
      }),
  })
  try {
    return await checkProjectFile(watched(file), app)
  } catch (err) {
    throw readError ?? err
  }
}

async function checkProjectFile(file, app) {
  let index
  try {
    index = await archiveIndex(file, {})
  } catch (err) {
    throw new ProjectFileError('not-project', err.message, { cause: err })
  }
  const { entries, total } = index
  const manifest = await readManifest(file, entries)
  const verdict = validateManifest(manifest)
  if (!verdict.ok) throw new ProjectFileError(verdict.code, verdict.error)

  let dataset = null
  if (entries.some((e) => e.name === DATASET_DOCUMENT_PATH)) {
    const raw = await readJsonEntry(file, entries, DATASET_DOCUMENT_PATH, MAX_DATASET_DOCUMENT_BYTES)
    const read = readDatasetDocument(raw)
    if (!read.ok) throw new ProjectFileError(read.code, read.error)
    dataset = read.document
  }
  const project = await readJsonEntry(file, entries, 'project.json', MAX_PROJECT_DOCUMENT_BYTES)
  if (!project) throw new ProjectFileError('not-project', 'project file is missing project.json')
  const problem = projectFormatProblem(project, app)
  if (problem) {
    const newer = projectFormatOf(project) >= PROJECT_FORMAT_VERSION
    // A ProjectFileError whose text is translated where it is shown.
    throw Object.assign(userError(problem), { name: 'ProjectFileError', code: newer ? 'newer-format' : 'other-format' })
  }
  const projectId = dataset?.projectId ?? (isSafeId(project.id) ? project.id : null)
  return { manifest, dataset, projectId, bytes: file.size, expandedBytes: total }
}

/**
 * Read just the manifest of a file, WITHOUT writing anything: the archive's central
 * directory, then that one entry. A foreign zip (a COLMAP model, say) or a non-zip
 * simply yields null and routes elsewhere.
 */
export async function peekArchiveManifest(file) {
  try {
    const entries = await readZipIndex(file)
    return await readManifest(file, entries)
  } catch {
    return null
  }
}

/**
 * Unpack a `.websfm` file into `projectId`'s (fresh) OPFS directory.
 * Returns { manifest, entryCount, bytes }. Throws with a user-facing message on
 * a bad manifest — the caller is responsible for deleting the half-written dir.
 * `writeEntry(relPath, data)` writes somewhere else than the project's folder;
 * `skipEntry(relPath)` leaves an entry out; `signal` cancels. `file` may be read in
 * ranges (see readProjectFileInfo): what arrives is then checked against its CRC.
 */
export async function importProjectArchive({
  file,
  projectId,
  onProgress = null,
  onLog = null,
  limits = {},
  signal = null,
  writeEntry = (relPath, data) =>
    data instanceof Blob
      ? opfs.writeProjectFile(projectId, relPath, data)
      : writeProjectSource(projectId, relPath, data, { signal }),
  skipEntry = null,
}) {
  const log = (m, level = 'info') => onLog?.(m, level, 'Project')

  // The browser's storage estimate is not a ceiling: Chrome reports quota = usage +
  // 10 GiB and raises it as the site writes (measured 2026-10-17: 12.9 GB written →
  // 23.6 GB quota), so refusing an archive larger than quota − usage refused a 14 GB
  // project the same browser had just stored. Say so when the project looks larger;
  // a write that really runs out of space fails with the storage-full message
  // (opfs.js) and the caller removes the half-written project.
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_IMPORT_LIMITS.maxTotalBytes
  const { entries } = await archiveIndex(file, { ...limits, maxTotalBytes })
  try {
    const estimate = await opfs.getQuota?.()
    const expanded = entries.reduce((n, e) => n + (e.size ?? 0), 0)
    const available = Number.isFinite(estimate?.quota) ? Math.max(0, estimate.quota - (estimate.usage || 0)) : Infinity
    if (expanded > available) {
      log(
        `Opening project: it expands to ${formatBytes(expanded)}, more than the ${formatBytes(available)} the browser ` +
          'reports free; continuing (the browser usually grants more as the project is written). If storage runs out, ' +
          'the open stops and nothing is left behind.',
        'warn',
      )
    }
  } catch {
    /* no estimate: nothing to say */
  }

  const manifest = await readManifest(file, entries)
  if (!manifest) throw new Error('not a WebSfM project file (no manifest.json)')
  const v = validateManifest(manifest)
  if (!v.ok) throw new Error(v.error)

  let entryCount = 0,
    bytes = 0,
    skipped = 0
  for (const e of entries) {
    signal?.throwIfAborted()
    if (e.name === MANIFEST_NAME || e.name.endsWith('/')) continue
    if (!isSafeArchiveEntry(e.name) || e.name.split('/')[0] === INCOMING_DIR) {
      skipped++
      continue
    }
    if (skipEntry?.(e.name)) continue
    // A stored entry goes to OPFS as a slice of the file: never read into memory.
    const data = await zipEntryBlob(file, e)
    await writeEntry(e.name, file instanceof Blob ? data : checkedSource(data, e))
    entryCount++
    bytes += e.size
    onProgress?.({ done: entryCount, total: entries.length - 1, label: e.name })
  }

  if (skipped) log(`Skipped ${skipped} archive ${skipped === 1 ? 'entry' : 'entries'} with unsafe paths`, 'warn')
  log(`Loaded ${entryCount} files (${formatBytes(bytes)}) from project file`)
  return { manifest, entryCount, bytes }
}

// A range of a file on a server, checked while it is written: a download cut short, or
// a file replaced between two ranges, must not pass as the project's.
function checkedSource(data, entry) {
  if (data instanceof Blob) return data // an inflated entry, already checked
  let n = 0,
    crc = ~0
  const check = new TransformStream({
    transform(chunk, ctl) {
      n += chunk.length
      crc = crc32Update(crc, chunk)
      ctl.enqueue(chunk)
    },
    flush() {
      if (n !== entry.size || ~crc >>> 0 !== entry.crc)
        throw new ProjectFileError('invalid', `project file entry "${entry.name}" arrived damaged`)
    },
  })
  return { size: entry.size, stream: () => data.stream().pipeThrough(check) }
}

// ── Saving into a dataset ─────────────────────────────────────────────────────
// Planned before a byte is written: the upload must state the size of the file up
// front. The list of entries and their sizes is frozen, the JSON documents are held as
// read, and every other file is taken by reference (never read into memory), so a
// file that changes afterwards stops the save.

const changedError = (relPath, cause) =>
  new ProjectFileError(
    'changed',
    `${relPath} changed while the project was being saved. Save again once no step is running.`,
    { cause },
  )

// The project's own files, without the generation files of its binary documents (the
// documents name them) and without the folders `skipDirs`. A file of a photo passes by
// its folder here, and by the photos the project lists in ofListedPhotos.
function walkOwnFiles(projectId, skipDirs) {
  return opfs.walkProjectFiles(projectId, {
    skip: (relPath, kind) =>
      kind === 'directory'
        ? !isProjectEntry(relPath) || skipDirs.includes(relPath)
        : !isProjectFile(relPath) || !shouldArchivePath(relPath) || !!opfs.binaryDocumentOf(relPath),
  })
}

const parsedOrNull = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function ofListedPhotos(files, project) {
  const ids = new Set((project?.images ?? []).map((r) => r.uuid))
  return files.filter((f) => isProjectFile(f.relPath, ids))
}

// Opening a project that has no workflow gives it an empty one, which is saved. A document
// that holds no more says the same as no document.
const workflowContent = ({ id: _id, createdAt: _created, updatedAt: _updated, ...content }) => JSON.stringify(content)
function holdsNoWorkflow(document) {
  const { workflows, runs } = document ?? {}
  if (!Array.isArray(workflows) || workflows.length > 1 || runs?.length) return false
  const untouched = workflowContent(normalizeWorkflow(createWorkflow()))
  return workflows.every((workflow) => workflowContent(workflow) === untouched)
}

const WORKFLOWS_PATH = MOVED_DOCUMENTS['workflows.json']

// The revision marker of files with their `text`, as a save plans them or as they are in
// storage.
const markerOf = (files) =>
  revisionOf(files.filter((f) => f.relPath !== WORKFLOWS_PATH || !holdsNoWorkflow(parsedOrNull(f.text))))

// The files of a project for a dataset save: [{ relPath, size, bytes }] for a JSON
// document, [{ relPath, size, lastModified, current() }] for any other.
async function collectDatasetFiles(projectId, log) {
  const entries = []
  const add = async (relPath, file, current) => {
    const bytes = /\.json$/i.test(relPath) ? new Uint8Array(await file.arrayBuffer()) : null
    entries.push({ relPath, size: bytes?.length ?? file.size, lastModified: file.lastModified, bytes, current })
  }
  const documents = []
  for await (const { relPath, file, handle } of walkOwnFiles(projectId, ['images-derived', 'runs'])) {
    if (opfs.binaryDocumentLockKey(projectId, relPath)) {
      documents.push(relPath)
      continue
    }
    try {
      await add(relPath, file, () => handle.getFile())
    } catch (err) {
      if (isStaleSnapshot(err)) throw changedError(relPath, err)
      throw err
    }
  }
  for (const relPath of documents) {
    await opfs.withBinaryDocumentLock(projectId, relPath, async () => {
      const doc = await readBinaryDocumentFiles(projectId, relPath, log)
      if (!doc) return
      entries.push({ relPath, size: doc.bytes.length, bytes: doc.bytes })
      for (const part of doc.files)
        await add(part.relPath, part.file, () => opfs.getProjectFile(projectId, part.source))
    })
  }
  return entries.sort((a, b) => a.relPath.localeCompare(b.relPath))
}

const jsonEntry = (relPath, document) => {
  const bytes = new TextEncoder().encode(JSON.stringify(document))
  return { relPath, size: bytes.length, bytes }
}

// The file behind a planned entry, unchanged since the plan.
async function unchangedFile(entry) {
  let file
  try {
    file = await entry.current()
  } catch (err) {
    if (isStaleSnapshot(err)) throw changedError(entry.relPath, err)
    throw err
  }
  if (!file || file.size !== entry.size || file.lastModified !== entry.lastModified) throw changedError(entry.relPath)
  return file
}

const isDepthMap = (entry) => entry.relPath.startsWith('depthmaps/')

/**
 * Plan the project file of a dataset save. `project` is the project's index entry,
 * `location` { org, ds, path } where the file goes, `detail` the depth-map quality for
 * the summary, `datasetHashes` (path → entry hash) what the dataset holds now.
 *
 * → { fileName, revision, references, summary,
 *     sizes: { withDepthmaps, withoutDepthmaps },   exact bytes of the file
 *     open({ includeDepthmaps, onProgress, signal }) → { blob, size, check() } }
 *
 * `open` reads each file once for its checksum and gives the file as a Blob of parts
 * (nothing is gathered in memory), so an upload can slice and resume it. `check()`
 * throws ProjectFileError 'changed' when a file is no longer what was planned: call it
 * when reading the Blob fails, and before the commit.
 */
export async function planProjectArchive({
  projectId,
  project,
  appVersion = null,
  location,
  detail = null,
  datasetHashes = null,
  onLog = null,
}) {
  const log = (m, level = 'info') => onLog?.(m, level, 'Project')
  const { org, ds, path } = location ?? {}
  if (!org || !ds || !isSafeDatasetPath(path))
    throw new ProjectFileError('invalid', 'the project file needs an organization, a dataset and a path in it')
  const id = project.projectId ?? projectId
  const collected = await collectDatasetFiles(projectId, log)

  const document = collected.find((f) => f.relPath === 'project.json')
  if (!document) throw new ProjectFileError('invalid', 'project has no saved data to export')
  const data = JSON.parse(new TextDecoder().decode(document.bytes))
  const records = data.images ?? []
  const files = ofListedPhotos(collected, data)

  const originals = new Set(files.filter((f) => f.relPath.startsWith('images/')).map((f) => f.relPath))
  const references = referencePhotos(records, { datasetHashes, hasOriginal: (uuid) => originals.has(`images/${uuid}`) })
  const referenced = new Set(references.map((r) => `images/${r.uuid}`))
  const lost = records.filter((r) => !originals.has(`images/${r.uuid}`) && !referenced.has(`images/${r.uuid}`))
  if (lost.length)
    log(`${pluralize(lost.length, 'photo')} without an original: the project file cannot hold them`, 'warn')

  const summary = photoSummary(records, detail)
  const { revision } = await markerOf(
    files
      // As projectRevision: a binary document names its generation files.
      .filter((f) => !opfs.binaryDocumentOf(f.relPath))
      .map((f) => ({ ...f, text: f.bytes ? new TextDecoder().decode(f.bytes) : null })),
  )

  const clean = jsonEntry('project.json', { ...withoutLocalFields(data), id })
  const kept = files
    .filter((f) => shouldSaveToDataset(f.relPath, { includeDepthmaps: true, referenced }))
    .map((f) => (f.relPath === 'project.json' ? { ...f, size: clean.size, bytes: clean.bytes } : f))
  const head = [
    jsonEntry(MANIFEST_NAME, buildManifest({ project, appVersion, includeDerived: false })),
    jsonEntry(DATASET_DOCUMENT_PATH, buildDatasetDocument({ projectId: id, org, ds, path, summary, references })),
  ]
  const variant = (includeDepthmaps) => [...head, ...kept.filter((f) => includeDepthmaps || !isDepthMap(f))]
  const sizeOf = (list) => zipStoredSize(list.map((e) => ({ name: e.relPath, size: e.size })))
  const sizes = { withDepthmaps: sizeOf(variant(true)), withoutDepthmaps: sizeOf(variant(false)) }

  async function open({ includeDepthmaps = false, onProgress = null, signal = null } = {}) {
    const list = variant(includeDepthmaps)
    const size = includeDepthmaps ? sizes.withDepthmaps : sizes.withoutDepthmaps
    const zipEntries = []
    for (const entry of list) {
      signal?.throwIfAborted()
      let item
      if (entry.bytes) item = { data: entry.bytes, crc: crc32(entry.bytes) }
      else {
        const file = await unchangedFile(entry)
        try {
          item = { data: file, crc: await crc32Blob(file) }
        } catch (err) {
          if (isStaleSnapshot(err)) throw changedError(entry.relPath, err)
          throw err
        }
      }
      zipEntries.push({ name: entry.relPath, ...item })
      onProgress?.({ done: zipEntries.length, total: list.length, label: entry.relPath })
    }
    const blob = new Blob(await zipParts(zipEntries), { type: 'application/zip' })
    if (blob.size !== size) throw changedError('a file of the project')
    const check = async () => {
      for (const entry of list) if (!entry.bytes) await unchangedFile(entry)
    }
    await check()
    return { blob, size, check }
  }

  return { fileName: archiveFileName(project.name), revision, references, summary, sizes, open }
}

/**
 * The revision marker of project `projectId` as it is in storage, and when its content was
 * last written (core/dronedb/projectState.js revisionOf).
 */
export async function projectRevision(projectId) {
  const files = []
  let project = null
  for await (const { relPath, file } of walkOwnFiles(projectId, REVISION_SKIP_DIRS)) {
    const text = /\.json$/i.test(relPath) ? await file.text() : null
    files.push({ relPath, size: file.size, lastModified: file.lastModified, text })
    if (relPath === 'project.json') project = parsedOrNull(text)
  }
  return markerOf(ofListedPhotos(files, project))
}
