// Photos left out of one or two runs, predicted by them: each photo is ortho-rectified on a
// run's DEM and compared with that run's orthophoto.
//
// The photo's pose comes from a reference run that had every photo, brought into each run's
// frame by the similarity over the cameras both have, with the reference's lens. Nothing is
// refined before the score. `refined` is a diagnostic only: the shift left after the pose
// is fitted to the block matches themselves, so what a wrong pose explains can be told from
// what the products explain.
//
// So that A and B can be compared, everything that is measured is fixed outside them:
//   the grid     cells of one size (--cell, else those of the reference run's orthophoto) at
//                whole multiples in the CRS; both products are read on it;
//   the blocks   those of the photo that either run sees, chosen by the seed. A run that has
//                nothing for one, or a poor match, has a smaller share (matchedPct);
//   the cells    a cell that either run leaves out is left out of both before a block is
//                matched, so a run cannot drop its own errors; shift and colour are over the
//                blocks and cells that both have. How much each leaves out counts too (keptPct);
//   the colour   photo = gain × orthophoto + offset, so the difference is in the photo's own
//                values and an orthophoto with less contrast gains nothing.
// A run leaves out, and counts, a cell that its DEM hides from the camera (hiddenPct), one
// beside a step of the DEM that the view angle turns into a shift (besideStepPct) and one with
// no height (noHeightPct). The shift is that of the photo's content from the orthophoto's.
//
// The blocks are scored in two groups by the angle of the view to each from the vertical:
// `steep`, up to 30 degrees, carries the limit and `comparable`; `oblique` is reported apart,
// because an error of the height there moves the prediction by more than its own size.
//
// Which photos to leave out (seeded; the variants never leave a photo out twice):
//   node scripts/bench/score/leftout.mjs --plan --photos <dir> [--share 0.05] [--variants 8] [--seed 1] --out plan.json
// The score of one run, or of two:
//   node scripts/bench/score/leftout.mjs (--a-run <out.json> | --a-cameras <cameras.json>) --a-dem <tif> --a-ortho <tif>
//     [(--b-run <out.json> | --b-cameras <cameras.json>) --b-dem <tif> --b-ortho <tif>]
//     (--reference-run <out.json> | --reference-cameras <cameras.json>) [--cell <m>] --photos <dir>
//     (--left-out a.jpg,b.jpg | --plan-file plan.json --variant v1)
//     [--block 64] [--search 16] [--blocks 100] [--seed 1] [--out x.json]
// Two runs are compared in one call only: the blocks of a run scored alone are its own.

import { join } from 'node:path'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { applySimilarity, fitSimilarity } from '../../../src/core/products/georef.js'
import { stem } from '../ref/ref-score.mjs'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { blockMargin, comparison, matchBlock, matchedAlone, seededPick, shiftSummary } from './lib/blockShift.mjs'
import { cameraOfReference, inFrame, refinePose, sightOver } from './lib/camera.mjs'
import { between, crsFrame, enuFrame } from './lib/frames.mjs'
import { leastSquares } from './lib/geometry.mjs'
import { decodePhoto, photoNames } from './lib/image.mjs'
import { byStem, fileSha256, lensOf, productFrame, readCameras, readJson, readRun, wholePoses } from './lib/inputs.mjs'
import { openGeoTiff, resample, sampleAt } from './lib/raster.mjs'
import { summary } from './lib/stats.mjs'

// A block is matched while the camera sees at least this share of its cells.
const MIN_VISIBLE = 0.75
// The groups of blocks by the greatest angle of the view from the vertical, degrees.
const GROUPS = { steep: 30, oblique: 90 }
// Why a run leaves a cell out.
const LEFT_OUT = ['noHeight', 'hidden', 'besideStep']
// A photo with fewer blocks of a group than this says nothing about its run there.
const MIN_BLOCKS = 3

const hash = (text) => [...text].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0, 0x811c9dc5)

