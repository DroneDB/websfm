// What a campaign shows, computed from its records alone: for each metric of each stage
// whether B is better, not worse, worse, or not proved to be any of them; and for a change
// as a whole whether it may be accepted.

import { ok, pairsOf } from './records.mjs'
import { pairedRatio } from './stats.mjs'

/**
 * The metrics each mode decides on, by the resource they are of. A time from a run that was
 * not a time run is not evidence, so each mode has only its own.
 */
export const METRICS = {
  time: { engineSeconds: 'time' },
  memory: { peakPssBytes: 'RAM', peakAnonBytes: 'RAM', peakVramBytes: 'VRAM', peakDiskBytes: 'disk' },
  quality: {},
}

/**
 * The metrics that are only reported: the wall time holds the bench's own work, a change may
 * spend more CPU to be faster, and NVML's GPU use misses short work (its samples are a sixth
 * of a second and more apart).
 */
export const INFORMATION = {
  time: ['wallSeconds'],
  memory: ['bytesWritten', 'cpuSeconds', 'gpuBusySeconds'],
  quality: [],
}

/** How much worse B may be, per resource: more must be excluded by the interval. */
export const LOSS_LIMIT = { time: 0.02, RAM: 0.03, VRAM: 0.03, disk: 0.03 }
/** A gain is an estimate at or below this ratio with an interval that excludes 1. */
export const GAIN = 0.97
/** The same for the stage that an exact change is about. */
export const STAGE_GAIN = 0.9
/** Memory first: this ratio of peak RAM or VRAM buys up to so much more time. */
export const TRADE = { memory: 0.8, time: 0.05 }

const valueOf = (r, stage, metric) => (stage === 'total' ? r.total : r.stages[stage])?.[metric]

/**
 * The ratio B/A of one metric of one stage over pairs, or null; pairs without both values are
 * left out. A resource that neither side used is as before.
 */
export function ratioOf(pairs, stage, metric) {
  return pairedRatio(
    pairs
      .map(({ a, b }) => ({ a: valueOf(a, stage, metric), b: valueOf(b, stage, metric) }))
      .map((p) => (p.a === 0 && p.b === 0 ? { a: 1, b: 1 } : p))
      .filter(({ a, b }) => a > 0 && b > 0),
  )
}

const gained = (r, ratio) => r.ratio <= ratio && r.high < 1

/**
 * What a ratio with its interval says of B, when at most `limit` more is allowed:
 * 'better' (a gain of 3 % or more), 'no loss' (more than the limit is excluded), 'worse' (a
 * loss is proved and the limit is not excluded) or 'not proved'.
 */
export function metricVerdict(r, limit) {
  if (r?.high == null) return 'not proved'
  if (gained(r, GAIN)) return 'better'
  if (r.high <= 1 + limit) return 'no loss'
  return r.low > 1 ? 'worse' : 'not proved'
}

// What a run made, of which fewer may be why it was faster.
const COUNTS = ['points', 'triangles']

const meanOf = (values) => values.reduce((a, b) => a + b, 0) / values.length

// The counts of a stage of which B made fewer than A: [{ stage, count, a, b }], a and b the
// means over the pairs that have both.
function fewerOf(pairs, stage) {
  return COUNTS.flatMap((count) => {
    const both = pairs
      .map((pair) => [pair.a, pair.b].map((r) => r.stages[stage]?.metrics?.[count]))
      .filter((values) => values.every(Number.isFinite))
    if (!both.length) return []
    const [a, b] = [0, 1].map((side) => Math.round(meanOf(both.map((values) => values[side]))))
    return b < a ? [{ stage, count, a, b }] : []
  })
}

/** The lower counts beside the time of a row, in words; '' where there is none. */
export const fewerText = ({ fewer = [] }) =>
  fewer
    .map((f) => `, fewer ${f.stage} ${f.count}: ${f.b.toLocaleString('en')} for ${f.a.toLocaleString('en')}`)
    .join('')

