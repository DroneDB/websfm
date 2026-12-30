// A textured mesh seen from straight above, as a raster that the orthophoto's figures can
// score: the app's OBJ export (a ZIP of textured.obj, its .mtl and the atlas pages) drawn
// on a grid of the rasters' CRS, the highest surface of each place.

import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { memoryRaster } from './raster.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** OBJ text with `v`, `vt`, `usemtl` and `f v/vt` → positions, UVs and each corner's indices by material. */
export function parseTexturedObj(text) {
  const pos = [],
    uv = [],
    groups = new Map()
  let group = null
  for (let at = 0; at < text.length;) {
    let end = text.indexOf('\n', at)
    if (end < 0) end = text.length
    const line = text.slice(at, end).trim()
    at = end + 1
    const w = line.split(/\s+/)
    if (w[0] === 'v') pos.push(Number(w[1]), Number(w[2]), Number(w[3]))
    else if (w[0] === 'vt') uv.push(Number(w[1]), Number(w[2]))
    else if (w[0] === 'usemtl') {
      if (!groups.has(w[1])) groups.set(w[1], [])
      group = groups.get(w[1])
    } else if (w[0] === 'f') {
      if (!group) continue // a face with no material has no colour
      const corners = w.slice(1).map((c) => {
        const [v, t] = c.split('/')
        return [Number(v) - 1, Number(t) - 1]
      })
      for (let i = 2; i < corners.length; i++) group.push(...corners[0], ...corners[i - 1], ...corners[i])
    }
  }
  return { pos: Float64Array.from(pos), uv: Float64Array.from(uv), groups }
}

/** Material name → its texture file, from an .mtl. */
export function parseMtl(text) {
  const out = new Map()
  let name = null
  for (const line of text.split(/\r?\n/)) {
    const [key, ...rest] = line.trim().split(/\s+/)
    if (key === 'newmtl') name = rest.join(' ')
    else if (key === 'map_Kd' && name) out.set(name, rest.join(' '))
  }
  return out
}

async function decodeImage(bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'page-'))
  try {
    const file = join(dir, 'page')
    await writeFile(file, bytes)
    const out = execFileSync('python3', ['-I', join(here, 'decode_image.py'), file], { maxBuffer: 1 << 30 })
    return { width: out.readUInt32LE(0), height: out.readUInt32LE(4), data: out.subarray(8) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Draws triangles into `grid` {width, height, x0, y0, cell} with `samples` × `samples`
 * places a cell. `triangles`: [{pos, uv, corners, page}] in the CRS of the grid.
 * → memoryRaster of red, green, blue; a cell with fewer than half its places drawn is empty.
 */
export function drawFromAbove(grid, meshes, samples = 2) {
  const W = grid.width * samples,
    H = grid.height * samples
  const top = new Float32Array(W * H).fill(-Infinity),
    colour = new Uint8Array(3 * W * H)
  const size = grid.cell / samples
  for (const { pos, uv, corners, page } of meshes) {
    for (let f = 0; f < corners.length; f += 6) {
      const v = [0, 2, 4].map((k) => 3 * corners[f + k]),
        t = [1, 3, 5].map((k) => 2 * corners[f + k])
      // Places are at whole numbers plus a half.
      const x = v.map((i) => (pos[i] - grid.x0) / size - 0.5),
        y = v.map((i) => (grid.y0 - pos[i + 1]) / size - 0.5),
        z = v.map((i) => pos[i + 2])
      const area = (x[1] - x[0]) * (y[2] - y[0]) - (x[2] - x[0]) * (y[1] - y[0])
      if (!area) continue
      for (let r = Math.max(0, Math.ceil(Math.min(...y))); r <= Math.min(H - 1, Math.floor(Math.max(...y))); r++)
        for (let c = Math.max(0, Math.ceil(Math.min(...x))); c <= Math.min(W - 1, Math.floor(Math.max(...x))); c++) {
          const b = ((c - x[0]) * (y[2] - y[0]) - (x[2] - x[0]) * (r - y[0])) / area,
            d = ((x[1] - x[0]) * (r - y[0]) - (c - x[0]) * (y[1] - y[0])) / area,
            a = 1 - b - d
          if (a < -1e-9 || b < -1e-9 || d < -1e-9) continue
          const i = r * W + c
          const height = a * z[0] + b * z[1] + d * z[2]
          if (!(height > top[i])) continue
          top[i] = height
          // OBJ's v runs up from the bottom of the image.
          const u = (a * uv[t[0]] + b * uv[t[1]] + d * uv[t[2]]) * page.width - 0.5,
            s = (1 - (a * uv[t[0] + 1] + b * uv[t[1] + 1] + d * uv[t[2] + 1])) * page.height - 0.5
          const u0 = Math.max(0, Math.min(page.width - 2, Math.floor(u))),
            s0 = Math.max(0, Math.min(page.height - 2, Math.floor(s)))
          const fu = Math.max(0, Math.min(1, u - u0)),
            fs = Math.max(0, Math.min(1, s - s0))
          const o = 3 * (s0 * page.width + u0),
            row = 3 * page.width
          for (let k = 0; k < 3; k++) {
            const d0 = page.data
            colour[3 * i + k] =
              (d0[o + k] * (1 - fu) + d0[o + 3 + k] * fu) * (1 - fs) +
              (d0[o + row + k] * (1 - fu) + d0[o + row + 3 + k] * fu) * fs +
              0.5
          }
        }
    }
  }
  const channels = [0, 1, 2].map(() => new Float32Array(grid.width * grid.height)),
    alpha = new Uint8Array(grid.width * grid.height)
  for (let r = 0; r < grid.height; r++)
    for (let c = 0; c < grid.width; c++) {
      let n = 0
      const sum = [0, 0, 0]
      for (let j = 0; j < samples; j++)
        for (let k = 0; k < samples; k++) {
          const i = (r * samples + j) * W + c * samples + k
          if (top[i] === -Infinity) continue
          n++
          for (let b = 0; b < 3; b++) sum[b] += colour[3 * i + b]
        }
      if (2 * n < samples * samples) continue
      const i = r * grid.width + c
      alpha[i] = 255
      for (let b = 0; b < 3; b++) channels[b][i] = Math.round(sum[b] / n)
    }
  return memoryRaster({
    width: grid.width,
    height: grid.height,
    x0: grid.x0,
    y0: grid.y0,
    dx: grid.cell,
    channels,
    alpha,
  })
}

/**
 * The app's OBJ export at `zipPath` from above. `toCrs`: a vertex of the file into the CRS
 * of the grid (the run's georeference).
 */
export async function meshFromAbove(zipPath, grid, toCrs) {
  const files = unzipSync(new Uint8Array(await readFile(zipPath)))
  const named = (suffix) => {
    const name = Object.keys(files).find((n) => n.endsWith(suffix))
    if (!name) throw new Error(`${zipPath} holds no ${suffix} file`)
    return Buffer.from(files[name])
  }
  const { pos, uv, groups } = parseTexturedObj(named('.obj').toString('latin1'))
  const pages = parseMtl(named('.mtl').toString('utf8'))
  for (let i = 0; i < pos.length; i += 3) pos.set(toCrs([pos[i], pos[i + 1], pos[i + 2]]), i)
  const meshes = []
  for (const [material, corners] of groups) {
    const file = pages.get(material)
    if (!file || !files[file]) throw new Error(`${zipPath}: no texture for the material "${material}"`)
    meshes.push({ pos, uv, corners: Int32Array.from(corners), page: await decodeImage(files[file]) })
  }
  return drawFromAbove(grid, meshes)
}
