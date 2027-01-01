// The scores of one product (a dense cloud, a DEM or a mesh) against a scanned surface
// (lidarSurface.mjs), all in metres about the surface's origin:
//   accuracy      how far the product lies from the scan: signed bias, median, NMAD and the
//                 share within each tolerance, of points spread evenly over its ground;
//   completeness  the share of the scan's top surface that the product has within each
//                 tolerance, and the share with nothing of it at all (`missingPct`);
//   F-score       of the two, at each tolerance;
//   air           points more than 2 and 5 m above every point of the scan's surface within 1 m
//                 sideways, and of those the false ones: with no point of the raw scan near;
//   thinThings    the share of the scan's wires, lamps and poles that the product has;
//   raisedLacking the share of the things more than 2 m above the ground that the product
//                 has nothing of near their height;
//   steps         a DEM's heights beside the steps of the scan and away from them
//                 (lidarSteps.mjs).
// Each for flat ground, raised smooth surfaces, vegetation and the rest apart; `smooth` is
// the first two together, `all` the four. The product's own error as a whole is found, reported and taken out
// first (lidarAlign.mjs); `unaligned` has the smooth figures and the air without that.

import { seededRandom } from '../../../../src/core/features/retrieval.js'
import { cloudToMeshDistance } from '../../../../src/core/products/cloudDistance.js'
import { sampleMesh } from '../../../../src/core/products/meshSample.js'
import { alignToSurface, errorModel, NONE } from './lidarAlign.mjs'
import { CLASS, CLASSES } from './lidarSurface.mjs'
import { STEPS, stepFigures } from './lidarSteps.mjs'
import { KINDS, rawWithin } from './lidarThin.mjs'
import { buildGrid, cellAt, createSurface, forNear, hasWithin } from './pointGrid.mjs'
import { inside, outline } from './mesh.mjs'

export const TOLERANCES = [0.05, 0.1]
// `near`: how close, in space, a point of the raw scan makes one in the air a true one, and a
// point of the product makes a thin thing one that it has. `aside`: how far the places are
// moved that say how often chance alone does.
export const AIR = { reach: 1, above: [2, 5], near: 0.3, aside: 1.5 }
export const RAISED = { above: 2, reach: 1, points: 3, neighbours: 4 }
// Nothing of the product within this distance sideways: the scan's place is missing.
export const MISSING_REACH = 0.5

/** The name of a tolerance in the results: "5cm". */
export const toleranceName = (t) => `${+(100 * t).toPrecision(6)}cm`

const DEFAULTS = {
  tolerances: TOLERANCES,
  samples: 1_000_000,
  alignSamples: 250_000,
  seed: 1,
  stepCell: STEPS.cell,
}

// The places AIR.aside beside one, in eight directions.
const ASIDE = Array.from({ length: 8 }, (_, i) => [
  AIR.aside * Math.cos((i * Math.PI) / 4),
  AIR.aside * Math.sin((i * Math.PI) / 4),
])
const shareAside = (x, y, test) => ASIDE.filter(([dx, dy]) => test(x + dx, y + dy)).length / ASIDE.length

// Points spread evenly over the ground that the grid's points cover: one of each square of
// half a cell, the first in the order of the grid, which is a random one of them and the same
// whatever order the product's file has. The choice does not look at the height: one that did
// would keep the few points far off their neighbours more often than the many near them.
function evenly(grid) {
  const { pos, start, cell } = grid
  const out = new Float32Array(3 * Math.min(grid.count, 4 * (start.length - 1)))
  let n = 0
  for (let k = 0; k + 1 < start.length; k++) {
    let taken = 0
    for (let j = start[k]; j < start[k + 1] && taken !== 15; j++) {
      const bit = 1 << (2 * (Math.floor((2 * pos[3 * j + 1]) / cell) & 1) + (Math.floor((2 * pos[3 * j]) / cell) & 1))
      if (taken & bit) continue
      taken |= bit
      out.set(pos.subarray(3 * j, 3 * j + 3), n)
      n += 3
    }
  }
  return out.subarray(0, n)
}