/** The variants: disjoint seeded sets of round(share × n) photos (at least one). */
export function planLeftOut(names, { share = 0.05, variants = 8, seed = 1 } = {}) {
  const size = Math.max(1, Math.round(share * names.length))
  if (size * variants > names.length)
    throw new Error(`${variants} variants of ${size} need ${size * variants} photos, there are ${names.length}`)
  const rand = seededRandom(seed)
  const order = [...names].sort()
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return {
    seed,
    share,
    variants: Array.from({ length: variants }, (_, k) => ({
      name: `v${k + 1}`,
      exclude: order.slice(k * size, (k + 1) * size).sort(),
    })),
  }
}

/** For each band the line photo = gain × orthophoto + offset over [ortho, photo] pairs, and what it leaves. */
function colourFit(bands) {
  const fits = bands.map((pairs) => {
    const fit = leastSquares(
      pairs.map(([o]) => [o, 1]),
      pairs.map(([, p]) => p),
    )
    return fit ?? [0, pairs.reduce((s, [, p]) => s + p, 0) / pairs.length]
  })
  const difference = bands[0].map(
    (_, i) => bands.reduce((s, pairs, b) => s + Math.abs(pairs[i][1] - fits[b][0] * pairs[i][0] - fits[b][1]), 0) / 3,
  )
  return { gain: fits.map((f) => f[0]), offset: fits.map((f) => f[1]), difference }
}

/** The least, the greatest and their distance for each band, over the photos. */
function spread(perPhoto) {
  const bands = [0, 1, 2].map((b) => perPhoto.map((p) => p[b]))
  const min = bands.map((v) => Math.min(...v)),
    max = bands.map((v) => Math.max(...v))
  return { min, max, spread: max.map((v, b) => v - min[b]) }
}

const luma = (bands) => bands[0].map((_, i) => 0.299 * bands[0][i] + 0.587 * bands[1][i] + 0.114 * bands[2][i])

/**
 * The fixed grid over the products of every run: cells of `cell` metres, whose blocks lie at
 * whole multiples of the block in the CRS, and each run's height at each block's middle (its
 * own, else another run's, else its median: a block with no DEM is still one to answer for).
 */
async function fixedGrid(runs, cell, size) {
  const step = size * cell
  const rasters = runs.flatMap((r) => [r.dem, r.ortho])
  const [west, south] = [
    Math.floor(Math.min(...rasters.map((r) => r.x0)) / step),
    Math.floor(Math.min(...rasters.map((r) => r.y0 - r.height * r.dy)) / step),
  ]
  const [east, north] = [
    Math.ceil(Math.max(...rasters.map((r) => r.x0 + r.width * r.dx)) / step),
    Math.ceil(Math.max(...rasters.map((r) => r.y0)) / step),
  ]
  const grid = { x0: west * step, y0: north * step, dx: cell, dy: cell }
  const columns = east - west,
    rows = north - south
  // One cell a block, its centre that of the block's middle cell.
  const toMiddle = ((size >> 1) + 0.5) * cell - step / 2
  const middles = { x0: grid.x0 + toMiddle, y0: grid.y0 - toMiddle, dx: step, dy: step }
  const heights = []
  for (const { dem } of runs) {
    const z = new Float32Array(columns * rows)
    for (let row = 0; row < rows; row++)
      z.set(await resample(dem, middles, 0, row, columns, 1, { channel: 0, kind: 'bilinear' }), row * columns)
    heights.push(z)
  }
  const medians = heights.map((z, i) => {
    const known = z.filter((v) => !Number.isNaN(v))
    if (!known.length) throw new Error(`the DEM of run ${runs[i].name} has no height at any block`)
    return summary(known).p50
  })
  const lattice = Array.from({ length: columns * rows }, (_, i) => {
    const known = heights.map((z) => z[i])
    const other = known.find((v) => !Number.isNaN(v))
    return {
      col: size * (i % columns),
      row: size * Math.floor(i / columns),
      z: known.map((v, k) => (Number.isNaN(v) ? (other ?? medians[k]) : v)),
    }
  })
  return { grid, lattice }
}

