// The regression gate's verdict (gate.mjs runs the sets and prints it): each stage of a run
// against the committed baseline. Plain data in, plain data out.
//
// A baseline holds, per set, the hash of the photo list, per stage some numbers with their
// tolerances and what the products hold (heights, colours: tests/bench/content.js), and the
// stages' output digests per environment (GPU, driver, Chrome).
// In the environment of the baseline an output must not change at all: the digests must be
// equal. A stage named as changed, and every stage after it, and every stage in another
// environment, is judged by the numbers alone.

import { compareGrids, comparePatches } from '../../../tests/bench/content.js'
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

// How far what a product shows may move. A grid cell is some 16 m of a drone block.
const HEIGHTS = { missing: 0.05 } // and 95 % of the grid within one DEM cell
const COLOURS = { p95: 6, missing: 0.05 } // grey levels of 255, of a grid cell's mean colour
const PLACE = { shift: 0.25, lost: 0.1 } // cells of the orthophoto, the median of its patches

// The numbers of each stage, either way (`up`: only a rise counts), as a share (`tol`) and in
// the number's own unit (`abs`, on top; a function of the stage's numbers). `grid` and
// `patches`: what the product shows, by place. `optional`: only a set with reference cameras,
// or with the photos' GPS positions, has it.
export const RULES = {
  detect: { keypoints: { tol: AMOUNT } },
  match: { accepted: { tol: AMOUNT }, inliers: { tol: AMOUNT } },
  recon: {
    cameras: { tol: EXACT },
    points: { tol: AMOUNT },
    pointsGe3: { tol: AMOUNT },
    reprojMeanPx: { tol: QUALITY },
    positionRms3d: { tol: 0.03, abs: 0.002, up: true, optional: true },
    off: { tol: EXACT, up: true, optional: true },
    medianError: { tol: 0.25, up: true, optional: true },
  },
  depth: { depthMaps: { tol: EXACT }, depthCoverage: { tol: EXTENT } },
  dense: { points: { tol: AMOUNT } },
  octree: { points: { tol: AMOUNT } },
  dem: {
    covered: { tol: EXTENT },
    heightMean: { tol: 0, abs: ({ gsd }) => gsd / 2 },
    heightMad: { tol: QUALITY },
    heights: { grid: ({ gsd }) => ({ p95: gsd, ...HEIGHTS }) },
  },
  ortho: {
    covered: { tol: EXTENT },
    sharpness: { tol: QUALITY },
    colours: { grid: () => COLOURS },
    patches: { patches: () => PLACE },
  },
  mesh: { vertices: { tol: AMOUNT }, triangles: { tol: AMOUNT }, area: { tol: EXTENT } },
  texture: { coverage: { tol: EXTENT }, sharpness: { tol: QUALITY }, colours: { grid: () => COLOURS } },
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
  // Why a stage is no result, by its key: it stopped, or it only reports or logs that it failed.
  const failed = {}
  const fail = (key, why) => (failed[key] = failed[key] ? `${failed[key]}; ${why}` : why)
  for (const [key, s] of Object.entries(result?.stages ?? {}))
    if (s?.error || s?.ok === false) fail(key, `failed: ${s.error?.message ?? s.error ?? 'it says so itself'}`)
  for (const { stage, message } of result?.loggedErrors ?? []) fail(stage ?? 'run', `logged an error: ${message}`)
  for (const stage of STAGES) {
    const s = result?.stages?.[stage]
    if (s && !failed[stage])
      stages[stage] = {
        digest: s.digest ?? null,
        backend: s.backend ?? null,
        metrics: { ...s.metrics, ...s.content },
      }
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
    failed,
    error: result ? (result.error ?? null) : { message: 'the run left no result' },
    // The backend each stage must have used, where it has one.
    expect: Object.fromEntries(STAGES.map((st) => [st, stageExpectation(st, config[st], config)?.backend ?? null])),
  }
}