// Every n-th of packed points, so that at most `most` stay.
function every(points, most) {
  const n = points.length / 3
  const stride = Math.max(1, Math.ceil(n / most))
  const out = new Float64Array(3 * Math.ceil(n / stride))
  for (let i = 0, k = 0; i < n; i += stride, k += 3) out.set([points[3 * i], points[3 * i + 1], points[3 * i + 2]], k)
  return out
}

/** A cloud, packed xyz, as a product. */
export function cloudProduct(pos) {
  const grid = buildGrid(pos, 0.5)
  const surface = createSurface(grid)
  return {
    kind: 'cloud',
    count: grid.count,
    sample: () => evenly(grid),
    forEach(visit) {
      for (let j = 0; j < 3 * grid.count; j += 3) visit(grid.pos[j], grid.pos[j + 1], grid.pos[j + 2])
    },
    /** The distance of each place (packed xyz) from the product, NaN where it has nothing. */
    distances(places) {
      return Float64Array.from({ length: places.length / 3 }, (_, i) => {
        const [x, y, z] = [places[3 * i], places[3 * i + 1], places[3 * i + 2]]
        if (!forNear(grid, x, y, MISSING_REACH, () => true)) return NaN
        return surface(x, y, z).d
      })
    },
    topNear(x, y, reach) {
      let top = NaN
      forNear(grid, x, y, reach, (j) => {
        if (!(top >= grid.pos[3 * j + 2])) top = grid.pos[3 * j + 2]
      })
      return top
    },
    has: (x, y, z, reach) => hasWithin(grid, x, y, z, reach),
  }
}

/**
 * A DEM as a product: `data` (width × height, row 0 in the north, NaN where empty), the
 * first cell's outer corner at (x0, y0), cells of dx × dy.
 */
export function demProduct({ data, width, height, x0, y0, dx, dy }) {
  const at = (c, r) => (c < 0 || r < 0 || c >= width || r >= height ? NaN : data[r * width + c])
  const each = (stepC, stepR, visit) => {
    for (let r = stepR >> 1; r < height; r += stepR)
      for (let c = stepC >> 1; c < width; c += stepC) {
        const z = data[r * width + c]
        if (!Number.isNaN(z)) visit(x0 + (c + 0.5) * dx, y0 - (r + 0.5) * dy, z)
      }
  }
  // Bilinear between the cell centres, over those of the four that hold data.
  const height_ = (x, y) => {
    const fx = (x - x0) / dx - 0.5,
      fy = (y0 - y) / dy - 0.5
    const c = Math.floor(fx),
      r = Math.floor(fy)
    let sum = 0,
      weight = 0
    for (let j = 0; j < 2; j++)
      for (let i = 0; i < 2; i++) {
        const v = at(c + i, r + j)
        const w = (i ? fx - c : 1 - (fx - c)) * (j ? fy - r : 1 - (fy - r))
        if (Number.isNaN(v) || !w) continue
        sum += w * v
        weight += w
      }
    return weight >= 0.5 ? sum / weight : NaN
  }
  // The cells whose centre lies within `reach` sideways, until `visit(z, d²)` returns true.
  const cellsNear = (x, y, reach, visit) => {
    const c0 = Math.ceil((x - reach - x0) / dx - 0.5),
      c1 = Math.floor((x + reach - x0) / dx - 0.5),
      r0 = Math.ceil((y0 - y - reach) / dy - 0.5),
      r1 = Math.floor((y0 - y + reach) / dy - 0.5)
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) {
        const z = at(c, r)
        const d2 = (x0 + (c + 0.5) * dx - x) ** 2 + (y0 - (r + 0.5) * dy - y) ** 2
        if (!Number.isNaN(z) && d2 <= reach * reach && visit(z, d2)) return true
      }
    return false
  }
  return {
    kind: 'dem',
    get count() {
      let n = 0
      for (let i = 0; i < data.length; i++) if (!Number.isNaN(data[i])) n++
      return n
    },
    sample() {
      const stepC = Math.max(1, Math.round(0.25 / dx)),
        stepR = Math.max(1, Math.round(0.25 / dy))
      const out = new Float32Array(3 * Math.ceil(width / stepC) * Math.ceil(height / stepR))
      let n = 0
      each(stepC, stepR, (x, y, z) => {
        out[n++] = x
        out[n++] = y
        out[n++] = z
      })
      return out.subarray(0, n)
    },
    forEach: (visit) => each(1, 1, visit),
    /** Vertical, since a DEM has one height a place; `normals` turn it to the surface's. */
    distances(places, normals) {
      return Float64Array.from({ length: places.length / 3 }, (_, i) => {
        const z = height_(places[3 * i], places[3 * i + 1])
        return (z - places[3 * i + 2]) * normals[i]
      })
    },
    topNear(x, y, reach) {
      let top = NaN
      cellsNear(x, y, reach, (z) => {
        if (!(top >= z)) top = z
      })
      return top
    },
    has: (x, y, z, reach) => cellsNear(x, y, reach, (height, d2) => d2 + (height - z) ** 2 <= reach * reach),
  }
}

