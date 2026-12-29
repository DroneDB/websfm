// The time of a bench run, stage by stage. A stage lasts from the first to the last span
// in which the app worked on it; the bench's own work (hashing products, checks, waits,
// writing files) falls between stages, in the gaps, or inside a stage between two spans.
// Stages and gaps add up to the run. Plain Node.

const TOLERANCE_MS = 1000
const seconds = (ms) => ms / 1000
const length = (s) => s.endEpochMs - s.startEpochMs

/** Spans as disjoint ones, in time order. */
export function mergeSpans(spans) {
  const out = []
  for (const s of [...spans].sort((a, b) => a.startEpochMs - b.startEpochMs)) {
    const last = out[out.length - 1]
    if (last && s.startEpochMs <= last.endEpochMs) last.endEpochMs = Math.max(last.endEpochMs, s.endEpochMs)
    else out.push({ startEpochMs: s.startEpochMs, endEpochMs: s.endEpochMs })
  }
  return out
}

const covered = (spans) => spans.reduce((a, s) => a + length(s), 0)

/** The seconds disjoint spans cover. */
export const spansSeconds = (spans) => seconds(covered(spans))

/**
 * A stage's interval, engine time and engine spans, from the spans the page recorded.
 * `benchOnly`: the stage is the bench's own (a wait, a check), none of it the app's. Any
 * other stage without spans does not tell what the app did in it: null, not the whole call.
 */
export function stageTiming(spans, call, { benchOnly = false } = {}) {
  const engineSpans = benchOnly ? [] : mergeSpans(spans)
  const from = engineSpans.length ? engineSpans : [call]
  const told = benchOnly || engineSpans.length > 0
  return {
    startEpochMs: from[0].startEpochMs,
    endEpochMs: from[from.length - 1].endEpochMs,
    engineSeconds: told ? spansSeconds(engineSpans) : null,
    engineSpans: told ? engineSpans : null,
  }
}

/**
 * When the app worked in any of these stages, those in the background included, as
 * disjoint spans: a time two stages share counts once. Null when a stage does not tell.
 */
export function chainSpans(stages) {
  if (!stages.length || stages.some((s) => !s.engineSpans)) return null
  return mergeSpans(stages.flatMap((s) => s.engineSpans))
}

/**
 * The whole run. `stages`: { key: timing } of the stages that run one after another;
 * `background`: the keys that run beside them (the octree build), counted only where no
 * other stage runs. → { totalSeconds, engineSeconds, gaps, stages: { key: what to add },
 * error }. `engineSeconds` is the app's time in the whole run (chainSpans).
 * `error` says so when stages and gaps do not add up to the run within 1 s.
 */
export function accountRun({ startEpochMs, endEpochMs, stages, background = [] }) {
  const beside = new Set(background)
  const front = Object.entries(stages)
    .filter(([key]) => !beside.has(key))
    .sort((a, b) => a[1].startEpochMs - b[1].startEpochMs || a[1].endEpochMs - b[1].endEpochMs)
  const all = mergeSpans(Object.values(stages))
  const gaps = []
  let at = startEpochMs
  for (const s of [...all, { startEpochMs: endEpochMs, endEpochMs }]) {
    if (s.startEpochMs > at) {
      // The bench's work after a stage is that stage's.
      const after = front.filter(([, f]) => f.endEpochMs <= at).pop()?.[0] ?? null
      gaps.push({ startEpochMs: at, endEpochMs: s.startEpochMs, seconds: seconds(s.startEpochMs - at), after })
    }
    at = Math.max(at, s.endEpochMs)
  }
  const added = {}
  for (const [key, s] of front) {
    const around = gaps.filter((g) => g.after === key).reduce((a, g) => a + length(g), 0)
    const within = s.engineSeconds == null ? null : Math.max(0, length(s) - s.engineSeconds * 1000)
    added[key] = { benchSeconds: within == null ? null : seconds(within + around) }
  }
  let sum = front.reduce((a, [, s]) => a + length(s), 0) + gaps.reduce((a, g) => a + length(g), 0)
  const frontSpans = mergeSpans(front.map(([, s]) => s))
  for (const key of background) {
    const s = stages[key]
    const overlaps = []
    let overlapMs = 0
    for (const [other, o] of front) {
      const ms = Math.min(s.endEpochMs, o.endEpochMs) - Math.max(s.startEpochMs, o.startEpochMs)
      if (ms > 0) overlaps.push(other)
    }
    for (const o of frontSpans)
      overlapMs += Math.max(0, Math.min(s.endEpochMs, o.endEpochMs) - Math.max(s.startEpochMs, o.startEpochMs))
    added[key] = { benchSeconds: 0, overlap: overlapMs > 0, overlapSeconds: seconds(overlapMs), overlaps }
    // Two background stages at once would be counted twice, and fail the check below.
    sum += length(s) - overlapMs
  }
  const total = endEpochMs - startEpochMs
  const error =
    Math.abs(sum - total) > TOLERANCE_MS
      ? `stages and gaps add up to ${seconds(sum).toFixed(3)} s, the run took ${seconds(total).toFixed(3)} s`
      : null
  const chain = chainSpans(Object.values(stages))
  return {
    totalSeconds: seconds(total),
    engineSeconds: chain && spansSeconds(chain),
    gaps,
    stages: added,
    error,
  }
}