/** The run's orthophoto on a block of the grid, 3 bands: finer cells are averaged. */
async function orthoBlock(ortho, grid, col, row, size) {
  const k = Math.max(1, Math.round(grid.dx / ortho.dx))
  const fine = { ...grid, dx: grid.dx / k, dy: grid.dy / k }
  const bands = []
  for (let b = 0; b < 3; b++) {
    if (b >= ortho.channels) {
      bands.push(bands[0])
      continue
    }
    const v = await resample(ortho, fine, k * col, k * row, k * size, k * size, { channel: b })
    const out = new Float32Array(size * size)
    for (let i = 0; i < v.length; i++)
      out[Math.floor(i / (k * size) / k) * size + Math.floor((i % (k * size)) / k)] += v[i] / (k * k)
    bands.push(out)
  }
  return bands
}

/** One photo in every run, on the same blocks. → one score a run, with what the totals need. */
async function scorePhoto({ photo, runs, grid, lattice, size, search, blocks, seed }) {
  const margin = blockMargin(search),
    m = size + 2 * margin
  const planes = [0, 1, 2].map((b) => {
    const out = new Float32Array(photo.width * photo.height)
    for (let i = 0; i < out.length; i++) out[i] = photo.data[3 * i + b]
    return out
  })
  const centre = (col, row) => [grid.x0 + (col + 0.5) * grid.dx, grid.y0 - (row + 0.5) * grid.dy]
  const corners = [-margin, size + margin]
  const seen = lattice.filter(({ col, row, z }) =>
    runs.some(({ camera }, k) =>
      corners.every((i) => corners.every((j) => inFrame(camera.project([...centre(col + i, row + j), z[k]]), photo))),
    ),
  )
  // The group of a block is one for every run, whichever comes first: by the mean angle.
  const groupOf = ({ col, row, z }) => {
    const [E, N] = centre(col + (size >> 1), row + (size >> 1))
    const angles = runs.map(({ camera: { centre: eye } }, k) =>
      Math.atan2(Math.hypot(eye[0] - E, eye[1] - N), eye[2] - z[k]),
    )
    const angle = (angles.reduce((s, a) => s + a, 0) / runs.length / Math.PI) * 180
    return Object.keys(GROUPS).find((g) => angle <= GROUPS[g]) ?? 'oblique'
  }
  const grouped = seen.map((block) => ({ ...block, group: groupOf(block) }))
  const picked = Object.keys(GROUPS).flatMap((g) =>
    seededPick(
      grouped.filter((b) => b.group === g),
      blocks,
      seed,
    ),
  )
  const extent = {
    c0: Math.min(...picked.map((b) => b.col)) - margin,
    c1: Math.max(...picked.map((b) => b.col)) + size + margin,
    r0: Math.min(...picked.map((b) => b.row)) - margin,
    r1: Math.max(...picked.map((b) => b.row)) + size + margin,
  }

  // What a run predicts of a block's window, empty where it leaves a cell out, and why.
  async function predict({ camera, ortho, sight }, { col, row }) {
    const count = { cells: 0, ...Object.fromEntries(LEFT_OUT.map((why) => [why, 0])) }
    const predicted = [0, 1, 2].map(() => new Float32Array(m * m).fill(NaN))
    let unseen = 0
    for (let j = 0; j < m; j++)
      for (let i = 0; i < m; i++) {
        const c = col - margin + i,
          r = row - margin + j,
          z = sight.height(c, r)
        const own = i >= margin && j >= margin && i < margin + size && j < margin + size
        let why = 'noHeight',
          p = null
        if (!Number.isNaN(z)) {
          p = camera.project([...centre(c, r), z])
          if (!inFrame(p, photo)) continue
          const eye = camera.eyeAt(p)
          why = sight.hidden(c, r, z, eye) ? 'hidden' : sight.besideStep(c, r, z, eye) ? 'besideStep' : null
          if (why) unseen++
        }
        if (own) {
          count.cells++
          if (why) count[why]++
        }
        if (why) continue
        for (let b = 0; b < 3; b++)
          predicted[b][j * m + i] = sampleAt(planes[b], photo.width, photo.height, p[0], p[1], 'cubic')
      }
    return { count, predicted, unseen, bands: await orthoBlock(ortho, grid, col, row, size) }
  }

  const match = ({ bands, predicted, unseen }) => {
    const d = matchBlock(luma(bands), luma(predicted), size, search, { minStd: 3, minShare: MIN_VISIBLE })
    return d.why === 'noData' && unseen > (1 - MIN_VISIBLE) * m * m ? { why: 'hidden' } : d
  }

  // For the diagnostic: the ground at the block's middle and where the photo shows it.
  const matchOnGround = ({ camera, sight }, { col, row }, d) => {
    const mid = [col + (size >> 1), row + (size >> 1)]
    const [E, N] = centre(...mid),
      z = sight.height(...mid)
    const at = camera.project([E, N, z]),
      seen = camera.project([E + d.dx * grid.dx, N - d.dy * grid.dy, z]),
      east = camera.project([E + grid.dx, N, z]),
      south = camera.project([E, N - grid.dy, z])
    return at && seen && east && south ? { ground: [E, N, z], at, seen, east, south } : null
  }

  // One block in every run, on the cells that no run leaves out. With too few of them it is no
  // part of the figures (`apart`), and each run is tried on its own cells for its share alone,
  // so that the one that leaves them out has the smaller one.
  async function blockOf(block) {
    const views = []
    for (const run of runs) views.push(await predict(run, block))
    const kept = views[0].predicted[0].map((_, i) => (views.every((v) => !Number.isNaN(v.predicted[0][i])) ? 1 : 0))
    const apart = kept.reduce((s, v) => s + v, 0) < MIN_VISIBLE * m * m
    if (!apart)
      for (const v of views) for (const band of v.predicted) for (let i = 0; i < m * m; i++) if (!kept[i]) band[i] = NaN
    return views.map((view, k) => {
      const d = match(view)
      if (d.why || apart) return { count: view.count, why: d.why, apart }
      return {
        count: view.count,
        shift: d,
        match: matchOnGround(runs[k], block, d),
        // The prediction as it is, with no shift taken out, against the orthophoto.
        pixels: view.bands.map((o, b) =>
          Array.from(o, (v, i) => [
            v,
            view.predicted[b][(Math.floor(i / size) + margin) * m + (i % size) + margin],
          ]).filter(([, p]) => !Number.isNaN(p)),
        ),
      }
    })
  }

  for (const run of runs) run.sight = picked.length ? await sightOver(run.dem, grid, extent, run.camera.centre) : null
  // Block → one result a run.
  const found = []
  for (const block of picked) found.push(await blockOf(block))

  // One group: its blocks → one score a run, and which run matches which block.
  const groupScores = (blocks) => {
    const used = runs.map((_, k) => blocks.filter((b) => !b[k].why).length)
    const dropped = used.map((n) => n < MIN_BLOCKS)
    const common = blocks.filter((b) => b.every((r) => r.shift))
    const compared = common.length >= MIN_BLOCKS && !dropped.some(Boolean)
    const scores = runs.map(({ camera }, k) => {
      const rejected = { noData: 0, hidden: 0, flat: 0, weak: 0, atLimit: 0, diverged: 0 },
        count = {}
      for (const { [k]: r } of blocks) {
        if (r.why) rejected[r.why]++
        for (const key of Object.keys(r.count)) count[key] = (count[key] ?? 0) + r.count[key]
      }
      const score = {
        blocks: { sampled: blocks.length, used: used[k], rejected },
        matchedPct: dropped[k] ? 0 : (100 * used[k]) / blocks.length,
        dropped: dropped[k],
      }
      if (!compared) return { score, count, shifts: [], difference: [] }
      const ours = common.map((b) => b[k])
      const shifts = ours.map((r) => r.shift)
      const { gain, offset, difference } = colourFit([0, 1, 2].map((b) => ours.flatMap((r) => r.pixels[b])))
      return {
        score: {
          ...score,
          shift: { cells: shiftSummary(shifts) },
          colour: { ...summary(difference), gain, offset },
          refined: refinePose(camera, ours.map((r) => r.match).filter(Boolean)),
        },
        count,
        shifts,
        difference,
      }
    })
    const matched = blocks.map((b) => Object.fromEntries(runs.map(({ name }, k) => [name, !dropped[k] && !b[k].why])))
    return { scores, matched }
  }
  // A photo with too few blocks of a group says nothing about it, and is listed there. One with
  // too few in every group shows next to nothing of the products: it counts as dropped in each.
  const groups = Object.keys(GROUPS).map((g) => [g, found.filter((_, i) => picked[i].group === g)])
  const nothing = groups.every(([, blocks]) => blocks.length < MIN_BLOCKS)
  return Object.fromEntries(
    groups.map(([g, blocks]) => {
      const tooFew = blocks.length < MIN_BLOCKS
      return [g, { tooFew, ...(tooFew && !nothing ? {} : groupScores(blocks)) }]
    }),
  )
}