/** A mesh {pos, idx} as a product: points spread over its area, distances to its triangles. */
export function meshProduct(mesh, { samples = 4_000_000, seed = 1 } = {}) {
  const points = sampleMesh(mesh, { count: samples, seed }).pos
  if (!points.length) throw new Error('the mesh has no area')
  const grid = buildGrid(points, 0.5)
  return {
    kind: 'mesh',
    count: grid.count,
    sample: () => evenly(grid),
    forEach(visit) {
      for (let j = 0; j < 3 * grid.count; j += 3) visit(grid.pos[j], grid.pos[j + 1], grid.pos[j + 2])
    },
    distances(places) {
      const { distance } = cloudToMeshDistance({ pos: places }, mesh, { signed: false, maxDistance: MISSING_REACH })
      return Float64Array.from(distance)
    },
    topNear: null,
    has: (x, y, z, reach) => hasWithin(grid, x, y, z, reach),
  }
}

/**
 * Places of the scan's top surface, spread evenly: the highest point of each square of half a
 * cell, moved onto the plane there where there is one. → packed xyz, each place's class and
 * the upright part of its plane's normal (1 where there is none)
 */
export function scanPlaces(surface, { masked, count, seed }) {
  const { grid, cls } = surface
  const { pos, start, nx, cell, x0, y0 } = grid
  const squares = []
  for (let k = 0; k + 1 < start.length; k++) {
    const top = [-1, -1, -1, -1]
    for (let j = start[k]; j < start[k + 1]; j++) {
      const s =
        (pos[3 * j] - x0 - (k % nx) * cell >= cell / 2 ? 1 : 0) +
        (pos[3 * j + 1] - y0 - Math.floor(k / nx) * cell >= cell / 2 ? 2 : 0)
      if (top[s] < 0 || pos[3 * j + 2] > pos[3 * top[s] + 2]) top[s] = j
    }
    for (const j of top) if (j >= 0 && masked(pos[3 * j], pos[3 * j + 1])) squares.push(j)
  }
  const rand = seededRandom(seed)
  const share = Math.min(1, count / squares.length)
  const distance = createSurface(grid)
  const places = [],
    classes = [],
    normals = []
  for (const j of squares) {
    if (rand() >= share) continue
    const x = pos[3 * j],
      y = pos[3 * j + 1],
      z = pos[3 * j + 2]
    const hit = distance(x, y, z)
    const p = hit.plane
    if (p) places.push(x - hit.d * p.nx, y - hit.d * p.ny, z - hit.d * p.nz)
    else places.push(x, y, z)
    classes.push(cls[cellAt(grid, x, y)])
    normals.push(p ? p.nz : 1)
  }
  return { places: Float64Array.from(places), classes, normals }
}

