// The files a run writes for the scorers: cameras with lens and georeference, accepted
// pairs, depth maps and the mesh in the project's CRS (their shapes: ../README.md ▸
// Exports for scoring). The page reads the products; here they are written.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The export a stage's product has: config key → the stages after which it is written. */
export const EXPORTS = {
  exportCameras: ['recon'],
  exportPairs: ['match'],
  exportDepthMaps: ['depth'],
  exportMesh: ['mesh', 'decimate', 'texture'],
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
    const maps = JSON.parse(await page.evaluate(() => window.bench.depthMapList()))
    if (!maps.length) return null
    const folder = `${prefix}.depthmaps`
    await mkdir(folder, { recursive: true })
    const index = []
    for (const { uuid, ...map } of maps) {
      const plane = await page.evaluate((u) => window.bench.depthMapPlane(u), uuid)
      if (plane == null) continue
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
  throw new Error(`no export ${key}`)
}
