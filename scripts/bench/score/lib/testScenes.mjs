// Analytic scenes for the scorers' tests: a smooth texture and terrain known at any point,
// so a raster shifted by any part of a cell is exact.

import { seededRandom } from '../../../../src/core/features/retrieval.js'
import { makeFrameModelResolver } from '../../../../src/core/sfm/displayFrame.js'
import { memoryRaster } from './raster.mjs'

/** A sum of waves with lengths between `shortest` and `longest`, in [−1, 1]. */
export function waves(seed, shortest, longest, count = 24) {
  const rand = seededRandom(seed)
  const list = Array.from({ length: count }, () => {
    const k = (2 * Math.PI) / (shortest * (longest / shortest) ** rand()),
      a = 2 * Math.PI * rand()
    return [k * Math.cos(a), k * Math.sin(a), 2 * Math.PI * rand()]
  })
  return (x, y) => list.reduce((s, [kx, ky, p]) => s + Math.sin(kx * x + ky * y + p), 0) / Math.sqrt(2 * count)
}

export const GRID = { x0: 500000, y0: 4000000, cell: 0.1, crs: 'EPSG:32632' }

/** A raster whose cell values are `bands[i](E, N)`, E and N from GRID's corner. */
export function rasterOf(bands, { width = 320, height = 320, dx = 0, dy = 0, hole = null } = {}) {
  const x0 = GRID.x0 + dx * GRID.cell,
    y0 = GRID.y0 + dy * GRID.cell
  const channels = bands.map(() => new Float32Array(width * height))
  for (let r = 0; r < height; r++)
    for (let c = 0; c < width; c++) {
      const E = x0 + (c + 0.5) * GRID.cell - GRID.x0,
        N = y0 - (r + 0.5) * GRID.cell - GRID.y0
      bands.forEach((f, i) => (channels[i][r * width + c] = hole?.(c, r) ? -9999 : f(E, N)))
    }
  return memoryRaster({ width, height, x0, y0, dx: GRID.cell, crs: GRID.crs, channels, nodata: -9999 })
}

/**
 * A camera as the bench exports it, from its pose and a flat lens: the lens parts are those
 * the app's own resolver gives for a sensor with these terms.
 */
export function exportedCamera({ R, t }, { width, height, fx, fy, cx, cy, ...terms }) {
  const lensOfPhoto = makeFrameModelResolver({ sensors: [{ id: 1, ...terms }] })
  const { dist, selfCal, fiducial, refraction } = lensOfPhoto({ uuid: 'photo', sensorId: 1 })
  return { R, t, K: { fx, fy, cx, cy }, dist, selfCal, fiducial, refraction, width, height }
}

/** The bench page over functions given here: the bench's own writers then make the files. */
export function benchPage(bench) {
  globalThis.window = { bench }
  return { evaluate: async (f, arg) => f(arg) }
}

/** A square mesh of n × n squares over [x0, x1] × [y0, y1] with heights z(x, y). */
export function gridMesh({ x0 = 0, x1 = 10, y0 = 0, y1 = 10, n = 40, z = () => 0, hole = () => false }) {
  const pos = [],
    idx = []
  for (let j = 0; j <= n; j++)
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n,
        y = y0 + ((y1 - y0) * j) / n
      pos.push(x, y, z(x, y))
    }
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      if (hole(x0 + ((x1 - x0) * (i + 0.5)) / n, y0 + ((y1 - y0) * (j + 0.5)) / n)) continue
      const a = j * (n + 1) + i
      idx.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1)
    }
  return { pos: Float64Array.from(pos), idx: Uint32Array.from(idx) }
}