// The similarity from the reference's frame into the run's, over the cameras of both.
function alignment(run, reference, leftOut) {
  const common = [...run.cameras.keys()].filter((n) => reference.cameras.has(n) && !leftOut.includes(n)).sort()
  const sim = fitSimilarity(common.map((n) => ({ src: reference.cameras.get(n).C, dst: run.cameras.get(n).C })))
  if (!sim)
    throw new Error(`run ${run.name} and the reference share only ${common.length} cameras: no similarity (3 needed)`)
  const fit = summary(
    common.map((n) =>
      Math.hypot(...applySimilarity(sim, reference.cameras.get(n).C).map((v, i) => v - run.cameras.get(n).C[i])),
    ),
  )
  return { sim, commonCameras: common.length, medianRunUnits: fit.p50 }
}

const scaled = (summary, by) => Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, v * by]))

/**
 * @param {object} input
 *   runs: name → {cameras: Map stem → {C}, frame: {crs, toCrs, toModel}, dem, ortho}, rasters in frame.crs
 *   reference: {cameras: Map stem → {R, t, C, lens or K and dist}}
 *   cell: the cell of the fixed grid, metres
 *   leftOut: stems; loadPhoto(stem) → {width, height, data}
 */
export async function leftOutScore({
  runs,
  reference,
  leftOut,
  cell,
  loadPhoto,
  size = 64,
  search = 16,
  blocks = 100,
  seed = 1,
  allowUsed = false,
}) {
  if (!leftOut.length) throw new Error('no photo is left out')
  if (!(cell > 0)) throw new Error('the grid has no cell size')
  const list = Object.entries(runs).map(([name, run]) => ({ name, ...run }))
  const { crs } = list[0].frame
  for (const run of list) {
    if (run.frame.crs !== crs) throw new Error(`the runs are in ${crs} and ${run.frame.crs}`)
    for (const raster of [run.dem, run.ortho])
      if (raster.crs && crs && raster.crs !== crs)
        throw new Error(`a product of run ${run.name} is in ${raster.crs}, its frame in ${crs}`)
  }
  for (const name of leftOut) {
    if (!reference.cameras.has(name)) throw new Error(`the reference has no camera for "${name}"`)
    for (const run of list)
      if (!allowUsed && run.cameras.has(name))
        throw new Error(`"${name}" is in the model of run ${run.name}: it was not left out`)
  }
  const aligned = list.map((run) => alignment(run, reference, leftOut))
  const { grid, lattice } = await fixedGrid(list, cell, size)

  // group → [{ name, tooFew, scores?: one a run, matched?: block → run → whether }]
  const photos = Object.fromEntries(Object.keys(GROUPS).map((g) => [g, []]))
  for (const name of [...leftOut].sort()) {
    const camera = reference.cameras.get(name),
      lens = lensOf(camera, name)
    const groups = await scorePhoto({
      photo: await loadPhoto(name),
      runs: list.map((run, k) => ({ ...run, camera: cameraOfReference(camera, lens, aligned[k].sim, run.frame) })),
      grid,
      lattice,
      size,
      search,
      blocks,
      seed: (seed ^ hash(name)) >>> 0,
    })
    for (const [g, group] of Object.entries(groups)) photos[g].push({ name, ...group })
  }
  if (!Object.values(photos).some((list) => list.some((p) => p.scores?.[0].score.shift)))
    throw new Error(
      'no left-out photo can be scored: ' +
        list
          .map(
            (r, k) =>
              `${r.name} ${JSON.stringify(Object.values(photos).flatMap((l) => l.map((p) => p.scores?.[k].score.blocks ?? 'too few blocks')))}`,
          )
          .join('; '),
    )
  const results = Object.fromEntries(
    list.map((run, k) => [
      run.name,
      {
        commonCameras: aligned[k].commonCameras,
        alignment: { scale: aligned[k].sim.scale, medianRunUnits: aligned[k].medianRunUnits },
        ...Object.fromEntries(Object.entries(photos).map(([g, scored]) => [g, groupTotal(scored, k, cell)])),
      },
    ]),
  )
  const names = list.map((run) => run.name),
    matched = photos.steep.flatMap((p) => p.matched ?? [])
  const { comparable, reason, smaller } = comparison(
    Object.fromEntries(names.map((name) => [name, { keptPct: results[name].steep.keptPct }])),
    { total: matched.length, only: matchedAlone(names, matched) },
  )
  return {
    cell,
    photos: leftOut.length,
    limit: 'steep',
    ...(comparable == null ? {} : { comparable, reason, smaller }),
    results,
  }
}

