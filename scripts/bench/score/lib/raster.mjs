// North-up rasters read a window at a time, so a raster larger than memory is scored in
// blocks. Cell (col, row) has its centre at (x0 + (col + 0.5) dx, y0 − (row + 0.5) dy).
// read() gives the colour or value channels as Float32 and which cells hold data: not
// outside the raster, not the nodata value, not transparent.

import { fromFile } from 'geotiff'

const SNAP = 1e-6
const snap = (f) => (Math.abs(f - Math.round(f)) < SNAP ? Math.round(f) : f)

// The window machinery over "tiles": `tile(tx, ty)` → the sample arrays of one tile.
function raster({ width, height, x0, y0, dx, dy, crs, tileWidth, tileHeight, channels, alpha, nodata, tile, close }) {
  const bad = (v) => !Number.isFinite(v) || (nodata != null && v === nodata)
  return {
    width,
    height,
    x0,
    y0,
    dx,
    dy,
    crs,
    channels,
    close: close ?? (async () => {}),
    async read(col, row, w, h) {
      const data = Array.from({ length: channels }, () => new Float32Array(w * h))
      const valid = new Uint8Array(w * h)
      const c0 = Math.max(0, col),
        c1 = Math.min(width, col + w),
        r0 = Math.max(0, row),
        r1 = Math.min(height, row + h)
      for (let ty = Math.floor(r0 / tileHeight); ty * tileHeight < r1 && c0 < c1; ty++)
        for (let tx = Math.floor(c0 / tileWidth); tx * tileWidth < c1; tx++) {
          const { samples, stride } = await tile(tx, ty)
          const left = tx * tileWidth,
            top = ty * tileHeight
          for (let r = Math.max(r0, top); r < Math.min(r1, top + tileHeight); r++)
            for (let c = Math.max(c0, left); c < Math.min(c1, left + tileWidth); c++) {
              const from = (r - top) * stride + (c - left),
                to = (r - row) * w + (c - col)
              let empty = true
              for (let b = 0; b < channels; b++) {
                const v = samples[b][from]
                data[b][to] = v
                if (!bad(v)) empty = false
              }
              valid[to] = !empty && !(alpha && samples[channels][from] < 128) ? 1 : 0
            }
        }
      return { w, h, data, valid }
    },
  }
}

/** A raster over arrays in memory. `channels`: one typed array per channel; `alpha` optional. */
export function memoryRaster({
  width,
  height,
  x0,
  y0,
  dx,
  dy = dx,
  crs = null,
  channels,
  alpha = null,
  nodata = null,
}) {
  const samples = alpha ? [...channels, alpha] : channels
  return raster({
    width,
    height,
    x0,
    y0,
    dx,
    dy,
    crs,
    tileWidth: width,
    tileHeight: height,
    channels: channels.length,
    alpha: !!alpha,
    nodata,
    tile: async () => ({ samples, stride: width }),
  })
}

/**
 * A GeoTIFF. Decoded tiles are kept up to `cacheBytes`, the least recently used dropped
 * first. An internal mask and a rotated grid are refused rather than read wrongly.
 */
export async function openGeoTiff(path, { cacheBytes = 768 * 2 ** 20 } = {}) {
  const tiff = await fromFile(path)
  const image = await tiff.getImage(0)
  const fd = image.fileDirectory
  const tag = async (name) => (fd.hasTag(name) ? await fd.loadValue(name) : null)
  for (let i = 1; i < (await tiff.getImageCount()); i++)
    if (((await tiff.getImage(i)).fileDirectory.getValue('NewSubfileType') ?? 0) & 4)
      throw new Error(`${path} has an internal mask, which is not read: translate it to an alpha band`)
  const matrix = await tag('ModelTransformation')
  const scale = await tag('ModelPixelScale')
  const tie = await tag('ModelTiepoint')
  let x0, y0, dx, dy
  if (scale && tie) {
    ;[dx, dy] = scale
    x0 = tie[3] - tie[0] * dx
    y0 = tie[4] + tie[1] * dy
  } else if (matrix && !matrix[1] && !matrix[4] && matrix[5] < 0) {
    ;[dx, dy, x0, y0] = [matrix[0], -matrix[5], matrix[3], matrix[7]]
  } else throw new Error(`${path} is not a north-up georeferenced raster`)
  const keys = image.getGeoKeys() ?? {}
  // PixelIsPoint: the tie point names a cell's centre, not its corner.
  if (keys.GTRasterTypeGeoKey === 2) {
    x0 -= dx / 2
    y0 += dy / 2
  }
  const code = keys.ProjectedCSTypeGeoKey || keys.GeographicTypeGeoKey
  const spp = image.getSamplesPerPixel()
  const extra = (await tag('ExtraSamples')) ?? []
  const alpha = (spp === 4 || spp === 2) && extra.length > 0
  const nodata = image.getGDALNoData()
  const tileWidth = image.getTileWidth(),
    tileHeight = image.getTileHeight()
  const cache = new Map()
  let held = 0
  async function tile(tx, ty) {
    const key = `${tx},${ty}`
    let entry = cache.get(key)
    if (entry) cache.delete(key)
    else {
      const window = [
        tx * tileWidth,
        ty * tileHeight,
        Math.min(image.getWidth(), (tx + 1) * tileWidth),
        Math.min(image.getHeight(), (ty + 1) * tileHeight),
      ]
      const samples = await image.readRasters({ window })
      const bytes = samples.reduce((n, s) => n + s.byteLength, 0)
      entry = { samples, stride: window[2] - window[0], bytes }
      held += bytes
    }
    cache.set(key, entry)
    for (const [k, e] of cache) {
      if (held <= cacheBytes || k === key) break
      cache.delete(k)
      held -= e.bytes
    }
    return entry
  }
  return raster({
    width: image.getWidth(),
    height: image.getHeight(),
    x0,
    y0,
    dx,
    dy,
    crs: code && code !== 32767 ? `EPSG:${code}` : null,
    tileWidth,
    tileHeight,
    channels: alpha ? spp - 1 : spp,
    alpha,
    nodata: nodata == null || Number.isNaN(nodata) ? null : nodata,
    tile,
    close: async () => tiff.close(),
  })
}

