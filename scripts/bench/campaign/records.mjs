// The run record (schema 2: one JSON line per run), its values attributed to the stages from
// the sampler's lines by time, and the pairs of a campaign (compare.mjs judges them).
// The bench's record.json (schema 1) is another file and stays as it is.

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { chainSpans, mergeSpans, spansSeconds } from '../websfm/accounting.js'

export const SCHEMA = 2
export const RECORDS = 'records.jsonl'

/** The JSON objects of a JSON Lines text; a line that a killed process cut short is left out. */
export function parseLines(text) {
  const out = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* cut short */
    }
  }
  return out
}

/** The schema 2 records of a records file, or of the campaign folder that holds it. */
export function readRecords(path) {
  const file = existsSync(path) && statSync(path).isDirectory() ? join(path, RECORDS) : path
  if (!existsSync(file)) return []
  return parseLines(readFileSync(file, 'utf8')).filter((r) => r.schema === SCHEMA)
}

export function appendRecord(dir, record) {
  const file = join(dir, RECORDS)
  const cut = existsSync(file) && !/(^|\n)$/.test(readFileSync(file, 'utf8'))
  appendFileSync(file, (cut ? '\n' : '') + JSON.stringify(record) + '\n')
}

// ── attribution ──

/** How far from a sample a time may be and still be read from it (two sampling intervals). */
const REACH_MS = 1500

// A cumulative counter at time `t`, between the two readings around it.
function counterAt(samples, key, t) {
  let before = null
  for (const s of samples) {
    if (s[key] == null) continue
    if (s.t >= t) {
      if (before) return before[key] + ((s[key] - before[key]) * (t - before.t)) / (s.t - before.t)
      return s.t - t <= REACH_MS ? s[key] : null
    }
    before = s
  }
  return before && t - before.t <= REACH_MS ? before[key] : null
}

function grown(samples, key, start, end) {
  const a = counterAt(samples, key, start)
  const b = counterAt(samples, key, end)
  return a == null || b == null ? null : b - a
}

const values = (samples, key) => samples.map((s) => s[key]).filter((v) => v != null)
const max = (list) => (list.length ? list.reduce((a, b) => Math.max(a, b)) : null)

// The seconds the GPU worked for the browser: each sample stands for the time since the one before.
function gpuBusy(samples, start, end) {
  let ms = 0
  let seen = false
  let previous = samples.length ? samples[0].t - 500 : 0
  for (const s of samples) {
    const overlap = Math.min(s.t, end) - Math.max(previous, start)
    previous = s.t
    if (overlap <= 0) continue
    // A line written after the browser closed says nothing about the last half second.
    if (s.gpuUtil == null && s.t > end && seen) break
    if (s.gpuUtil == null) return null
    ms += (overlap * s.gpuUtil) / 100
    seen = true
  }
  return seen ? ms / 1000 : null
}

// The sum of what `of(start, end)` gives for each span; null when one of them cannot be known.
function overSpans(spans, of) {
  let sum = spans.length ? 0 : null
  for (const { startEpochMs, endEpochMs } of spans) {
    const v = of(startEpochMs, endEpochMs)
    if (v == null) return null
    sum += v
  }
  return sum
}

/**
 * What the browser used while the app worked, from the sampler's lines. `spans`: the disjoint
 * times it did (null: not known), so that the bench's own work between them counts nowhere.
 */
export function resources(samples, spans) {
  const known = spans ?? []
  const inside = samples.filter((s) => known.some((p) => s.t >= p.startEpochMs && s.t <= p.endEpochMs))
  const counter = (key) => overSpans(known, (start, end) => grown(samples, key, start, end))
  return {
    cpuSeconds: counter('cpuS'),
    gpuBusySeconds: overSpans(known, (start, end) => gpuBusy(samples, start, end)),
    peakPssBytes: max(values(inside, 'pssBytes')),
    peakAnonBytes: max(values(inside, 'anonBytes')),
    peakVramBytes: max(values(inside, 'vramBytes')),
    bytesWritten: counter('ioWriteBytes'),
    peakDiskBytes: max(values(inside, 'profileBytes')),
  }
}