/** One group of blocks of one run (the k-th), over the photos that have it. */
function groupTotal(photos, k, cell) {
  const tooFewBlocks = photos.filter((p) => p.tooFew).map((p) => p.name)
  const mine = photos.filter((p) => p.scores).map((p) => ({ name: p.name, ...p.scores[k] }))
  if (!mine.length)
    return { available: false, reason: 'no left-out photo has enough blocks at this angle', tooFewBlocks }
  const sum = (key) => mine.reduce((s, p) => s + (p.count[key] ?? 0), 0)
  const share = (key) => (sum('cells') ? (100 * sum(key)) / sum('cells') : null)
  const compared = mine.filter((p) => p.score.shift)
  const shifts = mine.flatMap((p) => p.shifts)
  const cells = shifts.length ? shiftSummary(shifts) : null
  return {
    // Every photo weighs the same; one that dropped out counts as nothing matched.
    matchedPct: mine.reduce((s, p) => s + p.score.matchedPct, 0) / mine.length,
    dropped: mine.filter((p) => p.score.dropped).map((p) => p.name),
    tooFewBlocks,
    photosCompared: compared.length,
    commonBlocks: shifts.length,
    keptPct: sum('cells') ? 100 - LEFT_OUT.reduce((s, why) => s + share(why), 0) : null,
    ...Object.fromEntries(LEFT_OUT.map((why) => [`${why}Pct`, share(why)])),
    ...(cells
      ? {
          shift: { cells, metres: scaled(cells, cell) },
          colour: {
            ...summary(mine.map((p) => p.difference).flat()),
            gain: spread(compared.map((p) => p.score.colour.gain)),
            offset: spread(compared.map((p) => p.score.colour.offset)),
          },
        }
      : { shift: { available: false, reason: 'no photo has enough blocks that every run matches' } }),
    photos: mine.map((p) => ({ name: p.name, ...p.score })),
  }
}