// The cells of things that stand high above the ground: with points up there, and with
// neighbours that have them too (a wire or the edge of a wall is one cell wide).
function raisedCells(surface, masked) {
  const { grid, ground, top, cls } = surface
  const { nx, ny, cell, x0, y0, pos, start } = grid
  const high = new Uint8Array(nx * ny)
  for (let k = 0; k < nx * ny; k++) {
    if (!(top[k] - ground[k] > RAISED.above)) continue
    let n = 0
    for (let j = start[k]; j < start[k + 1]; j++) if (pos[3 * j + 2] - ground[k] > RAISED.above) n++
    if (n >= RAISED.points) high[k] = 1
  }
  const out = []
  for (let r = 1; r < ny - 1; r++)
    for (let c = 1; c < nx - 1; c++) {
      const k = r * nx + c
      if (!high[k]) continue
      let n = -1
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) n += high[k + j * nx + i]
      const x = x0 + (c + 0.5) * cell,
        y = y0 + (r + 0.5) * cell
      if (n >= RAISED.neighbours && masked(x, y)) out.push({ x, y, z: top[k], cls: cls[k] })
    }
  return out
}

const percent = (n, of) => (of ? (100 * n) / of : null)

function accuracyOf(values, tolerances) {
  const n = values.length
  if (!n) return { points: 0 }
  const signed = Float64Array.from(values).sort()
  const bias = signed[n >> 1]
  const size = Float64Array.from(values, Math.abs).sort()
  const spread = Float64Array.from(values, (v) => Math.abs(v - bias)).sort()
  return {
    points: n,
    signedBias: bias,
    median: size[n >> 1],
    nmad: 1.4826 * spread[n >> 1],
    p95: size[Math.floor(0.95 * (n - 1))],
    accuracyPct: Object.fromEntries(
      tolerances.map((t) => [toleranceName(t), percent(size.filter((v) => v <= t).length, n)]),
    ),
  }
}

function completenessOf(distances, tolerances) {
  const n = distances.length
  if (!n) return { places: 0 }
  return {
    places: n,
    completenessPct: Object.fromEntries(
      tolerances.map((t) => [toleranceName(t), percent(distances.filter((d) => Math.abs(d) <= t).length, n)]),
    ),
    missingPct: percent(distances.filter((d) => Number.isNaN(d)).length, n),
  }
}

// A class's figures, or those of two classes together.
function classFigures(names, test, scan, tolerances) {
  const ids = names.map((n) => CLASS[n])
  const accuracy = accuracyOf(
    ids.flatMap((id) => test[id]),
    tolerances,
  )
  const completeness = completenessOf(
    ids.flatMap((id) => scan[id]),
    tolerances,
  )
  const fScore = Object.fromEntries(
    tolerances.map(toleranceName).map((t) => {
      const a = accuracy.accuracyPct?.[t],
        c = completeness.completenessPct?.[t]
      return [t, a == null || c == null ? null : a + c ? (2 * a * c) / (a + c) : 0]
    }),
  )
  return { ...accuracy, ...completeness, fScore }
}