/** `source` with only the cells whose centre `keep(x, y)` takes: the others hold no data. */
export function cropRaster(source, keep) {
  return {
    ...source,
    async read(col, row, w, h) {
      const out = await source.read(col, row, w, h)
      for (let j = 0, i = 0; j < h; j++) {
        const y = source.y0 - (row + j + 0.5) * source.dy
        for (let k = 0; k < w; k++, i++)
          if (out.valid[i] && !keep(source.x0 + (col + k + 0.5) * source.dx, y)) out.valid[i] = 0
      }
      return out
    },
  }
}

export function assertSameCrs(a, b) {
  if (a.crs && b.crs && a.crs !== b.crs) throw new Error(`the rasters are in different CRS: ${a.crs} and ${b.crs}`)
}

// Catmull-Rom weights at fraction t of the four samples around it, and their slopes.
export function cubicWeights(t) {
  const t2 = t * t,
    t3 = t2 * t
  return [0.5 * (-t + 2 * t2 - t3), 0.5 * (2 - 5 * t2 + 3 * t3), 0.5 * (t + 4 * t2 - 3 * t3), 0.5 * (-t2 + t3)]
}
export function cubicSlopes(t) {
  const t2 = t * t
  return [0.5 * (-1 + 4 * t - 3 * t2), 0.5 * (-10 * t + 9 * t2), 0.5 * (1 + 8 * t - 9 * t2), 0.5 * (-2 * t + 3 * t2)]
}

const KERNELS = {
  bilinear: { first: 0, weights: (t) => [1 - t, t] },
  cubic: { first: -1, weights: cubicWeights },
}

/**
 * The value of `plane` (w × h, NaN where empty) at cell position (x, y), 0 the first
 * cell's centre. NaN when a cell that weighs in is empty or outside.
 */
export function sampleAt(plane, w, h, x, y, kind = 'bilinear') {
  x = snap(x)
  y = snap(y)
  const { first, weights } = KERNELS[kind]
  const xi = Math.floor(x),
    yi = Math.floor(y)
  const wx = weights(x - xi),
    wy = weights(y - yi)
  let sum = 0
  for (let j = 0; j < wy.length; j++) {
    if (wy[j] === 0) continue
    const r = yi + first + j
    if (r < 0 || r >= h) return NaN
    for (let i = 0; i < wx.length; i++) {
      if (wx[i] === 0) continue
      const c = xi + first + i
      if (c < 0 || c >= w) return NaN
      sum += wx[i] * wy[j] * plane[r * w + c]
    }
  }
  return sum
}

/** One plane of a window, NaN where empty: a channel's number, or 'luma' of RGB. */
export function plane(window, channel = 'luma') {
  const { data, valid } = window
  const out = new Float32Array(valid.length)
  const luma = channel === 'luma' && data.length >= 3
  const one = data[channel === 'luma' ? 0 : channel]
  for (let i = 0; i < out.length; i++)
    out[i] = !valid[i] ? NaN : luma ? 0.299 * data[0][i] + 0.587 * data[1][i] + 0.114 * data[2][i] : one[i]
  return out
}

/**
 * `source` at the centres of the cells (col … col + w, row … row + h) of `grid` (any
 * raster's x0, y0, dx, dy), NaN where it has no data.
 */
export async function resample(source, grid, col, row, w, h, { channel = 'luma', kind = 'cubic' } = {}) {
  const fx = (i) => (grid.x0 + (col + i + 0.5) * grid.dx - source.x0) / source.dx - 0.5
  const fy = (j) => (source.y0 - grid.y0 + (row + j + 0.5) * grid.dy) / source.dy - 0.5
  const c0 = Math.floor(fx(0)) - 2,
    r0 = Math.floor(fy(0)) - 2
  const sw = Math.ceil(fx(w - 1)) + 3 - c0,
    sh = Math.ceil(fy(h - 1)) + 3 - r0
  const src = plane(await source.read(c0, r0, sw, sh), channel)
  const out = new Float32Array(w * h)
  for (let j = 0; j < h; j++) {
    const y = snap(fy(j)) - r0
    for (let i = 0; i < w; i++) out[j * w + i] = sampleAt(src, sw, sh, snap(fx(i)) - c0, y, kind)
  }
  return out
}

/**
 * Visits every window of the reference's grid that has data: its plane and each test's on
 * the same cells (bilinear, NaN where empty).
 */
export async function forEachWindow(reference, tests, visit, { channel = 'luma', side = 1024 } = {}) {
  for (let row = 0; row < reference.height; row += side)
    for (let col = 0; col < reference.width; col += side) {
      const w = Math.min(side, reference.width - col),
        h = Math.min(side, reference.height - row)
      const r = plane(await reference.read(col, row, w, h), channel)
      if (r.every(Number.isNaN)) continue
      const t = []
      for (const test of tests) t.push(await resample(test, reference, col, row, w, h, { channel, kind: 'bilinear' }))
      visit(r, t)
    }
}