async function main(v) {
  required(v, 'photos')
  const files = await photoNames(v.photos)
  if (v.plan)
    return planLeftOut(files, {
      share: numberArg(v, 'share', 0.05),
      variants: numberArg(v, 'variants', 8),
      seed: numberArg(v, 'seed', 1),
    })
  const side = async (name, x) => {
    required(v, `${x}-dem`, `${x}-ortho`)
    if (!v[`${x}-run`] === !v[`${x}-cameras`]) throw new Error(`give one of --${x}-run and --${x}-cameras`)
    const products = { dem: await openGeoTiff(v[`${x}-dem`]), ortho: await openGeoTiff(v[`${x}-ortho`]) }
    if (v[`${x}-run`]) {
      const r = await readRun(v[`${x}-run`])
      return [name, { cameras: r.cameras, frame: productFrame(r), ...products }]
    }
    const { cameras, crs, origin } = await readCameras(v[`${x}-cameras`])
    if (!crs) throw new Error(`${v[`${x}-cameras`]} names no CRS`)
    const enu = enuFrame(origin)
    const frame = { crs, toCrs: between(enu, crsFrame(crs)), toModel: between(crsFrame(crs), enu) }
    return [name, { cameras: wholePoses(cameras, v[`${x}-cameras`]), frame, ...products }]
  }
  if (!v['reference-run'] === !v['reference-cameras'])
    throw new Error('give one of --reference-run and --reference-cameras')
  let leftOut = v['left-out']?.split(',')
  if (v['plan-file']) {
    const variant = (await readJson(v['plan-file'])).variants?.find((x) => x.name === v.variant)
    if (!variant) throw new Error(`${v['plan-file']} has no variant "${v.variant}"`)
    leftOut = variant.exclude
  }
  if (!leftOut) throw new Error('give --left-out, or --plan-file with --variant')
  leftOut = leftOut.map((n) => stem(n)).sort()

  const reference = v['reference-run'] ? await readRun(v['reference-run']) : await readCameras(v['reference-cameras'])
  wholePoses(reference.cameras, reference.file ?? v['reference-cameras'])
  const referenceFile = reference.file ?? v['reference-cameras']
  const cell = numberArg(v, 'cell', reference.result?.stages?.ortho?.gsd)
  if (!cell) throw new Error('--cell is required: the reference has no orthophoto to take the cell size from')
  const options = {
    size: numberArg(v, 'block', 64),
    search: numberArg(v, 'search', 16),
    blocks: numberArg(v, 'blocks', 100),
    seed: numberArg(v, 'seed', 1),
  }
  const basis = {
    against: v['reference-run'] ? 'reference' : 'truth',
    referenceSha256: await fileSha256(referenceFile),
    cell,
    ...options,
    leftOut,
  }
  const second = ['run', 'cameras', 'dem', 'ortho'].some((o) => v[`b-${o}`])
  const runs = Object.fromEntries([await side('A', 'a'), ...(second ? [await side('B', 'b')] : [])])
  const byName = byStem(
    files.map((f) => [f, f]),
    v.photos,
  )
  const score = await leftOutScore({
    runs,
    reference,
    leftOut,
    cell,
    async loadPhoto(name) {
      if (!byName.has(name)) throw new Error(`${v.photos} has no photo "${name}"`)
      const photo = await decodePhoto(join(v.photos, byName.get(name)))
      const lens = lensOf(reference.cameras.get(name), name)
      if (photo.width !== lens.width || photo.height !== lens.height)
        throw new Error(
          `${byName.get(name)} is ${photo.width} × ${photo.height}, its lens ${lens.width} × ${lens.height}`,
        )
      return photo
    },
    ...options,
    allowUsed: !!v['allow-used'],
  })
  return { against: basis.against, reference: referenceFile, basis, ...score }
}

runScorer(import.meta.url, {
  usage:
    'leftout.mjs --plan --photos dir | (--a-run out.json | --a-cameras c.json) --a-dem dem.tif --a-ortho ortho.tif ' +
    '[--b-…] (--reference-run out.json | --reference-cameras c.json) [--cell m] --photos dir (--left-out names | ' +
    '--plan-file p.json --variant v1) [--allow-used] [--out x.json]',
  options: [
    'plan!',
    'photos',
    'share',
    'variants',
    'seed',
    ...['a', 'b'].flatMap((x) => ['run', 'cameras', 'dem', 'ortho'].map((o) => `${x}-${o}`)),
    'reference-run',
    'reference-cameras',
    'cell',
    'left-out',
    'plan-file',
    'variant',
    'block',
    'search',
    'blocks',
    'allow-used!',
  ],
  run: main,
})
