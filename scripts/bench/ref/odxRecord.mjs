// The pure parts of the ODX reference runner (odx.mjs, odxRun.mjs): the options of a task, the
// stages from the lines of the program's log, the run record, and the cameras export made from
// the program's shots file. ODX is used as a black box: all of this reads what it prints and
// writes.

import proj4 from 'proj4'
import { machineReadings, SCHEMA, stagesOf, outcomeOf } from '../campaign/records.mjs'
import { crsDefinition } from '../score/lib/frames.mjs'

export const PHOTO_PATTERN = '\\.([jJ][pP][eE]?[gG]|[tT][iI][fF][fF]?|[pP][nN][gG])$'

/** The cell sizes (cm) of a WebSfM run's DEM and orthophoto, from its result file. */
export function cellsOfRun(run) {
  const cm = (stage) => {
    const gsd = run?.stages?.[stage]?.gsd
    return Number.isFinite(gsd) && gsd > 0 ? Math.round(gsd * 100 * 1e4) / 1e4 : null
  }
  return { orthoCm: cm('ortho'), demCm: cm('dem') }
}

/** What the record keeps of the WebSfM run beside it: its commit and the sizes of its products. */
export const referenceOf = (run) => ({
  commit: run.commit?.sha ?? null,
  faces: run.stages?.mesh?.triangles ?? null,
  points: run.stages?.dense?.points ?? null,
})

/**
 * The options of the task: the program's defaults but for these. `threads` is what the program
 * is told to use; which CPUs it may run on is the container's matter.
 */
export function taskOptions({ orthoCm, demCm, threads, gpu }) {
  if (!(orthoCm > 0 && demCm > 0)) throw new Error('the cell sizes of the orthophoto and the DEM are needed')
  return [
    { name: 'dsm', value: true },
    { name: 'orthophoto-resolution', value: orthoCm },
    { name: 'dem-resolution', value: demCm },
    { name: 'max-concurrency', value: threads },
    ...(gpu ? [] : [{ name: 'no-gpu', value: true }]),
  ]
}

// The bytes the data folder of a run needs for each byte of its photos: a margin over the runs
// that were measured (18 and 19).
const DISK_FACTOR = 25

/** Why the disk has no room for a run beside what must stay free, or null. */
export function diskShortage({ free, photoBytes, keepFree }) {
  const needed = DISK_FACTOR * photoBytes
  if (free - needed >= keepFree) return null
  const gb = (bytes) => `${Math.round(bytes / 1e9)} GB`
  return `the disk has ${gb(free)} free: a run needs about ${gb(needed)}, and ${gb(keepFree)} must stay free`
}

/** "16g" → bytes, in Docker's units. */
export function parseBytes(text) {
  const m = /^(\d+(?:\.\d+)?)([bkmg])?$/i.exec(String(text))
  if (!m) throw new Error(`not a size: ${text}`)
  return Math.round(Number(m[1]) * 1024 ** 'bkmg'.indexOf((m[2] ?? 'b').toLowerCase()))
}

