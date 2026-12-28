// What the maker of frozen inputs reads in a project file (.websfm), in Node, through the
// app's own zip code: whether it holds anything that a later stage would find ready.

import { createReadStream, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { readZipIndex, zipEntryBlob } from '../../../src/utils/zip.js'
import { CHAIN } from './inputs.mjs'

const RECONSTRUCTION = 'reconstruction/reconstruction.json'

/**
 * A file, or a range of it, as the zip reader takes a Blob (`size`, `slice`, `arrayBuffer`,
 * `stream`), read only when asked for: an archive is larger than a Blob in memory may be.
 */
export function fileSource(path, start = 0, end = statSync(path).size) {
  const size = end - start
  const clamp = (n) => start + Math.max(0, Math.min(n, size))
  return {
    size,
    slice: (a = 0, b = size) => fileSource(path, clamp(a), clamp(Math.max(a, b))),
    async arrayBuffer() {
      const bytes = new Uint8Array(size)
      const handle = await open(path)
      try {
        for (let done = 0; done < size;) {
          const { bytesRead } = await handle.read(bytes, done, size - done, start + done)
          if (!bytesRead) throw new Error(`${path} ends before byte ${end}`)
          done += bytesRead
        }
      } finally {
        await handle.close()
      }
      return bytes.buffer
    },
    stream: () => Readable.toWeb(size ? createReadStream(path, { start, end: end - 1 }) : Readable.from([])),
  }
}

const jsonOf = async (source, entry) =>
  JSON.parse(new TextDecoder().decode(await (await zipEntryBlob(source, entry)).arrayBuffer()))

// The first stage whose input may hold these files, and these clouds.
const FILES_FROM = [
  [/^(keypoints|keypoint_colors|descriptors)\//, 'match'],
  [/^matches\/matches\.json\..+\.bin$/, 'recon'],
  [/^depthmaps\/.+\.bin$/, 'dense'],
  [/^products\/dem/, 'ortho'],
  [/^products\/ortho/, 'mesh'],
]
const DEPTH_MAP = /^depthmaps\/(.+)\.(?:depth|cost|nrm|rgb)\.bin$/
const CLOUDS_FROM = { sparse: 'depth', dense: 'dem', mesh: 'texture' }

/**
 * What the archive holds that the input of `stage` must not: files and clouds of this stage
 * or a later one. `keptMaps`: how many photos' depth maps the input holds on purpose; no
 * fewer and no more.
 * @returns {Promise<string[]>}
 */
export async function laterContent(path, stage, { keptMaps = null } = {}) {
  const at = CHAIN.indexOf(stage)
  const early = (from) => at < CHAIN.indexOf(from)
  const source = fileSource(path)
  const found = []
  const maps = new Set()
  for (const entry of await readZipIndex(source)) {
    const map = keptMaps != null && DEPTH_MAP.exec(entry.name)
    if (map) {
      maps.add(map[1])
      continue
    }
    if (FILES_FROM.some(([re, from]) => re.test(entry.name) && early(from))) found.push(entry.name)
    // The octree of the dense cloud is made by the dense stage.
    if (entry.name.startsWith('lod/') && early('dem')) found.push(entry.name)
    if (entry.name !== RECONSTRUCTION) continue
    for (const cloud of (await jsonOf(source, entry)).clouds ?? []) {
      if (cloud.hasUv) found.push(`textured mesh "${cloud.name}"`)
      else if (early(CLOUDS_FROM[cloud.kind] ?? 'detect')) found.push(`${cloud.kind} cloud "${cloud.name}"`)
    }
  }
  if (keptMaps != null && maps.size !== keptMaps)
    found.push(`the depth maps of ${maps.size} photos, not of ${keptMaps}`)
  return found
}

/** Throws when an input `{ stage, archive, manifest }` holds what its stage must make. */
export async function refuseLaterContent({ stage, archive, manifest }) {
  const later = await laterContent(archive, stage, { keptMaps: manifest.expect?.keptMaps })
  if (later.length) throw new Error(`the input of ${stage} holds ${later.slice(0, 5).join(', ')}`)
}