// The figures of a product under one error taken out of it.
function figures(surface, product, sample, scan, terms, frame, { masked, tolerances }) {
  const { grid, cls, top, raw } = surface
  const { forward, inverse } = errorModel(terms, frame)
  const distance = createSurface(grid)
  const test = CLASSES.map(() => []),
    have = CLASSES.map(() => [])
  let outsideScan = 0,
    scored = 0
  const q = [0, 0, 0]
  for (let i = 0; i < sample.length; i += 3) {
    inverse(sample[i], sample[i + 1], sample[i + 2], q)
    if (!masked(q[0], q[1])) continue
    scored++
    const hit = distance(q[0], q[1], q[2])
    if (!hit) {
      outsideScan++
      continue
    }
    const k = cellAt(grid, q[0], q[1])
    test[k < 0 ? CLASS.other : cls[k]].push(hit.d)
  }

  const places = new Float64Array(scan.places.length)
  for (let i = 0; i < places.length; i += 3)
    places.set(forward(scan.places[i], scan.places[i + 1], scan.places[i + 2], q), i)
  product.distances(places, scan.normals).forEach((d, i) => have[scan.classes[i]].push(d))

  let points = 0,
    noScan = 0
  const above = AIR.above.map(() => 0),
    wrong = AIR.above.map(() => 0)
  let chance = 0
  product.forEach((x, y, z) => {
    inverse(x, y, z, q)
    if (!masked(q[0], q[1])) return
    points++
    // The quick answer: it is not above the points of its own cell by so much, which are all
    // within reach.
    const k = cellAt(grid, q[0], q[1])
    if (k >= 0 && q[2] <= top[k] + AIR.above[0]) return
    let highest = -Infinity
    forNear(grid, q[0], q[1], AIR.reach, (j) => {
      if (grid.pos[3 * j + 2] > highest) highest = grid.pos[3 * j + 2]
    })
    if (highest === -Infinity) {
      noScan++
      return
    }
    if (!(q[2] - highest > AIR.above[0])) return
    const real = rawWithin(raw, q[0], q[1], q[2], AIR.near)
    chance += shareAside(q[0], q[1], (px, py) => rawWithin(raw, px, py, q[2], AIR.near))
    for (let a = 0; a < above.length; a++) {
      if (!(q[2] - highest > AIR.above[a])) continue
      above[a]++
      if (!real) wrong[a]++
    }
  })
  const counted = (name, counts) =>
    Object.fromEntries(
      AIR.above.map((m, a) => [`${name}${m}m`, { points: counts[a], pct: percent(counts[a], points) }]),
    )

  const classes = Object.fromEntries(
    [...CLASSES.map((n) => [n, [n]]), ['smooth', ['flat', 'raised']], ['all', CLASSES]].map(([name, of]) => [
      name,
      classFigures(of, test, have, tolerances),
    ]),
  )
  return {
    classes,
    outsideScanPct: percent(outsideScan, scored),
    air: {
      points,
      noScan,
      // Above the scan's surface, which leaves thin things out, and so a real wire is among them.
      ...counted('above', above),
      // Those with no point of the raw scan near.
      ...counted('false', wrong),
      // How many of those above would have one near if they stood beside where they stand.
      nearByChance: { points: chance, pct: percent(chance, above[0]) },
    },
  }
}

function raisedLacking(surface, product, terms, frame, masked) {
  if (!product.topNear) return { available: false, reason: 'not scored for a mesh' }
  const { forward } = errorModel(terms, frame)
  const count = () => ({ cells: 0, lacking: 0, noData: 0 })
  const all = count()
  const by = Object.fromEntries(CLASSES.map((n) => [n, count()]))
  const p = [0, 0, 0]
  for (const cell of raisedCells(surface, masked)) {
    forward(cell.x, cell.y, cell.z, p)
    const top = product.topNear(p[0], p[1], RAISED.reach)
    for (const c of [all, by[CLASSES[cell.cls]]]) {
      c.cells++
      if (Number.isNaN(top)) c.noData++
      if (!(top >= p[2] - RAISED.above)) c.lacking++
    }
  }
  const told = ({ cells, lacking, noData }) => ({
    cells,
    pct: percent(lacking, cells),
    noDataPct: percent(noData, cells),
  })
  return { ...told(all), classes: Object.fromEntries(Object.entries(by).map(([n, c]) => [n, told(c)])) }
}

// How many of the scan's thin things the product has a point of, and how many it would have if
// they stood beside where they stand (a product that fills the air has any of them).
function thinFigures({ thin }, product, terms, frame, masked) {
  const { forward } = errorModel(terms, frame)
  const counts = KINDS.map(() => ({ places: 0, had: 0, chance: 0 }))
  const p = [0, 0, 0]
  const has = (x, y, z) => {
    forward(x, y, z, p)
    return product.has(p[0], p[1], p[2], AIR.near)
  }
  for (let i = 0; i < thin.kind.length; i++) {
    const [x, y, z] = thin.pos.subarray(3 * i, 3 * i + 3)
    if (!masked(x, y)) continue
    const c = counts[thin.kind[i]]
    c.places++
    if (has(x, y, z)) c.had++
    c.chance += shareAside(x, y, (px, py) => has(px, py, z))
  }
  return Object.fromEntries(
    counts.map(({ places, had, chance }, k) => [
      KINDS[k],
      { places, pct: percent(had, places), byChancePct: percent(chance, places) },
    ]),
  )
}