// NVML's clock event reasons for heat: the software and the hardware thermal slowdown.
const THERMAL = 0x20 | 0x40
// A sample in which the whole GPU works at least this share of the time (percent) shows the
// clock it works at; an idle GPU may show another one.
const BUSY = 50
// How far that clock may be from the locked one, and in how many of those samples it may be
// farther: NVML's use is that of the time before, so the edges of the work show in a few.
const CLOCK_TOLERANCE = 0.05
const CLOCK_EDGES = 0.05

// Whether the GPU, when it worked, did so at the clock it is locked at: null when no sample
// can say.
function clockHeld(samples, lockedMHz) {
  const read = samples.filter((s) => s.gpuBusy != null && s.gpuMHz != null)
  if (!lockedMHz || !read.length) return null
  const busy = read.filter((s) => s.gpuBusy >= BUSY)
  const off = busy.filter((s) => Math.abs(s.gpuMHz / lockedMHz - 1) > CLOCK_TOLERANCE)
  return off.length <= CLOCK_EDGES * busy.length
}

/**
 * The machine while a run was sampled. `gpuThrottled` is null when it cannot be said, and
 * `gpuClockHeld` too (`lockedMHz`: the clock the GPU is locked at).
 */
export function machineReadings(samples, lockedMHz = null) {
  const throttle = values(samples, 'throttle')
  const hot = throttle.some((m) => m & THERMAL)
  const mhz = values(samples, 'cpuMHz')
  const clock = values(samples, 'gpuMHz')
  return {
    cpuMHz: mhz.length ? Math.round(mhz.reduce((a, b) => a + b) / mhz.length) : null,
    cpuMaxTempC: max(values(samples, 'cpuTempC')),
    gpuMaxTempC: max(values(samples, 'gpuTempC')),
    gpuClockSeenMHz: clock.length ? { min: -max(clock.map((v) => -v)), max: max(clock) } : null,
    gpuClockHeld: clockHeld(samples, lockedMHz),
    gpuThrottled: hot ? true : throttle.length && throttle.length === samples.length ? false : null,
  }
}

// ── one run ──

const message = (e) => (e == null ? null : typeof e === 'string' ? e : (e.message ?? JSON.stringify(e)))

// What a run that went on to its end only reports: a stage that says it failed (`error`, or
// `ok: false`: the octree in the background, an import), or an error the app logged.
function failureIn(result) {
  for (const [key, s] of Object.entries(result?.stages ?? {}))
    if (s?.error || s?.ok === false) return `${key}: ${message(s.error) ?? 'failed'}`
  const logged = result?.loggedErrors?.[0]
  return logged ? `${logged.stage ?? 'between two stages'}: logged the error "${logged.message}"` : null
}

/** How a run ended: ok, oom, crash, gpu-lost or wrong-backend (and the reason). */
export function outcomeOf({ exit, signal, result, logTail }) {
  const error = message(result?.error) ?? failureIn(result)
  if (exit === 0 && !error && result) return { state: 'ok', reason: null, exit }
  const reason = error ?? (logTail || (signal ? `ended by ${signal}` : `exit ${exit}, no result`))
  let state = 'crash'
  if (/device (was )?lost|lost mid-run|without the GPU/i.test(reason)) state = 'gpu-lost'
  else if (exit === 3) state = 'wrong-backend'
  else if (/out of memory|\bOOM\b|allocation failed/i.test(reason)) state = 'oom'
  return { state, reason: reason.slice(-500), exit }
}

const seconds = (ms) => (ms == null ? null : ms / 1000)

