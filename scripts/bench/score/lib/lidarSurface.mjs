// A laser scan made ready to score against: its points without the noise, indexed, the ground
// under them, and one class for each half-metre cell, all from the scan alone (how uneven it
// is, how high above the ground, how many echoes a pulse gave). What is left out of it, the
// noise class and the points that stand alone, is kept apart: a product's point beside one of
// them is no false point, and the thin things of the scan are found with them. Made once and
// stored.

import { mkdir, readFile, rename, rm, stat, writeFile, open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { layCloth, labelAgainstCloth } from '../../../../src/core/products/groundFilter.js'
import { noiseClasses } from '../lidar.mjs'
import { SHARED } from '../../lib/paths.mjs'
import { forEachLasBlock, recordFields, scanFiles, scanHeader } from './lasPoints.mjs'
import { THIN, thinThings } from './lidarThin.mjs'
import { buildGrid, cellAt, cellTops, forNear, planeOf } from './pointGrid.mjs'

/** `raised`: flat things high above the ground, roofs above all; `other`: walls, edges, the rest. */
export const CLASSES = ['other', 'flat', 'raised', 'vegetation']
export const CLASS = Object.fromEntries(CLASSES.map((name, i) => [name, i]))

// Changed whenever a stored surface would come out differently.
const VERSION = 2

export const CLASSIFY = {
  cell: 0.5,
  // A point with fewer others within this distance stands alone: a bird, a stray echo.
  lone: { radius: 1, others: 4 },
  // A cell is judged by the points of the 3 × 3 cells about it, at most this many.
  most: 96,
  // Smooth: the RMS about their plane (the scan's own noise is about 2 cm), the share of them
  // on it, and the share of them that are one of several echoes of a pulse.
  smooth: { rms: 0.04, onPlane: 0.85, echoes: 0.1 },
  flat: { aboveGround: 0.5, slopeDeg: 15 },
  raised: { aboveGround: 2, slopeDeg: 60 },
  // Leaves: several echoes and no plane, or far above the ground and very uneven.
  leaves: { aboveGround: 0.5, echoes: 0.15, rms: 0.08 },
  crown: { aboveGround: 2, rms: 0.4, onPlane: 0.75 },
  ground: { clothResolution: 1, rigidness: 2 },
}

const RAD = Math.PI / 180

/**
 * The points of a scan as packed xyz about `origin` [x, y, 0] (the floor of its lowest
 * corner), and for each whether its pulse gave several echoes; `noisy`: the points of the
 * noise classes, which are not among them.
 */
export async function readScan(cfg, log = () => {}) {
  const files = await scanFiles(cfg.dir)
  const headers = await Promise.all(files.map(scanHeader))
  const total = headers.reduce((s, h) => s + h.count, 0)
  const origin = [0, 1].map((k) => Math.floor(Math.min(...headers.map((h) => h.bounds.min[k]))))
  const noise = noiseClasses(cfg)
  const pos = new Float32Array(3 * total),
    multi = new Uint8Array(total)
  // The noise fills the same array from its end.
  let n = 0,
    end = total
  for (const file of files) {
    await forEachLasBlock(
      file,
      (dv, count, h) => {
        const { classification, returns } = recordFields(h.format)
        for (let i = 0, p = 0; i < count; i++, p += h.recordLength) {
          const at = noise.has(classification(dv, p)) ? --end : n++
          pos[3 * at] = dv.getInt32(p, true) * h.scale[0] + (h.offset[0] - origin[0])
          pos[3 * at + 1] = dv.getInt32(p + 4, true) * h.scale[1] + (h.offset[1] - origin[1])
          pos[3 * at + 2] = dv.getInt32(p + 8, true) * h.scale[2] + h.offset[2]
          multi[at] = returns(dv, p) > 1 ? 1 : 0
        }
      },
      { log },
    )
    log(`${basename(file)} read`)
  }
  return {
    origin: [...origin, 0],
    pos: pos.subarray(0, 3 * n),
    multi: multi.subarray(0, n),
    noisy: pos.slice(3 * end),
    total,
    files,
  }
}

// The points that have company (CLASSIFY.lone), and apart those that have none.
function withoutLone(pos, multi, log) {
  const grid = buildGrid(pos, CLASSIFY.cell, [multi])
  const { radius, others } = CLASSIFY.lone
  const p = grid.pos
  const keep = new Uint8Array(grid.count)
  let n = 0
  for (let i = 0; i < grid.count; i++) {
    const x = p[3 * i],
      y = p[3 * i + 1],
      z = p[3 * i + 2]
    let found = 0
    // Its own cell first: there the company of most points is.
    const k = cellAt(grid, x, y)
    for (let j = grid.start[k]; j < grid.start[k + 1] && found <= others; j++)
      if ((p[3 * j] - x) ** 2 + (p[3 * j + 1] - y) ** 2 + (p[3 * j + 2] - z) ** 2 <= radius * radius) found++
    if (found <= others) {
      found = 0
      forNear(grid, x, y, radius, (j) => {
        if ((p[3 * j + 2] - z) ** 2 + (p[3 * j] - x) ** 2 + (p[3 * j + 1] - y) ** 2 <= radius * radius) found++
        // The point itself is among them.
        return found > others
      })
    }
    if (found > others) {
      keep[i] = 1
      n++
    }
  }
  log(`${grid.count - n} points stand alone`)
  const outPos = new Float32Array(3 * n),
    outMulti = new Uint8Array(n),
    lone = new Float32Array(3 * (grid.count - n))
  for (let i = 0, k = 0, l = 0; i < grid.count; i++) {
    const point = p.subarray(3 * i, 3 * i + 3)
    if (!keep[i]) lone.set(point, 3 * l++)
    else {
      outPos.set(point, 3 * k)
      outMulti[k++] = grid.extra[0][i]
    }
  }
  return { pos: outPos, multi: outMulti, lone }
}

// The height of the ground at the centre of each occupied cell: the app's cloth filter laid
// under the lowest point of each metre.
function groundUnder(grid, log) {
  const { nx, ny, cell, x0, y0, pos, start } = grid
  const per = Math.round(CLASSIFY.ground.clothResolution / cell)
  const lowest = []
  for (let r = 0; r < ny; r += per)
    for (let c = 0; c < nx; c += per) {
      let low = -1
      for (let rr = r; rr < Math.min(ny, r + per); rr++)
        for (let j = start[rr * nx + c], end = start[rr * nx + Math.min(nx, c + per)]; j < end; j++)
          if (low < 0 || pos[3 * j + 2] < pos[3 * low + 2]) low = j
      if (low >= 0) lowest.push(pos[3 * low], pos[3 * low + 1], pos[3 * low + 2])
    }
  const low = Float64Array.from(lowest)
  const cloth = layCloth(low, low.length / 3, { ...CLASSIFY.ground, onLog: log })
  const centres = new Float64Array(3 * nx * ny)
  for (let r = 0; r < ny; r++)
    for (let c = 0; c < nx; c++) centres.set([x0 + (c + 0.5) * cell, y0 + (r + 0.5) * cell, 0], 3 * (r * nx + c))
  const hag = new Float32Array(nx * ny)
  labelAgainstCloth(centres, nx * ny, cloth, { classes: new Uint8Array(nx * ny), hag })
  return hag.map((above) => -above)
}

/** The class of each cell, from the plane of the points about it, the ground and the echoes. */
function classifyCells(grid, multi, ground) {
  const { nx, ny, pos, start } = grid
  const cls = new Uint8Array(nx * ny)
  const list = new Int32Array(CLASSIFY.most),
    residual = new Float64Array(CLASSIFY.most),
    kept = new Int32Array(CLASSIFY.most)
  const { smooth, flat, raised, leaves, crown } = CLASSIFY
  for (let r = 0; r < ny; r++)
    for (let c = 0; c < nx; c++) {
      const k = r * nx + c
      const own = start[k + 1] - start[k]
      if (!own) continue
      let total = 0
      const rows = []
      for (let rr = Math.max(0, r - 1); rr <= Math.min(ny - 1, r + 1); rr++) {
        const from = start[rr * nx + Math.max(0, c - 1)],
          to = start[rr * nx + Math.min(nx - 1, c + 1) + 1]
        rows.push([from, to])
        total += to - from
      }
      const stride = Math.max(1, Math.ceil(total / CLASSIFY.most))
      let n = 0,
        echoes = 0,
        seen = 0
      for (const [from, to] of rows)
        for (let j = from; j < to; j++, seen++)
          if (seen % stride === 0) {
            list[n] = j
            echoes += multi[j]
            n++
          }
      if (n < 6) continue
      // Twice: the second plane is without what stood far off the first.
      let plane = planeOf(pos, list, n)
      for (let i = 0; i < n; i++) {
        const j = 3 * list[i]
        residual[i] = Math.abs(
          plane.nx * (pos[j] - plane.x) + plane.ny * (pos[j + 1] - plane.y) + plane.nz * (pos[j + 2] - plane.z),
        )
      }
      const limit = Math.max(3 * 1.4826 * residual.slice(0, n).sort()[n >> 1], 0.03)
      let m = 0
      for (let i = 0; i < n; i++) if (residual[i] <= limit) kept[m++] = list[i]
      const onPlane = m / n
      if (m >= 6 && m < n) plane = planeOf(pos, kept, m)
      let z = 0
      for (let j = start[k]; j < start[k + 1]; j++) z += pos[3 * j + 2]
      const above = z / own - ground[k]
      const share = echoes / n
      const isSmooth = plane.rms <= smooth.rms && onPlane >= smooth.onPlane && share <= smooth.echoes
      if (isSmooth && Math.abs(above) <= flat.aboveGround && plane.nz >= Math.cos(flat.slopeDeg * RAD))
        cls[k] = CLASS.flat
      else if (isSmooth && above >= raised.aboveGround && plane.nz >= Math.cos(raised.slopeDeg * RAD))
        cls[k] = CLASS.raised
      else if (
        (above > leaves.aboveGround && share >= leaves.echoes && plane.rms > leaves.rms) ||
        (above > crown.aboveGround && plane.rms > crown.rms && onPlane < crown.onPlane)
      )
        cls[k] = CLASS.vegetation
    }
  return cls
}

// The grids that hold the raw scan between them: the surface's points, and what it leaves out.
const rawGrids = (grid, leftOut) => [grid, ...(leftOut.length ? [buildGrid(leftOut, grid.cell)] : [])]

/**
 * The surface of packed points (about an origin) with their echo flags; `noisy`: points of the
 * scan that are none of its surface.
 */
export function buildSurface({ pos, multi, noisy = [], origin = [0, 0, 0] }, log = () => {}) {
  const kept = withoutLone(pos, multi, log)
  const grid = buildGrid(kept.pos, CLASSIFY.cell, [kept.multi])
  log(`ground under ${grid.count} points`)
  const ground = groundUnder(grid, log)
  log('classes')
  const cls = classifyCells(grid, grid.extra[0], ground)
  const leftOut = new Float32Array(kept.lone.length + noisy.length)
  leftOut.set(kept.lone)
  leftOut.set(noisy, kept.lone.length)
  const raw = rawGrids(grid, leftOut)
  log('thin things')
  const thin = thinThings(raw, {
    cells: grid,
    ground,
    rimmed: cls.map((c) => (c === CLASS.vegetation || c === CLASS.raised ? 1 : 0)),
  })
  return { origin, grid, ground, cls, top: cellTops(grid), leftOut, raw, thin, lone: kept.lone.length / 3 }
}

/** The share of the scanned cells of each class. */
export function classShares({ grid, cls }) {
  const count = CLASSES.map(() => 0)
  let cells = 0
  for (let k = 0; k < cls.length; k++)
    if (grid.start[k + 1] > grid.start[k]) {
      count[cls[k]]++
      cells++
    }
  return Object.fromEntries(CLASSES.map((name, i) => [name, (100 * count[i]) / cells]))
}

const PLANES = [
  ['points.f32', (s) => s.grid.pos, Float32Array],
  ['start.u32', (s) => s.grid.start, Uint32Array],
  ['class.u8', (s) => s.cls, Uint8Array],
  ['ground.f32', (s) => s.ground, Float32Array],
  ['top.f32', (s) => s.top, Float32Array],
  ['left-out.f32', (s) => s.leftOut, Float32Array],
  ['thin.f32', (s) => s.thin.pos, Float32Array],
  ['thin-kind.u8', (s) => s.thin.kind, Uint8Array],
]
const PART = 1 << 28

// Written beside and moved into place, so that a reader never sees half a file.
async function writePlane(path, array) {
  const part = `${path}.${process.pid}`
  const file = await open(part, 'w')
  try {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    for (let at = 0; at < bytes.length; at += PART)
      await file.write(bytes.subarray(at, Math.min(bytes.length, at + PART)))
  } finally {
    await file.close()
  }
  await rename(part, path)
}

async function readPlane(path, Type) {
  const { size } = await stat(path)
  const out = new Uint8Array(size)
  const file = await open(path)
  try {
    for (let at = 0; at < size; at += PART) await file.read(out, at, Math.min(PART, size - at), at)
  } finally {
    await file.close()
  }
  return new Type(out.buffer)
}

async function saveSurface(dir, surface, about) {
  await mkdir(dir, { recursive: true })
  // The description says that the folder is whole: an older one goes first.
  await rm(join(dir, 'surface.json'), { force: true })
  for (const [name, of] of PLANES) await writePlane(join(dir, name), of(surface))
  const { cell, x0, y0, nx, ny, count } = surface.grid
  // Last, after what it describes.
  const meta = { ...about, origin: surface.origin, grid: { cell, x0, y0, nx, ny, count } }
  await writeFile(join(dir, 'surface.json'), JSON.stringify(meta, null, 1) + '\n')
  return meta
}

/** What a stored surface is made from: the files of the scan and how it is classified. */
export async function scanKey(cfg) {
  const files = await scanFiles(cfg.dir)
  return JSON.stringify({
    version: VERSION,
    classify: CLASSIFY,
    thin: THIN,
    noise: [...noiseClasses(cfg)],
    files: await Promise.all(files.map(async (f) => [basename(f), (await stat(f)).size])),
  })
}

/**
 * The stored surface of `reference.lidar` (`dir`: the scan, `surface`: where it is stored,
 * else in the shared cache), built first when there is none of this scan. Each version of
 * this file has a folder of its own in there, so that an older checkout keeps what it reads.
 * → surface with `meta`
 */
export async function openSurface(cfg, log = () => {}) {
  const key = await scanKey(cfg)
  const sizes = JSON.parse(key).files.reduce((s, [, size]) => s + size, 0)
  const dir = join(cfg.surface ?? join(SHARED, 'cache', `lidar-surface-${sizes}`), `v${VERSION}`)
  const stored = await readFile(join(dir, 'surface.json'), 'utf8').catch(() => null)
  const meta = stored && JSON.parse(stored)
  if (meta?.key === key) {
    const planes = await Promise.all(PLANES.map(([name, , Type]) => readPlane(join(dir, name), Type)))
    const [pos, start, cls, ground, top, leftOut, thinPos, kind] = planes
    const grid = { ...meta.grid, pos, start, extra: [] }
    const raw = rawGrids(grid, leftOut)
    return { meta, origin: meta.origin, grid, cls, ground, top, leftOut, raw, thin: { pos: thinPos, kind } }
  }
  const scan = await readScan(cfg, log)
  const surface = buildSurface(scan, log)
  const about = {
    key,
    points: scan.total,
    noise: scan.noisy.length / 3,
    lone: surface.lone,
    thin: surface.thin.kind.length,
    classShares: classShares(surface),
  }
  return { ...surface, meta: await saveSurface(dir, surface, about) }
}
