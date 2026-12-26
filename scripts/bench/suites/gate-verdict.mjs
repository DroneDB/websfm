// The regression gate's verdict (gate.mjs runs the sets and prints it): each stage of a run
// against the committed baseline. Plain data in, plain data out.
//
// A baseline holds, per set, the hash of the photo list, per stage some numbers with their
// relative tolerances, and the stages' output digests per environment (GPU, driver, Chrome).
// In the environment of the baseline an output must not change at all: the digests must be
// equal. A stage named as changed, and every stage after it, and every stage in another
// environment, is judged by the numbers alone.

import { stageExpectation, wrongBackend } from '../websfm/expectation.js'

/** The judged stages, in the order they run. */
export const STAGES = ['detect', 'match', 'recon', 'depth', 'dense', 'octree', 'dem', 'ortho', 'mesh', 'texture']
/** Stages the app runs by itself, in the background: the bench is not asked for them. */
export const BACKGROUND = ['octree']

// How far a number may move from the baseline, as a share of it, by what it counts. Two
// runs of one build give the same outputs, so none of this is room for noise: it is how much
// a number may move on another GPU, or with an intended change, before somebody has to look.
const EXACT = 0 // photos: not one may be lost
const EXTENT = 0.005 // how much of the scene an output covers
const AMOUNT = 0.01 // how many things a stage found or built
const QUALITY = 0.02 // an error or a sharpness

// The numbers of each stage, either way (`up`: only a rise counts). `optional`: only a set
// with reference cameras has it.
export const RULES = {
  detect: { keypoints: { tol: AMOUNT } },
  match: { accepted: { tol: AMOUNT }, inliers: { tol: AMOUNT } },
  recon: {
    cameras: { tol: EXACT },
    points: { tol: AMOUNT },
    pointsGe3: { tol: AMOUNT },
    reprojMeanPx: { tol: QUALITY },
    off: { tol: EXACT, up: true, optional: true },
    medianError: { tol: 0.25, up: true, optional: true },
  },
  depth: { depthMaps: { tol: EXACT }, depthCoverage: { tol: EXTENT } },
  dense: { points: { tol: AMOUNT } },
  octree: {}, // the dense cloud again, as the viewer reads it: its digest, or that it was built
  dem: { covered: { tol: EXTENT } },
  ortho: { covered: { tol: EXTENT }, sharpness: { tol: QUALITY } },
  mesh: { vertices: { tol: AMOUNT }, triangles: { tol: AMOUNT }, area: { tol: EXTENT } },
  texture: { coverage: { tol: EXTENT } },
}

/**
 * What decides whether two runs can give the same bytes: the GPU's vendor and
 * architecture, its driver and Chrome's major version. Null when one of them is unknown,
 * and then no digest is compared.
 */
export function environmentKey({ adapter, driver, browserVersion }) {
  const chrome = /^(\d+)\./.exec(browserVersion ?? '')?.[1]
  if (!adapter?.vendor || !adapter.architecture || !driver || !chrome) return null
  return `${adapter.vendor} ${adapter.architecture} | driver ${driver} | Chrome ${chrome}`
}

/** A run's JSON (run-bench's <out>.json) as the judge takes it. */
export function runOf(result, { driver, photos }) {
  const stages = {}
  for (const stage of STAGES) {
    const s = result?.stages?.[stage]
    // `ok`: false for a background build that failed.
    if (s && !s.error && s.ok !== false)
      stages[stage] = { digest: s.digest ?? null, backend: s.backend ?? null, metrics: s.metrics ?? {} }
  }
  const config = result?.config ?? {}
  return {
    env: environmentKey({
      adapter: result?.adapter,
      driver: result?.adapter?.vendor === 'nvidia' ? driver : null,
      browserVersion: result?.browserVersion,
    }),
    photos,
    stages,
    error: result ? (result.error ?? null) : { message: 'the run left no result' },
    // The backend each stage must have used, where it has one.
    expect: Object.fromEntries(STAGES.map((st) => [st, stageExpectation(st, config[st], config)?.backend ?? null])),
  }
}

const percent = (v) => `${(100 * v).toFixed(2)} %`
const num = (v) => (Number.isInteger(v) ? v.toLocaleString('en') : String(Number(v.toPrecision(5))))

// Why a number is outside its tolerance, or null.
function outside(name, value, { value: base, tol, up }) {
  if (!Number.isFinite(value)) return `${name} is missing`
  const change = value - base
  if ((up ? change : Math.abs(change)) <= tol * Math.abs(base)) return null
  const by = base ? ` (${change > 0 ? '+' : ''}${percent(change / Math.abs(base))}` : ' ('
  return `${name} ${num(value)}, baseline ${num(base)}${by}, allowed ${up ? '+' : '±'}${percent(tol)})`
}

/**
 * One set's run against its baseline.
 * @param {ReturnType<typeof runOf>} run
 * @param {object | undefined} baseline the set's entry of the baseline file
 * @param {{ stages?: string[], changed?: string | null }} [o] the stages the set runs, and
 * the first stage that is meant to change
 * @returns {{ pass: boolean, lines: { stage: string, pass: boolean, text: string }[],
 *   first: string | null }} a line per stage; `first`: the first stage that fails (or
 * 'photos', 'baseline', 'run' for what is wrong before any stage)
 */