const DEG = 180 / Math.PI

/** The terms in the words and units of a report. */
export function alignmentReport({ shift, rotation, scale, bend, ...about }, { radius }) {
  return {
    shiftM: { x: shift[0], y: shift[1], z: shift[2], horizontal: Math.hypot(shift[0], shift[1]) },
    yawDeg: rotation[2] * DEG,
    tiltDeg: { aboutX: rotation[0] * DEG, aboutY: rotation[1] * DEG },
    tiltCmPer100m: Math.hypot(rotation[0], rotation[1]) * 1e4,
    scalePct: 100 * scale,
    // The height at the radius, above that at the centre, averaged round the circle.
    bendCm: 50 * (bend[0] + bend[2]),
    bendTermsCm: { xx: 100 * bend[0], xy: 100 * bend[1], yy: 100 * bend[2] },
    radiusM: radius,
    ...about,
  }
}

/** The outline of the scored area, from corners in the frame of the surface's origin. */
export function maskOf(corners) {
  if (!corners) return () => true
  const hull = outline(Float64Array.from(corners.flatMap(([x, y]) => [x, y, 0])))
  return (x, y) => inside(hull, x, y)
}

/**
 * Score `product` against `surface`. `mask`: corners [x, y] (about the surface's origin) of
 * the outline to score inside, or null. `terms`: an error to take out instead of the one
 * found (NONE: none). `stepCell`: the side of the squares of `steps`.
 */
export function scoreSurface(surface, product, { mask = null, terms = null, log = () => {}, ...options } = {}) {
  const { tolerances, samples, alignSamples, seed, stepCell } = { ...DEFAULTS, ...options }
  const masked = maskOf(mask)
  const scan = scanPlaces(surface, { masked, count: samples, seed })
  if (!scan.classes.length) throw new Error('the scan has no point inside the scored area')
  // The frame of the alignment is the scan's, the same for every product.
  const centre = [0, 1, 2].map((k) => {
    const values = Float64Array.from({ length: scan.classes.length }, (_, i) => scan.places[3 * i + k]).sort()
    return values[values.length >> 1]
  })
  const from = Float64Array.from({ length: scan.classes.length }, (_, i) =>
    Math.hypot(scan.places[3 * i] - centre[0], scan.places[3 * i + 1] - centre[1]),
  ).sort()
  const frame = { centre, radius: Math.max(1, Math.round(from[Math.floor(0.95 * (from.length - 1))])) }
  log(`${scan.classes.length} places of the scan; spreading the product's points`)
  const sample = every(product.sample(), samples)
  if (!sample.length) throw new Error('the product holds nothing')
  const found = terms ?? alignToSurface(surface, every(sample, alignSamples), frame, { masked, log })
  const opts = { masked, tolerances }
  log('scoring')
  const aligned = figures(surface, product, sample, scan, found, frame, opts)
  log('raised things')
  const lacking = raisedLacking(surface, product, found, frame, masked)
  log('thin things')
  const thinThings = thinFigures(surface, product, found, frame, masked)
  log('steps')
  const steps =
    product.kind === 'dem'
      ? stepFigures(surface, product, errorModel(found, frame).inverse, masked, { cell: stepCell })
      : { available: false, reason: 'scored for a DEM alone' }
  log('scoring without alignment')
  const plain = figures(surface, product, sample, scan, NONE, frame, opts)
  return {
    product: product.kind,
    points: product.count,
    alignment: alignmentReport(found, frame),
    ...aligned,
    raisedLacking: lacking,
    thinThings,
    steps,
    unaligned: { smooth: plain.classes.smooth, air: plain.air },
  }
}
