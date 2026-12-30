// A DEM's heights beside the steps of a scanned surface (roof edges, walls, crowns) and away
// from them. A step is where the convention of a DEM shows: a cell that a wall crosses holds
// two heights, and a DEM of the highest and one of the mean differ there by half the wall. So
// both are given, each against the same of the scan: the highest of the DEM's cells in a
// square of the scan against the highest of its points, and their mean against the points'.

import { CLASS } from './lidarSurface.mjs'
import { cellAt } from './pointGrid.mjs'

/** The squares: their side (metres), the scan points that one needs, and the height a step has. */
export const STEPS = { cell: 0.25, points: 4, height: 1 }
// Leaves within so many metres make a step one of vegetation.
const LEAVES = 1
const WRONG_M = 1

// The highest and the mean of the points that `each` visits in each square, NaN under `least`.
function squares({ x0, y0, nx, ny, cell }, each, least) {
  const highest = new Float32Array(nx * ny).fill(-Infinity),
    mean = new Float64Array(nx * ny),
    count = new Uint32Array(nx * ny)
  each((x, y, z) => {
    const c = Math.floor((x - x0) / cell),
      r = Math.floor((y - y0) / cell)
    if (c < 0 || r < 0 || c >= nx || r >= ny) return
    const k = r * nx + c
    if (z > highest[k]) highest[k] = z
    mean[k] += z
    count[k]++
  })
  for (let k = 0; k < nx * ny; k++) {
    if (count[k] >= least) mean[k] /= count[k]
    else highest[k] = mean[k] = NaN
  }
  return { highest, mean }
}

const tally = () => ({ squares: 0, sum: 0, square: 0, high: 0, low: 0 })
function add(t, e) {
  t.squares++
  t.sum += e
  t.square += e * e
  if (e > WRONG_M) t.high++
  else if (e < -WRONG_M) t.low++
}
const told = ({ squares: n, sum, square, high, low }) =>
  n
    ? {
        squares: n,
        mean: sum / n,
        rmse: Math.sqrt(square / n),
        over1mPct: (100 * (high + low)) / n,
        tooHighPct: (100 * high) / n,
        tooLowPct: (100 * low) / n,
      }
    : { squares: 0 }

/**
 * @param surface  lidarSurface.mjs's
 * @param product  a DEM (lidarScore.mjs demProduct)
 * @param inverse  the map of a place of the product to the scan's
 * @param masked  (x, y) → whether a place is scored
 * → { cell, height, highest, mean }, the last two each with the squares `within1` of a step
 *   (one of the eight beside it is higher or lower by `height`), `within2` (those and their
 *   neighbours), `away` (the rest), `all`, and `within2` parted by whether leaves are near
 */
export function stepFigures(surface, product, inverse, masked, options = {}) {
  const { cell, points, height } = { ...STEPS, ...options }
  const { grid, cls } = surface
  const per = grid.cell / cell
  const lattice = { x0: grid.x0, y0: grid.y0, cell, nx: Math.ceil(grid.nx * per), ny: Math.ceil(grid.ny * per) }
  const { x0, y0, nx, ny } = lattice
  const scan = squares(
    lattice,
    (visit) => {
      for (let j = 0; j < 3 * grid.count; j += 3) visit(grid.pos[j], grid.pos[j + 1], grid.pos[j + 2])
    },
    points,
  )
  const q = [0, 0, 0]
  const own = squares(
    lattice,
    (visit) =>
      product.forEach((x, y, z) => {
        inverse(x, y, z, q)
        visit(q[0], q[1], q[2])
      }),
    1,
  )

  // 1 where a neighbour stands higher or lower by a step, 2 beside those.
  const near = new Uint8Array(nx * ny)
  const around = (c, r, test) => {
    for (let rr = Math.max(0, r - 1); rr <= Math.min(ny - 1, r + 1); rr++)
      for (let cc = Math.max(0, c - 1); cc <= Math.min(nx - 1, c + 1); cc++) if (test(rr * nx + cc)) return true
    return false
  }
  const mark = (value, test) => {
    for (let r = 0, k = 0; r < ny; r++)
      for (let c = 0; c < nx; c++, k++) if (!near[k] && around(c, r, (j) => test(k, j))) near[k] = value
  }
  mark(1, (k, j) => Math.abs(scan.highest[k] - scan.highest[j]) > height)
  mark(2, (_, j) => near[j] === 1)

  const leaves = (x, y) => {
    for (let dy = -LEAVES; dy <= LEAVES; dy += grid.cell)
      for (let dx = -LEAVES; dx <= LEAVES; dx += grid.cell) {
        const k = cellAt(grid, x + dx, y + dy)
        if (k >= 0 && cls[k] === CLASS.vegetation) return true
      }
    return false
  }
  const groups = ['within1', 'within2', 'away', 'all', 'solid', 'vegetation']
  const out = Object.fromEntries(
    ['highest', 'mean'].map((of) => [of, Object.fromEntries(groups.map((g) => [g, tally()]))]),
  )
  for (let r = 0, k = 0; r < ny; r++)
    for (let c = 0; c < nx; c++, k++) {
      if (Number.isNaN(scan.highest[k]) || Number.isNaN(own.highest[k])) continue
      const x = x0 + (c + 0.5) * cell,
        y = y0 + (r + 0.5) * cell
      if (!masked(x, y)) continue
      const into = ['all', near[k] ? 'within2' : 'away']
      if (near[k] === 1) into.push('within1')
      if (near[k]) into.push(leaves(x, y) ? 'vegetation' : 'solid')
      for (const of of ['highest', 'mean']) for (const g of into) add(out[of][g], own[of][k] - scan[of][k])
    }
  const figures = ({ solid, vegetation, ...rest }) => ({
    ...Object.fromEntries(Object.entries(rest).map(([g, t]) => [g, told(t)])),
    within2Of: { solid: told(solid), vegetation: told(vegetation) },
  })
  return { cell, height, highest: figures(out.highest), mean: figures(out.mean) }
}