const percent = (v) => `${(100 * v).toFixed(2)} %`
const num = (v) => (Number.isInteger(v) ? v.toLocaleString('en') : String(Number(v.toPrecision(5))))

// Why a number is outside its tolerance, or null.
function outside(name, value, { value: base, tol = 0, abs = 0, up }) {
  if (!Number.isFinite(value)) return `${name} is missing`
  const change = value - base
  if ((up ? change : Math.abs(change)) <= tol * Math.abs(base) + abs) return null
  const by = base ? ` (${change > 0 ? '+' : ''}${percent(change / Math.abs(base))}` : ' ('
  const allowed = [tol || !abs ? percent(tol) : null, abs ? num(abs) : null].filter(Boolean).join(' and ')
  return `${name} ${num(value)}, baseline ${num(base)}${by}, allowed ${up ? '+' : '±'}${allowed})`
}

// The same for what a product shows by place.
function gridOutside(name, value, { value: base, p95, missing }) {
  if (!value) return `${name} is missing`
  const c = compareGrids(base, value)
  if (c.error) return `${name}: ${c.error}`
  const why = []
  if (c.p95 > p95)
    why.push(
      `95 % of the ${name} grid within ${num(c.p95)}, allowed ${num(p95)} (mean ${c.bias.map((b) => num(b)).join(', ')})`,
    )
  if (c.missing > missing) why.push(`${percent(c.missing)} of the ${name} grid is gone, allowed ${percent(missing)}`)
  return why.join('; ') || null
}
function patchesOutside(name, value, { value: base, shift, lost }) {
  if (!value) return `${name} is missing`
  const c = comparePatches(base, value)
  if (c.error) return `${name}: ${c.error}`
  const why = []
  if (c.shift > shift) why.push(`shifted by ${num(c.shift)} cells, allowed ${num(shift)}`)
  if (c.lost > lost) why.push(`${percent(c.lost)} of the ${name} are not at their place, allowed ${percent(lost)}`)
  return why.join('; ') || null
}
const JUDGES = { grid: gridOutside, patches: patchesOutside }

/**
 * One set's run against its baseline.
 * @param {ReturnType<typeof runOf>} run
 * @param {object | undefined} baseline the set's entry of the baseline file
 * @param {{ stages?: string[], changed?: string | null }} [o] the stages the set runs, and
 * the first stage that is meant to change
 * @returns {{ pass: boolean, lines: { stage: string, pass: boolean, text: string }[],
 *   first: string | null, unknown: string | null }} a line per stage; `first`: the first
 * stage that fails (or 'photos', 'baseline', 'run' for what is wrong before any stage);
 * `unknown`: this environment, when the baseline has no digests for it
 */