// eslint-disable-next-line no-control-regex
const COLOUR = /\u001b\[[\d;]*m/g

/**
 * The program's stages from its log lines, named as it prints them ("Running <name> stage",
 * "Finished <name> stage"). A stage that did not finish ends with the last line and is not ok.
 * @param {{ t: number, line: string }[]} lines each with the time it was read
 */
export function stagesFromLog(lines) {
  const stages = []
  for (const { t, line } of lines) {
    const m = /\b(Running|Finished) (\w+) stage\b/.exec(line.replace(COLOUR, ''))
    if (!m) continue
    const [, what, name] = m
    if (what === 'Running') stages.push({ name, startEpochMs: t, endEpochMs: null, ok: false })
    else {
      const open = stages.findLast((s) => s.name === name && !s.ok)
      if (open) Object.assign(open, { endEpochMs: t, ok: true })
    }
  }
  const last = lines.at(-1)?.t
  return stages.map((s) => ({ ...s, endEpochMs: s.endEpochMs ?? last }))
}

// How far a raster's cell may be from the one asked for: the program takes the resolution as
// a wish, which it caps by its estimate of what the photos resolve.
const CELL_TOLERANCE = 0.005

/** Why the rasters of a run do not have the cells that were asked for: empty when they do. */
export function cellReasons(products, { orthoCellCm, demCellCm }) {
  const reasons = []
  for (const [key, what, asked] of [
    ['orthophoto', 'orthophoto', orthoCellCm],
    ['dsm', 'DEM', demCellCm],
  ]) {
    const raster = products?.[key]
    if (!raster) {
      reasons.push(`there is no ${what}`)
      continue
    }
    const sizes = [raster.cellCm, raster.cellHeightCm].filter((v) => v != null)
    const off = Math.max(...sizes.map((v) => Math.abs(v / asked - 1)))
    if (!(off <= CELL_TOLERANCE))
      reasons.push(
        `the cell of the ${what} is ${sizes.map((v) => v.toFixed(4)).join(' x ')} cm, not the ${asked} cm ` +
          `asked for (${(100 * off).toFixed(1)} % off)`,
      )
  }
  return reasons
}

// Why a run that went on to its end does not count, as in a campaign; null when it does.
function noiseIn({ facts, machine, samples }) {
  const timed = facts.mode === 'time'
  if (!samples.length) return 'the sampler gave no readings'
  if (machine.gpuThrottled) return 'thermal throttling of the GPU'
  if (!timed) return null
  if (machine.gpuThrottled == null) return 'whether the GPU slowed down for heat cannot be read'
  if (machine.gpuClockHeld == null) return 'the clock of the GPU cannot be read'
  if (!machine.gpuClockHeld)
    return (
      `the GPU ran at another clock than ${facts.environment.gpuClockMHz} MHz while it worked ` +
      `(${machine.gpuClockSeenMHz.min} to ${machine.gpuClockSeenMHz.max} MHz)`
    )
  if (Date.parse(facts.finishedAt) > facts.nightEndMs) return 'ended after the morning limit'
  return null
}

/**
 * The run record, in the shape of the bench's (../campaign/records.mjs) as far as it fits.
 * @param {object} o
 * @param {object} o.facts what odxRun.mjs knows of the run (its run-state.json)
 * @param {{ t: number, line: string }[]} o.log
 * @param {object[]} o.samples the sampler's lines
 * @param {Record<string, number>} [o.reported] the program's own stage seconds (benchmark.txt)
 */
export function recordOf({ facts, log, samples, reported = {} }) {
  const spans = stagesFromLog(log)
  const wall = spans.length ? (spans.at(-1).endEpochMs - spans[0].startEpochMs) / 1000 : null
  // A stage whose two lines came in one reading of the log has no measured time: it is what
  // the program says, or not known, and what it used is not known.
  const stageOf = ({ name, ok, startEpochMs, endEpochMs }) => {
    if (endEpochMs === startEpochMs) {
      const seconds = reported[name] ?? null
      return { ok, seconds, engineSeconds: seconds }
    }
    return {
      ok,
      startEpochMs,
      endEpochMs,
      engineSeconds: (endEpochMs - startEpochMs) / 1000,
      engineSpans: [{ startEpochMs, endEpochMs }],
    }
  }
  const { stages, total } = stagesOf(
    { totalSeconds: wall || null, stages: Object.fromEntries(spans.map((s) => [s.name, stageOf(s)])) },
    samples,
  )
  for (const [name, stage] of Object.entries(stages)) stage.reportedSeconds = reported[name] ?? null

  const oomKills = samples.reduce((n, s) => Math.max(n, s.oomKills ?? 0), 0)
  const completed = facts.completed && spans.length > 0 && spans.every((s) => s.ok)
  const tail = log
    .slice(-8)
    .map((l) => l.line.replace(COLOUR, ''))
    .join('\n')
  const why = oomKills ? `out of memory: ${oomKills} processes killed` : (facts.error ?? tail)
  let { state, reason } = outcomeOf({
    exit: completed ? 0 : 1,
    result: completed ? { stages: {} } : null,
    logTail: completed ? '' : why,
  })
  const machine = machineReadings(samples, facts.environment.gpuClockMHz ?? null)
  const noise = completed ? noiseIn({ facts, machine, samples }) : null
  if (noise) [state, reason] = ['rejected-noise', noise]

  const products = facts.products ?? null
  const reasons = completed ? cellReasons(products, facts.environment) : []
  return {
    schema: SCHEMA,
    campaign: null,
    pair: null,
    side: null,
    order: null,
    proof: 'baseline',
    mode: facts.mode,
    engine: 'odx',
    folder: facts.folder ?? null,
    startedAt: facts.startedAt ?? null,
    finishedAt: facts.finishedAt ?? null,
    build: facts.build,
    dataset: facts.dataset,
    input: null,
    environment: { ...facts.environment, ...machine },
    options: facts.options,
    server: facts.server,
    stages,
    total,
    // What the times were spent on: they compare only beside these.
    counts: {
      faces: products?.texturedModel?.faces ?? null,
      orthoMeshFaces: products?.orthoMesh?.faces ?? null,
      points: products?.cloud?.points ?? null,
      registered: products?.shots?.registered ?? null,
    },
    quality: null,
    products,
    // Whether it may stand beside the WebSfM run; not known of a run that did not end well.
    comparable: completed ? !reasons.length : null,
    notComparable: reasons.join('; ') || null,
    result: { state, reason, oomKills: samples.length ? oomKills : null },
  }
}

// ── the cameras export the scorers read ──

/** The rotation matrix of an angle-axis vector. */
export function rotationOf([x, y, z]) {
  const a = Math.hypot(x, y, z)
  if (a < 1e-12)
    return [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
  const [i, j, k] = [x / a, y / a, z / a]
  const [c, s, v] = [Math.cos(a), Math.sin(a), 1 - Math.cos(a)]
  return [
    [c + i * i * v, i * j * v - k * s, i * k * v + j * s],
    [j * i * v + k * s, c + j * j * v, j * k * v - i * s],
    [k * i * v - j * s, k * j * v + i * s, c + k * k * v],
  ]
}

/**
 * The program's shots.geojson → the bench's cameras export (../score/README.md ▸ Inputs): the
 * model frame is the CRS of the rasters less a whole-metre origin. The centres are those of
 * the file's WGS 84 points, the rotations its angle-axis vectors (world to camera).
 * @param {object} shots the parsed GeoJSON
 * @param {{ crs: string, positionsInSolve: string }} about
 */
export function camerasExport(shots, { crs, positionsInSolve }) {
  const toCrs = proj4(crsDefinition('EPSG:4326'), crsDefinition(crs))
  const centres = shots.features.map(({ geometry, properties }) => {
    const [lon, lat, h] = geometry.coordinates
    return { properties, C: [...toCrs.forward([lon, lat]), h] }
  })
  if (!centres.length) throw new Error('the shots file has no camera')
  const origin = centres[0].C.map(Math.round)
  const cameras = Object.fromEntries(
    centres.map(({ properties, C }) => {
      const R = rotationOf(properties.rotation)
      const local = C.map((v, i) => v - origin[i])
      const t = R.map((row) => -(row[0] * local[0] + row[1] * local[1] + row[2] * local[2]))
      return [properties.filename, { R, t }]
    }),
  )
  const identity = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  return {
    positionsInSolve,
    georef: { crs, method: 'positions', verticalDatum: 'unknown', sim: { scale: 1, R: identity, t: origin } },
    cameras,
  }
}
