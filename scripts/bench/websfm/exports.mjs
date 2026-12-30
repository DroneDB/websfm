// The files a run writes for the scorers: cameras with lens and georeference, accepted
// pairs, depth maps and the mesh in the project's CRS (their shapes: ../README.md ▸
// Exports for scoring). The page reads the products; here they are written.

import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The export a stage's product has: config key → the stages after which it is written (the
 * later one replaces the file). `georef` places the cameras that a solve left unplaced.
 */
export const EXPORTS = {
  exportCameras: ['recon', 'georef'],
  exportPairs: ['match'],
  exportDepthMaps: ['depth'],
  exportMesh: ['mesh', 'decimate', 'texture'],
  exportTies: ['recon'],
  exportDenseSample: ['dense'],
}

/** A binary little-endian PLY of Float64 vertices and Uint32 triangles (both as bytes). */
export function meshPly(pos, idx, crs = null) {
  const vertices = pos.length / 24
  const triangles = idx.length / 12
  const header = Buffer.from(
    'ply\nformat binary_little_endian 1.0\n' +
      (crs ? `comment crs ${crs}\n` : '') +
      `element vertex ${vertices}\nproperty double x\nproperty double y\nproperty double z\n` +
      `element face ${triangles}\nproperty list uchar uint vertex_indices\nend_header\n`,
  )
  // Each face: the number of its corners, then their indices.
  const faces = Buffer.alloc(triangles * 13)
  for (let t = 0; t < triangles; t++) {
    faces[13 * t] = 3
    faces.set(idx.subarray(12 * t, 12 * t + 12), 13 * t + 1)
  }
  return Buffer.concat([header, pos, faces])
}

/** A depth map's file name from its photo's: one name for one photo, safe on any disk. */
export const depthFileName = (photo) => `${encodeURIComponent(photo)}.depth.f32`

/** The exports that a config asks for of the product of `stage`. */
export const exportsAfter = (cfg, stage) =>
  Object.keys(EXPORTS).filter((key) => cfg[key] && cfg[key] !== 'false' && EXPORTS[key].includes(stage))

/** The points of a cloud that `exportCloudsProject` writes, at most; "all" takes them all. */
export const PROJECT_CLOUD_POINTS = 2_000_000
// One part of them, small enough for one string.
const PART_POINTS = 1_000_000

/**
 * Write the sparse or the dense cloud in the project's CRS to `file`, little-endian Float64
 * x, y, z (and a sparse point's number of photos). `wanted`: the config's
 * `exportCloudsProject`. → { points (in the file), totalPoints (of the cloud), stride, width,
 * file }, or null without the cloud or a georeference.
 */
export async function writeProjectCloud(page, kind, file, wanted) {
  const maxPoints = wanted === 'all' ? null : PROJECT_CLOUD_POINTS
  const read = (start) =>
    page.evaluate((o) => window.bench.cloudPointsProject(o), { kind, maxPoints, start, count: PART_POINTS })
  let part = await read(0)
  if (!part) return null
  const { points, totalPoints, stride, width } = part
  const out = await open(file, 'w')
  try {
    for (let start = 0; ; part = await read(start)) {
      await out.writeFile(Buffer.from(part.b64, 'base64'))
      start += PART_POINTS
      if (!(start < points)) break
    }
  } finally {
    await out.close()
  }
  return { points, totalPoints, stride, width, file }
}

/**
 * Write the export `key` of the open project as `<prefix>.…`. → what was written, for the
 * run's summary, or null when the project has nothing of it.
 */
export async function writeExport(page, key, prefix) {
  if (key === 'exportCameras' || key === 'exportPairs') {
    const [call, suffix] = key === 'exportCameras' ? ['cameraData', 'cameras'] : ['pairData', 'pairs']
    const text = await page.evaluate((f) => window.bench[f](), call)
    if (!text) return null
    const file = `${prefix}.${suffix}.json`
    await writeFile(file, text)
    return { file }
  }
  if (key === 'exportDepthMaps') {
    const folder = `${prefix}.depthmaps`
    // An index says that the export is whole: that of an earlier run goes first.
    await rm(join(folder, 'index.json'), { force: true })
    const maps = JSON.parse(await page.evaluate(() => window.bench.depthMapList()))
    if (!maps.length) return null
    await mkdir(folder, { recursive: true })
    const index = []
    for (const { uuid, ...map } of maps) {
      const unread = (why, cause) => new Error(`exportDepthMaps: the depth map of ${map.name} ${why}`, { cause })
      const plane = await page
        .evaluate((u) => window.bench.depthMapPlane(u), uuid)
        .catch((e) => {
          throw unread(`cannot be read: ${e.message}`, e)
        })
      if (plane == null) throw unread('has no file')
      const file = depthFileName(map.name)
      await writeFile(join(folder, file), Buffer.from(plane, 'base64'))
      index.push({ ...map, file })
    }
    await writeFile(join(folder, 'index.json'), JSON.stringify({ maps: index }, null, 1) + '\n')
    return { file: folder, maps: index.length }
  }
  if (key === 'exportMesh') {
    const mesh = await page.evaluate(() => window.bench.meshData())
    if (!mesh) return null
    const file = `${prefix}.mesh.ply`
    await writeFile(file, meshPly(Buffer.from(mesh.pos, 'base64'), Buffer.from(mesh.idx, 'base64'), mesh.crs))
    return { file, crs: mesh.crs }
  }
  if (key === 'exportTies') {
    const ties = await page.evaluate(() => window.bench.tieData())
    if (!ties) return null
    const file = `${prefix}.ties.bin`
    await writeFile(file, Buffer.from(ties.b64, 'base64'))
    await writeFile(`${prefix}.ties.json`, JSON.stringify({ photos: ties.names, points: ties.points }) + '\n')
    return { file, points: ties.points }
  }
  if (key === 'exportDenseSample') {
    const sample = await page.evaluate(() => window.bench.denseSample())
    if (!sample) return null
    const { b64, ...said } = sample
    const file = `${prefix}.dense-sample.bin`
    await writeFile(file, Buffer.from(b64, 'base64'))
    await writeFile(`${prefix}.dense-sample.json`, JSON.stringify(said) + '\n')
    return { file, ...said }
  }
  throw new Error(`no export ${key}`)
}
