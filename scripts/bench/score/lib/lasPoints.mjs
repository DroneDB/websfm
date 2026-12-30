// The points of LAS and LAZ files, a block of records at a time. A LAS file is read from disk
// block by block, so its size is no limit (Node reads at most 2 GiB into one buffer); a LAZ
// file is decoded whole, which the codec allows up to 512 MiB of records.

import { open, readFile, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initLaz, { decompress_points } from '../../../../src/wasm/lazcodec/lazcodec.js'
import { decompressLazRecords } from '../../../../src/core/io/laz.js'
import { readLasHeader } from '../../../../src/core/io/las.js'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const RECORDS_PER_BLOCK = 1 << 16

let lazReady = null
const ensureLaz = () =>
  (lazReady ??= readFile(join(repo, 'src/wasm/lazcodec/lazcodec_bg.wasm')).then((bytes) =>
    initLaz({ module_or_path: bytes }),
  ))

/** The .las and .laz files of a folder (or the file itself), in name order. */
export async function scanFiles(path) {
  if (['.las', '.laz'].includes(extname(path).toLowerCase())) return [path]
  const files = (await readdir(path))
    .filter((f) => ['.laz', '.las'].includes(extname(f).toLowerCase()))
    .sort()
    .map((f) => join(path, f))
  if (!files.length) throw new Error(`no .laz/.las in ${path}`)
  return files
}

/** The public header of a LAS or LAZ file, read from its first bytes. */
export async function scanHeader(path) {
  const file = await open(path)
  try {
    const head = Buffer.alloc(1 << 20)
    const { bytesRead } = await file.read(head, 0, head.length, 0)
    return readLasHeader(new Uint8Array(head.buffer, head.byteOffset, bytesRead))
  } finally {
    await file.close()
  }
}

/**
 * Visits the records of one file: `visit(records: DataView, n, header)`, the header with
 * `format`, `recordLength`, `scale`, `offset` and `count`. → the header.
 */
export async function forEachLasBlock(path, visit, { log = () => {} } = {}) {
  const header = await scanHeader(path)
  if (header.isLaz) {
    await ensureLaz()
    const bytes = new Uint8Array(await readFile(path))
    // The codec decodes at most 512 MiB of records per call and has no streaming decoder, so
    // an oversized strip contributes its first points only.
    const recLen = new DataView(bytes.buffer).getUint16(105, true)
    const { header: h, records } = decompressLazRecords(bytes, {
      decompress: decompress_points,
      maxPoints: Math.floor((512 * 1024 * 1024) / recLen),
    })
    if (h.truncatedFrom)
      log(`${path}: decoded ${h.count.toLocaleString()} of ${h.truncatedFrom.toLocaleString()} points (codec limit)`)
    visit(new DataView(records.buffer, records.byteOffset, records.byteLength), h.count, h)
    return h
  }
  const file = await open(path)
  try {
    const buf = Buffer.alloc(RECORDS_PER_BLOCK * header.recordLength)
    for (let first = 0; first < header.count; first += RECORDS_PER_BLOCK) {
      const n = Math.min(RECORDS_PER_BLOCK, header.count - first)
      const want = n * header.recordLength
      const { bytesRead } = await file.read(buf, 0, want, header.offsetToPoints + first * header.recordLength)
      if (bytesRead !== want) throw new Error(`${path} ends before its ${header.count} points`)
      visit(new DataView(buf.buffer, buf.byteOffset, want), n, header)
    }
  } finally {
    await file.close()
  }
  return header
}

/** Where a record's class, return number and number of returns are, by point format. */
export function recordFields(format) {
  const modern = format >= 6
  return {
    classification: modern ? (dv, p) => dv.getUint8(p + 16) : (dv, p) => dv.getUint8(p + 15) & 31,
    returns: modern ? (dv, p) => dv.getUint8(p + 14) >> 4 : (dv, p) => (dv.getUint8(p + 14) >> 3) & 7,
  }
}
