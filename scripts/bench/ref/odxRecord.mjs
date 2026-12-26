// The pure parts of the ODX reference runner (odx.mjs): the options of a task, the stages from
// the lines of the program's log, the run record, and the cameras export made from the
// program's shots file. ODX is used as a black box: all of this reads what it prints and writes.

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

/** The options of the task: the program's defaults but for these. */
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

/** "0-3,16" → [0, 1, 2, 3, 16] */
export const cpuList = (text) =>
  text
    .trim()
    .split(',')
    .flatMap((part) => {
      const [a, b = a] = part.split('-').map(Number)
      return Array.from({ length: b - a + 1 }, (_, i) => a + i)
    })

/**
 * The CPUs for a run limited to `threads`: whole physical cores, each with its siblings,
 * in order. Null for no limit.
 * @param {string[]} siblings each CPU's thread_siblings_list, in CPU order
 */
export function cpusetFor(siblings, threads) {
  if (threads >= siblings.length) return null
  const cores = [...new Set(siblings)].map(cpuList)
  return cores
    .flat()
    .slice(0, threads)
    .sort((a, b) => a - b)
    .join(',')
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

/**
 * The run record, in the shape of the bench's (../campaign/records.mjs) as far as it fits.
 * @param {object} o
 * @param {object} o.facts what odx.mjs knows of the run (its run-state.json)
 * @param {{ t: number, line: string }[]} o.log
 * @param {object[]} o.samples the sampler's lines
 * @param {Record<string, number>} [o.reported] the program's own stage seconds (benchmark.txt)
 */
export function recordOf({ facts, log, samples, reported = {} }) {
  const spans = stagesFromLog(log)
  const wall = spans.length ? (spans.at(-1).endEpochMs - spans[0].startEpochMs) / 1000 : null
  const { stages, total } = stagesOf(
    {
      totalSeconds: wall,
      stages: Object.fromEntries(
        spans.map((s) => [
          s.name,
          {
            ok: s.ok,
            startEpochMs: s.startEpochMs,
            endEpochMs: s.endEpochMs,
            engineSeconds: (s.endEpochMs - s.startEpochMs) / 1000,
            engineSpans: [{ startEpochMs: s.startEpochMs, endEpochMs: s.endEpochMs }],
          },
        ]),
      ),
    },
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
  const { state, reason } = outcomeOf({
    exit: completed ? 0 : 1,
    result: completed ? { stages: {} } : null,
    logTail: completed ? '' : why,
  })

  return {
    schema: SCHEMA,
    campaign: null,
    pair: null,
    side: null,
    order: null,
    proof: 'baseline',
    mode: facts.mode,
    engine: 'odx',
    build: facts.build,
    dataset: facts.dataset,
    input: null,
    environment: { ...facts.environment, ...machineReadings(samples) },
    options: facts.options,
    server: facts.server,
    stages,
    total,
    quality: null,
    products: facts.products ?? null,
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