/** The stages of which a run takes a digest. */
const DIGESTED = [
  ...['detect', 'match', 'recon', 'depth', 'dense', 'octree'],
  ...['dem', 'ortho', 'mesh', 'decimate', 'texture'],
]
const isDigested = (stage) => DIGESTED.includes(stage.split(/[:[]/)[0])

/**
 * The digests of each stage over all complete runs, warm-ups too: 'equal', 'differs', 'A
 * differs from itself', or 'missing' when a run has none. Only stages that make a product.
 */
export function digestsOf(records) {
  const runs = records.filter(ok)
  const stages = [...new Set(runs.flatMap((r) => Object.keys(r.stages)))].filter(isDigested)
  // The variants of a variants campaign differ from each other by design: the digests are
  // held to each other within one variant.
  const variants = [...Map.groupBy(runs, (r) => r.variant ?? null).values()]
  return Object.fromEntries(
    stages.map((stage) => {
      const states = variants.map((all) => digestState(all, stage))
      return [stage, states.find((s) => s !== 'equal') ?? 'equal']
    }),
  )
}

function digestState(runs, stage) {
  const of = (side) =>
    new Set(
      runs
        .filter((r) => r.side === side)
        .map((r) => r.stages[stage])
        .map((s) => (s?.digest ? `${s.digest} ${s.textureDigest ?? ''}` : null)),
    )
  const [a, b] = [of('A'), of('B')]
  const all = new Set([...a, ...b])
  return all.has(null) || !a.size || !b.size
    ? 'missing'
    : all.size === 1
      ? 'equal'
      : a.size > 1
        ? 'A differs from itself'
        : 'differs'
}

/**
 * A campaign's result from its records.
 * @param {object[]} records
 * @param {{ limit?: number }} [o] another loss limit for every metric (0.02 = 2 %)
 */
export function compare(records, { limit } = {}) {
  refuseMixedPhotoSources(records)
  const pairs = pairsOf(records)
  const first = records[0]
  const mode = first?.mode
  const stages = [...new Set(records.filter(ok).flatMap((r) => Object.keys(r.stages)))]
  const rows = []
  for (const stage of [...stages, 'total']) {
    for (const [metric, resource] of Object.entries(METRICS[mode] ?? {})) {
      const r = ratioOf(pairs, stage, metric)
      const short = !r || r.pairs < (first.pairs ?? r.pairs)
      const verdict = short ? 'not proved' : metricVerdict(r, limit ?? LOSS_LIMIT[resource])
      const row = {
        stage,
        metric,
        resource,
        ...(r ?? { pairs: 0, ratio: null, low: null, high: null }),
        short,
        verdict,
      }
      // Beside a time: the chain's holds those of all its stages.
      const fewer = resource === 'time' ? (stage === 'total' ? stages : [stage]).flatMap((s) => fewerOf(pairs, s)) : []
      rows.push(fewer.length ? { ...row, fewer } : row)
    }
    for (const metric of INFORMATION[mode] ?? []) {
      const r = ratioOf(pairs, stage, metric)
      if (r) rows.push({ stage, metric, ...r, information: true, verdict: null })
    }
  }
  return {
    campaign: first?.campaign ?? null,
    mode: mode ?? null,
    pairs: pairs.length,
    planned: first?.pairs ?? null,
    rows,
    digests: digestsOf(records),
    failures: records
      .filter((r) => !ok(r))
      .map(({ seq, side, warmup, result: { state, reason } }) => ({
        ...{ seq, side, warmup, state, reason },
      })),
  }
}

// ── a change as a whole ──

/**
 * The classes of a change. `exact`: every digest equal. `equivalent` and `method`: their
 * quality is judged elsewhere. `necessary`: other work needs it, so it need not gain.
 * `defect`: the correction of one; it need not gain, and the time it costs is recorded only.
 */
export const CLASSES = {
  exact: { digests: true, gain: true, timeLimit: true },
  equivalent: { gain: true, timeLimit: true },
  method: { gain: true, timeLimit: true },
  necessary: { timeLimit: true },
  defect: {},
}

const percent = (ratio) => `${ratio >= 1 ? '+' : ''}${(100 * (ratio - 1)).toFixed(1)} %`
const told = (r) =>
  r.ratio == null
    ? `${r.metric}: no pair with both values`
    : `${r.metric} ${percent(r.ratio)}` +
      (r.high == null ? '' : ` [${percent(r.low)}, ${percent(r.high)}]`) +
      fewerText(r)

const buildsOf = (r) => JSON.stringify([r.side, r.build.contentSha256, r.build.flags ?? [], r.build.env ?? {}])
const datasetOf = (r) =>
  [
    r.dataset?.name,
    r.dataset?.variant,
    r.environment?.computer,
    r.environment?.limitedProfile,
    r.dataset?.sha256?.slice(0, 8),
  ]
    .filter(Boolean)
    .join(' ')

// Records from before the run named how the page got its photos downloaded them. A run from a
// frozen input adds none.
const photoSourceOf = (r) => r.environment?.photoSource ?? (r.input ? 'none' : 'download')

/**
 * Throws when runs that got their photos in different ways are compared: a downloaded photo stays
 * in the memory of the browser process, so their figures are not of the same thing.
 */
function refuseMixedPhotoSources(records) {
  const sources = new Set(records.filter(ok).map(photoSourceOf))
  sources.delete('none')
  if (sources.size > 1) throw new Error(`the runs got their photos in different ways: ${[...sources].join(' and ')}`)
}

/**
 * Whether a change may be accepted for its time, memory and disk, from one or more campaigns
 * of the same two builds: a time and a memory campaign on each dataset. The losses count on
 * every dataset, a gain on any.
 * @param {object[][]} campaigns the records of each
 * @param {{ kind: keyof typeof CLASSES, stage?: string | null }} o `stage`: the one an exact
 * change is about
 * @returns {{ verdict: 'accept' | 'reject' | 'not proved', reasons: string[], notes: string[] }}
 */
export function judgeChange(campaigns, { kind, stage = null }) {
  const rules = CLASSES[kind]
  if (!rules) throw new Error(`the class of a change is one of ${Object.keys(CLASSES).join(', ')}`)
  const records = campaigns.flat()
  if (!records.length) throw new Error('no run records')
  if (new Set(records.map(buildsOf)).size > 2) throw new Error('the campaigns are not of the same two builds')
  refuseMixedPhotoSources(records)
  const against = [],
    open = [],
    notes = []
  if (records.some((r) => r.proof === 'self-test')) open.push('a self-test proves nothing about a build')

  // A crash is no noise: one that A does not have is B's.
  const datasets = Map.groupBy(records, datasetOf)
  let gain = false
  for (const [name, all] of datasets) {
    const at = datasets.size > 1 ? `${name}: ` : ''
    const failed = (side) => all.filter((r) => r.side === side && !ok(r) && r.result.state !== 'rejected-noise')
    for (const r of failed('B')) {
      const text = `${at}run ${r.seq} of B ended with ${r.result.state}: ${r.result.reason}`
      if (all.some((a) => a.side === 'A' && ok(a))) against.push(`${text}; A completes it`)
      else open.push(`${text}, and no run of A completed`)
    }
    for (const r of failed('A')) notes.push(`${at}run ${r.seq} of A ended with ${r.result.state}: ${r.result.reason}`)

    const reports = campaigns
      .map((c) => c.filter((r) => all.includes(r)))
      .filter((c) => c.length)
      .map((c) => compare(c))
    const rows = reports.flatMap((r) => r.rows).filter((r) => !r.information)
    const total = rows.filter((r) => r.stage === 'total')
    // Fewer pairs than planned prove nothing.
    const proved = (r, ratio) => !r.short && gained(r, ratio)
    for (const mode of ['time', 'memory'])
      if (!reports.some((r) => r.mode === mode)) open.push(`${at}no ${mode} campaign`)

    const saved = total.find((r) => ['peakPssBytes', 'peakVramBytes'].includes(r.metric) && proved(r, TRADE.memory))
    for (const r of total) {
      const text = `${at}chain, ${told(r)}`
      if (r.verdict === 'better') gain = true
      if (r.verdict === 'better' || r.verdict === 'no loss') notes.push(`${text}: ${r.verdict}`)
      else if (r.resource === 'time' && !rules.timeLimit) notes.push(`${text}: recorded, a correction may cost time`)
      else if (r.resource === 'time' && saved && !r.short && r.high <= 1 + TRADE.time)
        notes.push(`${text}: accepted for ${told(saved)} (memory first); add it to the sum of such trades`)
      else (r.verdict === 'worse' ? against : open).push(`${text}: ${r.verdict}`)
    }
    if (rules.digests && stage)
      for (const r of rows.filter((r) => r.stage === stage && proved(r, STAGE_GAIN))) {
        gain = true
        notes.push(`${at}${stage}, ${told(r)}: better`)
      }
    if (rules.digests)
      for (const [key, state] of Object.entries(digestsOf(all)))
        if (state === 'differs') against.push(`${at}the digest of ${key} differs`)
        else if (state !== 'equal') open.push(`${at}the digest of ${key}: ${state}`)
  }
  if (rules.gain && !gain)
    open.push(
      'no gain of 3 % of the chain is proved' +
        (rules.digests ? `, nor of 10 % of ${stage ? `the stage ${stage}` : 'the changed stage (name it)'}` : ''),
    )
  if (!rules.digests) notes.push(`the quality of a change of class ${kind} is not judged here`)
  return {
    verdict: against.length ? 'reject' : open.length ? 'not proved' : 'accept',
    reasons: [...against, ...open],
    notes,
  }
}
