// The thin things of a scan that stand clear of everything else: wires and lamps, which hang
// with nothing under them, and poles, which have nothing beside them. Found in the raw scan,
// the noise class and the points that stand alone included, since that is where a scan's wires
// end up. A surface score sees none of them: a photo product that lacks a wire loses nothing,
// so how many of them it has is counted apart.

import { buildGrid, cellAt, forNear, hasWithin } from './pointGrid.mjs'

export const THIN = {
  // Metres above the ground. Bushes that are not classed as leaves look the same below.
  above: [3.5, 25],
  // At most so many other points so near: more make a surface.
  few: { reach: 0.35, others: 15 },
  // Hanging: no point so far under it, this far sideways.
  clearUnder: { from: 0.4, to: 1.6, beside: 0.4 },
  // A pole: no point so far beside it, this much higher or lower.
  clearBeside: { from: 0.4, to: 1.2, height: 0.3 },
  // Of at least so many others like it so near: a single echo in the air is no thing.
  company: { reach: 2, others: 2 },
  // Farther than this from every cell of leaves or of a roof, whose rims look the same.
  away: 1,
  // One place for each cube of this side, so that dense points weigh no more.
  cube: 0.5,
}

/** The kinds of thin things, as `kind` numbers them. */
export const KINDS = ['hanging', 'poles']

/**
 * `grids`: those that hold the raw scan's points between them; `cells` the surface's grid,
 * `ground` the height of the ground in each and `rimmed` whether it is of leaves or a roof. → { pos: packed xyz, kind: Uint8Array }
 */
export function thinThings(grids, { cells, ground, rimmed }) {
  const { above, few, clearUnder, clearBeside, company, away, cube } = THIN
  const some = (x, y, reach, test) =>
    grids.some((g) => forNear(g, x, y, reach, (j) => test(g.pos[3 * j], g.pos[3 * j + 1], g.pos[3 * j + 2])))
  // The cells within `away` of leaves or a roof.
  const { nx, ny, cell } = cells
  const rim = new Uint8Array(nx * ny)
  const r = Math.ceil(away / cell)
  for (let k = 0; k < rimmed.length; k++) {
    if (!rimmed[k]) continue
    const c = k % nx,
      row = Math.floor(k / nx)
    for (let j = Math.max(0, row - r); j <= Math.min(ny - 1, row + r); j++)
      rim.fill(1, j * nx + Math.max(0, c - r), j * nx + Math.min(nx - 1, c + r) + 1)
  }
  const found = KINDS.map(() => [])
  for (const { pos, count } of grids)
    for (let i = 0; i < count; i++) {
      const x = pos[3 * i],
        y = pos[3 * i + 1],
        z = pos[3 * i + 2]
      const k = cellAt(cells, x, y)
      if (k < 0 || rim[k]) continue
      const h = z - ground[k]
      if (!(h > above[0] && h < above[1])) continue
      // The point itself is one of them.
      let near = -1
      const dense = some(x, y, few.reach, (px, py, pz) => {
        if ((px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2 <= few.reach ** 2) near++
        return near > few.others
      })
      if (dense) continue
      const under = some(x, y, clearUnder.beside, (_, __, pz) => z - pz >= clearUnder.from && z - pz <= clearUnder.to)
      const beside =
        under &&
        some(
          x,
          y,
          clearBeside.to,
          (px, py, pz) => Math.abs(pz - z) <= clearBeside.height && Math.hypot(px - x, py - y) >= clearBeside.from,
        )
      if (!beside) found[under ? 1 : 0].push(x, y, z)
    }
  const out = [],
    kind = []
  found.forEach((points, of) => {
    if (!points.length) return
    const own = buildGrid(Float32Array.from(points), cell)
    const taken = new Set()
    for (let j = 0; j < own.count; j++) {
      const [x, y, z] = own.pos.subarray(3 * j, 3 * j + 3)
      const key = [x, y, z].map((v) => Math.floor(v / cube)).join(' ')
      if (taken.has(key)) continue
      let others = -1
      forNear(own, x, y, company.reach, (i) => {
        if (Math.hypot(own.pos[3 * i] - x, own.pos[3 * i + 1] - y, own.pos[3 * i + 2] - z) <= company.reach) others++
        return others >= company.others
      })
      if (others < company.others) continue
      taken.add(key)
      out.push(x, y, z)
      kind.push(of)
    }
  })
  return { pos: Float32Array.from(out), kind: Uint8Array.from(kind) }
}

/** Whether the raw scan (`grids`) has a point within `reach` of a place. */
export const rawWithin = (grids, x, y, z, reach) => grids.some((g) => hasWithin(g, x, y, z, reach))