/**
 * The octree builds of a run as stages: `octree`, `octree[2]` …, in the order they began.
 * @param {{ name: string | null, startEpochMs: number, endEpochMs: number, ok: boolean }[]} builds
 * @param {string[]} [lacking] the ids of the clouds that should have an octree and have none;
 * a build is named `<cloud id>-<time>`. A build that ended without a result is a failure
 * (`ok: false`) when its cloud lacks one. Else something stopped it and the app built again:
 * a stage `octree-stopped`.
 */
export function octreeStages(builds, lacking = []) {
  const stages = {}
  const count = {}
  const add = (base, stage) => {
    const n = (count[base] = (count[base] ?? 0) + 1)
    stages[n > 1 ? `${base}[${n}]` : base] = { backend: null, digest: null, ...stage }
  }
  const lacks = (b) => lacking.find((id) => b.name == null || b.name.startsWith(`${id}-`))
  for (const b of [...builds].sort((x, y) => x.startEpochMs - y.startEpochMs)) {
    const { startEpochMs, endEpochMs, name: _n, ok, ...rest } = b
    const span = { startEpochMs, endEpochMs }
    const stage = { ...stageTiming([span], span), ...rest }
    if (ok) add('octree', { ...stage, ok })
    else if (lacks(b)) add('octree', { ...stage, ok, error: 'the octree build failed' })
    else add('octree-stopped', stage)
  }
  for (const id of lacking)
    if (!builds.some((b) => !b.ok && lacks(b) === id))
      add('octree', { ok: false, error: `the cloud ${id} has no octree` })
  return stages
}

/**
 * The GPU times of a stage, from what each worker reported (gpuTiming.js). The time
 * between passes is told only for a stage on one device: between two workers' passes the
 * GPU may be busy, and their clocks need not agree. → { gpuPasses, gpuIdleMs,
 * gpuPassesDropped } or {} when nothing was timed.
 */
export function mergeGpuTimes(reports) {
  if (!reports.length) return {}
  const passes = {}
  let dropped = 0
  for (const r of reports) {
    dropped += r.dropped ?? 0
    for (const [type, p] of Object.entries(r.passes)) {
      const sum = (passes[type] ??= { count: 0, ms: 0, longestMs: 0 })
      sum.count += p.count
      sum.ms += p.ms
      // (a build from before it was measured has none)
      sum.longestMs = Math.max(sum.longestMs, p.longestMs ?? 0)
    }
  }
  let idle = null
  if (reports.every((r) => r.worker === reports[0].worker)) {
    const timed = reports.filter((r) => r.firstMs != null).sort((a, b) => a.firstMs - b.firstMs)
    idle = timed.reduce((a, r, i) => a + r.idleMs + (i ? Math.max(0, r.firstMs - timed[i - 1].lastMs) : 0), 0)
  }
  return { gpuPasses: passes, gpuIdleMs: idle, ...(dropped && { gpuPassesDropped: dropped }) }
}