export function judge(run, baseline, { stages = STAGES, changed = null } = {}) {
  if (changed != null && !STAGES.includes(changed))
    throw new Error(`"${changed}" is not a stage (${STAGES.join(', ')})`)
  const lines = []
  const recorded = run.env ? baseline?.digests?.[run.env]?.stages : null
  const add = (stage, pass, text) => lines.push({ stage, pass, text })
  const done = () => {
    const first = lines.find((l) => !l.pass)?.stage ?? null
    const unknown = !baseline || recorded ? null : (run.env ?? 'the GPU, its driver or the browser is not known')
    return { pass: first === null, lines, first, unknown }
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
  const from = changed == null ? STAGES.length : STAGES.indexOf(changed)
  for (const stage of stages) {
    const s = run.stages[stage]
    if (!s) {
      const mine = run.error && (run.error.stage == null || run.error.stage === stage)
      add(stage, false, mine ? `did not finish: ${run.error.message}` : (run.failed[stage] ?? 'did not run'))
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
      const why = (JUDGES[limit.kind] ?? outside)(name, s.metrics[name], limit)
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
  // A stage that is not judged (a second octree, one between two stages) must not fail either.
  for (const [key, why] of Object.entries(run.failed)) if (!stages.includes(key)) add('run', false, `${key} ${why}`)
  // Anything else that ended the run: after the last stage, or in a stage that is not judged.
  if (run.error && lines.every((l) => l.pass)) add('run', false, run.error.message)
  return done()
}

// A rule as the baseline holds it: the run's value and how far it may move. Null when the
// run has no such value.
function entryOf(value, { optional: _o, abs, grid, patches, ...rule }, numbers) {
  if (grid) return value ? { kind: 'grid', value, ...grid(numbers) } : null
  if (patches) return value ? { kind: 'patches', value, ...patches(numbers) } : null
  if (!Number.isFinite(value)) return null
  return { value, ...rule, ...(abs && { abs: typeof abs === 'function' ? abs(numbers) : abs }) }
}

/** The baseline numbers of a run: each rule's value and tolerance. */
function metricsOf(run, stages) {
  return Object.fromEntries(
    stages.map((stage) => [
      stage,
      Object.fromEntries(
        Object.entries(RULES[stage]).flatMap(([name, rule]) => {
          const numbers = run.stages[stage]?.metrics ?? {}
          const entry = entryOf(numbers[name], rule, numbers)
          if (entry) return [[name, entry]]
          if (rule.optional) return []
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
  const [bad] = Object.entries(run.failed)
  if (bad) throw new Error(`no baseline: ${bad[0]} ${bad[1]}`)
  // Its digests would count nowhere, and every later run would be judged by the numbers alone.
  if (!run.env) throw new Error('no baseline: the GPU, its driver or the version of Chrome is not known')
  const digests = Object.fromEntries(
    stages.map((stage) => {
      const digest = run.stages[stage]?.digest
      if (!digest) throw new Error(`no baseline: ${stage} has no digest`)
      return [stage, digest]
    }),
  )
  const here = { [run.env]: { commit, date, stages: digests } }
  if (environmentOnly) {
    if (!previous) throw new Error('adding an environment needs a baseline')
    return { ...previous, digests: { ...previous.digests, ...here } }
  }
  return { commit, date, photos: run.photos, metrics: metricsOf(run, stages), digests: here }
}

/** The verdicts of the sets as text, one line per stage, and the closing line. */
export function report(verdicts, { changed = null } = {}) {
  const out = []
  const idWidth = Math.max(...verdicts.map((v) => v.id.length))
  for (const { id, lines } of verdicts)
    for (const l of lines)
      out.push(`${id.padEnd(idWidth)}  ${l.stage.padEnd(8)}  ${l.pass ? 'PASS' : 'FAIL'}  ${l.text}`)
  const failed = verdicts.filter((v) => !v.pass)
  const unknown = [...new Set(verdicts.map((v) => v.unknown).filter(Boolean))]
  const how = unknown.length
    ? `. ANOTHER ENVIRONMENT (${unknown.join('; ')}): no digest was compared, only the numbers`
    : changed
      ? `. From ${changed} on only the numbers were compared, not the digests`
      : ''
  out.push(
    (failed.length
      ? `Gate FAILED: ${failed.map((v) => `${v.id} fails first at ${v.first}`).join(', ')}`
      : 'Gate PASSED') + how,
  )
  return out.join('\n')
}

/**
 * The line of the gate's log for a run of every default set. The pre-push hook takes `pass`
 * for the full pass, so a pass that judged less has another word: some stages were meant to
 * change, or the baseline was another file. The last field says how the run was judged.
 */
export function ledgerLine({ sha, dirty, pass, changed = null, baseline = null, unknown = null, at, out }) {
  const mode = [
    changed && `changed=${changed}`,
    baseline && `baseline=${baseline.replace(/\s+/g, '_')}`,
    unknown && 'other-environment',
  ].filter(Boolean)
  const word = !pass ? 'FAIL' : changed || baseline ? 'pass-in-part' : 'pass'
  return [sha, dirty ? 'dirty' : 'clean', word, at, out, mode.join(',') || 'full'].join(' ')
}