// The GPU's time by timestamp queries. A pass that could not be timed makes every sum a part
// of the truth: the counts of the timed ones stay, the times are null.
function gpuTimes(s) {
  const passes = s.gpuPasses ?? null
  const dropped = s.gpuPassesDropped ?? (passes ? 0 : null)
  const untimed = ([type, p]) => [type, { ...p, ms: null }]
  return {
    gpuPasses: passes && dropped ? Object.fromEntries(Object.entries(passes).map(untimed)) : passes,
    gpuIdleMs: dropped ? null : (s.gpuIdleMs ?? null),
    gpuPassesDropped: dropped,
  }
}

function stageRecord(s, samples) {
  const start = s.startEpochMs ?? null
  const end = s.endEpochMs ?? null
  return {
    ok: s.ok !== false && !s.error,
    error: message(s.error),
    backend: s.backend ?? null,
    units: s.units ?? null,
    wallSeconds: start != null && end != null ? seconds(end - start) : (s.seconds ?? null),
    engineSeconds: s.engineSeconds ?? null,
    benchSeconds: s.benchSeconds ?? null,
    // Of a stage in the background: how long another one ran beside it.
    overlapSeconds: s.overlapSeconds ?? null,
    ...resources(samples, s.engineSpans),
    ...gpuTimes(s),
    digest: s.digest ?? null,
    textureDigest: s.textureDigest ?? null,
    metrics: s.metrics ?? null,
    fallbacks: s.fallbacks ?? s.fellBack ?? null,
  }
}

// The stages of a run from a frozen input that only bring the project back: they are not
// measured. Its own stages, and the octree built by itself, are.
const OPENING = ['ingest', 'openproject']

/**
 * The stages and the whole chain of one run.
 * @param {object | null} result the bench's <out>.json
 * @param {object[]} samples the sampler's lines
 */
export function stagesOf(result, samples) {
  const fromInput = !!result?.config?.input
  const entries = Object.entries(result?.stages ?? {}).filter(([key]) => !fromInput || !OPENING.includes(key))
  // The chain is the time the app worked on any stage, the octree in the background included.
  const timed = entries.map(([, s]) => s).filter((s) => s?.startEpochMs != null)
  const chain = chainSpans(timed)
  // From a frozen input, the run's time is that of its stages: the opening is no part of it.
  const stagesWall = timed.length ? spansSeconds(mergeSpans(timed)) : null
  const wall = fromInput ? stagesWall : (result?.totalSeconds ?? null)
  return {
    stages: Object.fromEntries(entries.map(([key, s]) => [key, stageRecord(s, samples)])),
    total: {
      wallSeconds: wall,
      engineSeconds: chain && spansSeconds(chain),
      ...resources(samples, chain),
    },
    gaps: result?.gaps ?? null,
  }
}

// ── the pairs of a campaign ──

export const ok = (r) => r.result.state === 'ok'

/**
 * The blocks that count: of each block, the last attempt that has all its good runs in one
 * night (four; a variant's block has two).
 * @returns {Map<number, object[]>} block → its records
 */
export function completeBlocks(records) {
  const attempts = new Map()
  for (const r of records) {
    if (r.warmup || !ok(r)) continue
    const key = `${r.block}/${r.attempt}`
    if (!attempts.has(key)) attempts.set(key, [])
    attempts.get(key).push(r)
  }
  const blocks = new Map()
  for (const runs of attempts.values()) {
    if (runs.length !== (runs[0].blockSize ?? 4) || new Set(runs.map((r) => r.night)).size > 1) continue
    const { block, attempt } = runs[0]
    if (!(blocks.get(block)?.[0].attempt > attempt)) blocks.set(block, runs)
  }
  return blocks
}

/** The measured pairs of the complete blocks, as { a, b } records. */
export function pairsOf(records) {
  return [...completeBlocks(records).entries()]
    .sort(([x], [y]) => x - y)
    .flatMap(([, runs]) =>
      [...new Set(runs.map((r) => r.pair))].map((pair) => {
        const of = (side) => runs.find((r) => r.pair === pair && r.side === side)
        return { a: of('A'), b: of('B') }
      }),
    )
}