export function judge(run, baseline, { stages = STAGES, changed = null } = {}) {
  if (changed != null && !STAGES.includes(changed))
    throw new Error(`"${changed}" is not a stage (${STAGES.join(', ')})`)
  const lines = []
  const add = (stage, pass, text) => lines.push({ stage, pass, text })
  const done = () => {
    const first = lines.find((l) => !l.pass)?.stage ?? null
    return { pass: first === null, lines, first }
  }
  if (!baseline) {
    add('baseline', false, 'the baseline has no entry for this set (--write-baseline)')
    return done()
  }
  if (run.photos?.sha256 !== baseline.photos.sha256)
    add(
      'photos',
      false,
      `not the baseline's photos: ${run.photos?.count ?? 0} files, baseline ${baseline.photos.count}, or other names or sizes`,
    )
  const recorded = run.env ? baseline.digests?.[run.env]?.stages : null
  const from = changed == null ? STAGES.length : STAGES.indexOf(changed)
  for (const stage of stages) {
    const s = run.stages[stage]
    if (!s) {
      const mine = run.error && (run.error.stage == null || run.error.stage === stage)
      add(stage, false, mine ? `did not finish: ${run.error.message}` : 'did not run')
      continue
    }
    const problems = []
    const wrong = run.expect[stage] && wrongBackend(stage, run.expect[stage], s.backend)
    if (wrong) problems.push(`wrong backend: ${wrong}`)
    const byDigest = !!recorded && STAGES.indexOf(stage) < from
    if (byDigest) {
      if (!s.digest) problems.push('the run has no digest')
      else if (!recorded[stage]) problems.push('the baseline has no digest')
      else if (s.digest !== recorded[stage]) problems.push('digest differs')
    }
    for (const [name, limit] of Object.entries(baseline.metrics[stage] ?? {})) {
      const why = outside(name, s.metrics[name], limit)
      if (why) problems.push(why)
    }
    if (!baseline.metrics[stage]) problems.push('the baseline has no numbers')
    const how = byDigest
      ? 'digest equal'
      : !recorded
        ? 'within tolerance (no digests for this environment)'
        : `within tolerance (changed, digest ${s.digest === recorded[stage] ? 'equal' : 'differs'})`
    add(stage, !problems.length, problems.length ? problems.join('; ') : how)
  }
  // Anything else that ended the run: after the last stage, or in a stage that is not judged.
  if (run.error && lines.every((l) => l.pass)) add('run', false, run.error.message)
  return done()
}

/** The baseline numbers of a run: each rule's value and tolerance. */
function metricsOf(run, stages) {
  return Object.fromEntries(
    stages.map((stage) => [
      stage,
      Object.fromEntries(
        Object.entries(RULES[stage]).flatMap(([name, { optional, ...rule }]) => {
          const value = run.stages[stage]?.metrics[name]
          if (Number.isFinite(value)) return [[name, { value, ...rule }]]
          if (optional) return []
          throw new Error(`no baseline: ${stage} reported no ${name}`)
        }),
      ),
    ]),
  )
}

/**
 * A set's new baseline entry from a run.
 * @param {object | undefined} previous the set's entry now
 * @param {ReturnType<typeof runOf>} run
 * @param {{ commit: string, date: string, stages?: string[], environmentOnly?: boolean }} o
 * `environmentOnly`: keep the numbers and add this environment's digests (the run passed
 * against them); else the numbers are this run's, and the digests of other environments,
 * made by older code, are dropped
 */
export function baselineOf(previous, run, { commit, date, stages = STAGES, environmentOnly = false }) {
  if (run.error) throw new Error(`no baseline: ${run.error.message}`)
  const digests = Object.fromEntries(
    stages.map((stage) => {
      const digest = run.stages[stage]?.digest
      if (!digest) throw new Error(`no baseline: ${stage} has no digest`)
      return [stage, digest]
    }),
  )
  const here = run.env ? { [run.env]: { commit, date, stages: digests } } : {}
  if (environmentOnly) {
    if (!previous || !run.env) throw new Error('adding an environment needs a baseline and a known environment')
    return { ...previous, digests: { ...previous.digests, ...here } }
  }
  return { commit, date, photos: run.photos, metrics: metricsOf(run, stages), digests: here }
}

/** The verdicts of the sets as text, one line per stage, and the closing line. */
export function report(verdicts) {
  const out = []
  const idWidth = Math.max(...verdicts.map((v) => v.id.length))
  for (const { id, lines } of verdicts)
    for (const l of lines)
      out.push(`${id.padEnd(idWidth)}  ${l.stage.padEnd(8)}  ${l.pass ? 'PASS' : 'FAIL'}  ${l.text}`)
  const failed = verdicts.filter((v) => !v.pass)
  out.push(
    failed.length ? `Gate FAILED: ${failed.map((v) => `${v.id} fails first at ${v.first}`).join(', ')}` : 'Gate PASSED',
  )
  return out.join('\n')
}
