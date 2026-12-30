// What a run needs to give one stage its true input, and to hand the stages before to the
// scripts that make it (scripts/bench/stages.mjs). Everything goes through the app's own
// stores and writers: a true depth map is written by the codec that writes a computed one,
// and a true cloud or mesh comes in by the app's import.

import { toRaw } from 'vue'
import * as opfs from '/src/utils/opfs.js'
import { serializeDepthMap } from '/src/core/dense/depthMapCodec.js'
import { readDepthFiles } from '/src/core/dense/depthFileReader.js'
import { asFloatNormals } from '/src/core/dense/octNormals.js'

// The matching cost of a true pixel: that of a good match, under every cost gate.
const TRUE_COST = 0.05

const base64 = (array) => {
  const u8 = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  let s = ''
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000))
  return btoa(s)
}

/** `{ name: bytes }` of the files the runner put on the input `id`. */
async function filesOn(id) {
  const out = new Map()
  for (const f of document.getElementById(id)?.files ?? []) out.set(f.name, await f.arrayBuffer())
  return out
}

export function truthInputs({ recon, projects, images, pointsOf, engine }) {
  const nameOf = () => new Map(images.images.map((i) => [i.uuid, i.name]))
  return {
    // Every tie point of the main sparse model in its own frame with where its photos saw
    // it: Float64 records x, y, z, n, then n × (photo number, pixel x, pixel y), the pixels
    // those of the pinhole camera that the model solved with.
    tieData() {
      const points = recon.mainSparseCloud?.points
      if (!points?.length) return null
      const names = [],
        number = new Map(),
        uuidName = nameOf(),
        out = []
      for (let i = 0; i < points.length; i++) {
        const views = []
        points.forEachPixel(i, (uuid, px, py) => {
          if (!number.has(uuid)) number.set(uuid, names.push(uuidName.get(uuid) ?? uuid) - 1)
          views.push(number.get(uuid), px, py)
        })
        out.push(...points.xyz(i), views.length / 3)
        for (const v of views) out.push(v)
      }
      return { names, points: points.length, b64: base64(Float64Array.from(out)) }
    },

    // Every stride-th point of the main dense cloud with its normal, in the model's frame
    // (Float32 x, y, z, nx, ny, nz), and the merge cell that the cloud was fused at, in
    // the units of that frame: what a cloud made from the truth has to have too.
    async denseSample({ maxPoints = 500_000 } = {}) {
      const cloud = recon.mainDenseCloud
      const points = cloud && (await pointsOf(cloud))
      if (!points?.nrm) return null
      const nrm = asFloatNormals(toRaw(points.nrm))
      const stride = Math.max(1, Math.ceil(points.count / maxPoints))
      const out = new Float32Array(6 * Math.ceil(points.count / stride))
      for (let i = 0, k = 0; i < points.count; i += stride, k += 6) {
        for (let j = 0; j < 3; j++) {
          out[k + j] = points.pos[3 * i + j]
          out[k + 3 + j] = nrm[3 * i + j]
        }
      }
      return { count: points.count, stride, mergeCell: recon.denseSummary?.mergeCell ?? null, b64: base64(out) }
    },

    // The saved depth maps with their planes replaced by those of the files on the input:
    // `<photo>.depth` (Float32 depths, 0 where none) and `<photo>.normals` (Float32, 3 a
    // pixel, camera frame), one pair a map, at the map's own size. The cameras, sizes,
    // source photos and colours stay those of the run that made the maps.
    async writeDepthMaps() {
      const files = await filesOn('bench-truth-files')
      const id = projects.currentProjectId
      const index = await opfs.loadDepthIndex(id)
      if (!index?.maps?.length) throw new Error('writeDepthMaps: the project has no saved depth maps')
      const entries = await opfs.loadDepthFiles(id, index.maps)
      const uuidName = nameOf()
      const maps = []
      for (const [i, entry] of entries.entries()) {
        const name = uuidName.get(entry.uuid)
        const depthBytes = files.get(`${name}.depth`),
          normalBytes = files.get(`${name}.normals`)
        if (!depthBytes || !normalBytes) throw new Error(`writeDepthMaps: no planes for the map of ${name}`)
        const stored = await readDepthFiles(entry)
        const depth = new Float32Array(depthBytes)
        if (depth.length !== stored.width * stored.height)
          throw new Error(`writeDepthMaps: the planes of ${name} are not ${stored.width} × ${stored.height}`)
        const { sources, tieNear } = index.maps[i]
        const { meta, buffers } = serializeDepthMap({
          ...stored,
          sources,
          tieNear,
          depth,
          cost: new Float32Array(depth.length).fill(TRUE_COST),
          normals: new Float32Array(normalBytes),
        })
        await opfs.saveDepthPlane(id, entry.uuid, buffers)
        maps.push(meta)
      }
      await opfs.commitDepthIndex(id, { ...index, maps })
      recon.depthMapsMeta = maps
      return { maps: maps.length }
    },

    // The cloud or mesh that was just imported becomes the only one of its kind, as if a
    // run of the project had made it: the next stage takes it, and treats it as its own (a
    // DEM of an imported cloud keeps every height, and its mesh has no vertical).
    // `mergeCell`: the cell a fusion of the cloud would have merged at, which the mesh step
    // takes as the spacing of its points.
    async adoptImported({ kind, mergeCell = null }) {
      const type = kind === 'cloud' ? 'dense' : 'mesh'
      const found = recon.clouds.findLast((c) => c.kind === type && c.imported)
      if (!found) throw new Error(`adoptImported: no imported ${kind}`)
      const record = await engine(() => {
        for (const c of recon.clouds.filter((c) => c.kind === type && c.id !== found.id)) recon.removeCloud(c.id)
        const record = recon.clouds.find((c) => c.id === found.id)
        record.imported = false
        if (mergeCell) recon.denseSummary = { ...(recon.denseSummary ?? {}), mergeCell }
        return record
      })
      return { points: kind === 'cloud' ? record.count : record.nVerts, mergeCell: mergeCell ?? null }
    },

    // The DEM with the heights of the file on the input: Float32, one a cell of the DEM's
    // own grid, row by row, NaN where there is none.
    async setDemHeights() {
      const [bytes] = (await filesOn('bench-truth-files')).values()
      const dem = recon.dem
      if (!dem) throw new Error('setDemHeights: no DEM')
      if (dem.cog && (dem.fullWidth !== dem.width || dem.fullHeight !== dem.height))
        throw new Error('setDemHeights: this DEM is read from its GeoTIFF in parts, which are not replaced')
      const data = new Float32Array(bytes)
      if (data.length !== dem.width * dem.height)
        throw new Error(`setDemHeights: ${data.length} heights for ${dem.width} × ${dem.height} cells`)
      const mask = new Uint8Array(data.length)
      let zMin = Infinity,
        zMax = -Infinity
      for (let i = 0; i < data.length; i++) {
        if (Number.isNaN(data[i])) continue
        mask[i] = 1
        zMin = Math.min(zMin, data[i])
        zMax = Math.max(zMax, data[i])
      }
      // Without its GeoTIFF the orthophoto and the export read these heights.
      const { cog: _cog, support: _support, ...rest } = dem
      recon.dem = { ...rest, data, mask, zMin, zMax }
      return { cells: data.length }
    },
  }
}
