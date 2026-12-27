// The small holes of a DEM, closed for the terrain mesh alone; the DEM is not changed.
// Pure.
//
// Each enclosed area of cells without a height, of at most `maxCells` cells (4-connected),
// is interpolated from the cells around it, by the DEM's own fill of enclosed gaps over the
// area's bounding box: a value depends on its own hole alone, not on how the DEM is read.
// An area that reaches the edge of the grid is the edge of the survey and stays.

import { fillEnclosedGaps } from './dem.js'

// Rows whose holes one pass over the DEM looks for.
const BAND = 512

/** Bytes a pass of closeSmallHoles holds: its rows of the DEM, the marks and the queue. */
export const closeHolesBytes = ({ width, height }, maxCells) =>
  maxCells > 0 ? 9 * width * Math.min(height, BAND + maxCells + 2) : 0

/**
 * @param {{ width: number, height: number, read: (row: number, rows: number) =>
 *   Float32Array | Promise<Float32Array> }} dem `read`: `rows` whole rows from `row`, NaN
 *   where there is no height
 * @param {number} maxCells the largest hole closed
 * @returns {Promise<{ read: (row: number, rows: number) => Promise<Float32Array>,
 *   holes: number, cells: number }>} `read` as dem's, with the holes closed; how many were,
 *   and their cells.
 */
export async function closeSmallHoles({ width, height, read }, maxCells) {
  // Row → [column, height, column, height, …] of the cells closed.
  const closed = new Map()
  let holes = 0,
    cells = 0
  for (let row = 0; row < height && maxCells > 0; row += BAND) {
    // From a row above, to see the holes that began before; to where the largest one that
    // begins in these rows ends.
    const top = Math.max(0, row - 1),
      bottom = Math.min(height, row + BAND + maxCells + 1)
    const data = await read(top, bottom - top)
    const seen = new Uint8Array(width * (bottom - top)),
      queue = new Int32Array(seen.length)
    for (let start = (row - top) * width; start < (Math.min(height, row + BAND) - top) * width; start++) {
      if (data[start] === data[start] || seen[start]) continue
      let n = 0,
        whole = true,
        x0 = width,
        x1 = 0,
        y1 = 0
      const take = (i) => {
        if (seen[i] || data[i] === data[i]) return
        seen[i] = 1
        queue[n++] = i
      }
      take(start)
      for (let q = 0; q < n; q++) {
        const i = queue[q],
          x = i % width,
          y = top + (i - x) / width
        x0 = Math.min(x0, x)
        x1 = Math.max(x1, x)
        y1 = Math.max(y1, y)
        // At the grid's edge, begun in earlier rows, or going on past these.
        if (x === 0 || x === width - 1 || y === 0 || y === height - 1 || y < row || y === bottom - 1) whole = false
        if (x > 0) take(i - 1)
        if (x < width - 1) take(i + 1)
        if (y > top) take(i - width)
        if (y < bottom - 1) take(i + width)
      }
      if (!whole || n > maxCells) continue
      const y0 = top + Math.floor(start / width)
      const w = x1 - x0 + 3,
        h = y1 - y0 + 3
      const box = new Float32Array(w * h)
      for (let y = 0; y < h; y++) {
        const from = (y0 - 1 + y - top) * width + x0 - 1
        box.set(data.subarray(from, from + w), y * w)
      }
      fillEnclosedGaps(box, w, h)
      for (let q = 0; q < n; q++) {
        const x = queue[q] % width,
          y = top + (queue[q] - x) / width
        if (!closed.has(y)) closed.set(y, [])
        closed.get(y).push(x, box[(y - y0 + 1) * w + x - x0 + 1])
      }
      holes++
      cells += n
    }
  }
  return {
    holes,
    cells,
    read: async (row, rows) => {
      const out = Float32Array.from(await read(row, rows))
      for (let y = 0; y < rows; y++) {
        const list = closed.get(row + y)
        for (let i = 0; i < (list?.length ?? 0); i += 2) out[y * width + list[i]] = list[i + 1]
      }
      return out
    },
  }
}
