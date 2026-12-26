// Golden-output runner for sfmGolden.test.js (see there). Kept free of vitest so a
// plain node script can drive the same scenes (timing, heap probes).

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { basename } from 'node:path'
import { reconstruct } from './sfm.js'
import { wrapPackedMatches } from './matchCodec.js'
import { decodeSfmInput } from '../../../tests/bench/sfmInputDump.js'
import { packReconstructionResult } from './resultCodec.js'
import { aerialBlock } from './syntheticScene.testutil.js'

// Scenes are built fresh for every run: reconstruct() mutates its input's pairs
// (refitted F) and the caller's keypoint arrays must not leak between runs.
export const GOLDEN_SCENES = {
  // EXIF-only camera with 4 % focal error and k1/k2: staged self-cal, folds, guided
  // extension, GCP anchoring, weak bridges.
  selfCal: () => aerialBlock({ seed: 7, rows: 4, cols: 6, gcps: 5 }),
  // Calibrated Brown model: ingest undistortion + F refit, self-cal resolved off,
  // camera-prior BA.
  calibrated: () => aerialBlock({ seed: 21, rows: 3, cols: 6, calibrated: true, priors: true, prefix: 'cal' }),
  // Three unconnected 9-image blocks: the primary takes one (a third of the set), so
  // the alternate-seed retries run, then the other two become secondary models (kept
  // separate: they share no cameras).
  stranded: () =>
    aerialBlock({
      seed: 33,
      rows: 3,
      cols: 3,
      nPoints: 2000,
      prefix: 'st',
      blocks: [
        { rows: 3, cols: 3, offsetX: 400, offsetY: 0 },
        { rows: 3, cols: 3, offsetX: 0, offsetY: 500 },
      ],
    }),
  // Film scans: per-image scan→canonical fiducial affine at ingest, F refit.
  film: () => aerialBlock({ seed: 45, rows: 3, cols: 4, nPoints: 2000, film: true, prefix: 'fm' }),
}

// Real-data scenes: SfM worker inputs captured by the bench (`dumpSfmInput`), listed in
// WEBSFM_SFM_GOLDEN_INPUTS (comma-separated paths). Replayed with their own settings,
// exactly as the worker op would run them.
export function goldenScenes() {
  const dumps = (process.env.WEBSFM_SFM_GOLDEN_INPUTS || '').split(',').filter(Boolean)
  return {
    ...GOLDEN_SCENES,
    ...Object.fromEntries(
      dumps.map((path) => [
        `dump:${basename(path)}`,
        () => {
          const input = decodeSfmInput(readFileSync(path))
          wrapPackedMatches(input.pairs)
          return input
        },
      ]),
    ),
  }
}

// Log lines that differ from run to run (wall-clock times), and the bench's memory marks
// (they add no information to compare).
const DROP_LOG = [
  /scored in \d+ ms/i,
  /took \d+ms/i,
  /total time \d/i,
  / solver — /i,
  /memory mark "/i,
  /^Epipolar-guided matching .* in \d+\.\d s$/,
]
const CLOCK_KEYS = new Set(['date', 'timings', 'ms'])

// One spelling for a value, so that equal output is equal JSON: keys sorted, wall-clock
// fields dropped, Maps, Sets and typed arrays as arrays, and the numbers JSON cannot
// hold (NaN, ±Infinity, −0) as strings.
function canonical(value) {
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0'
    return Number.isFinite(value) ? value : String(value)
  }
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof Map || value instanceof Set) {
    return Array.from(value, canonical)
  }
  const keys = Object.keys(value)
    .filter((k) => !CLOCK_KEYS.has(k))
    .sort()
  return Object.fromEntries(keys.map((k) => [k, canonical(value[k])]))
}

function digestModel(m) {
  const b = m.buffers || {}
  const view = (buffer, Type) => (buffer ? new Type(buffer) : null)
  return canonical({
    cameras: m.cameras ?? [],
    points: {
      pointCount: m.pointCount,
      hasColor: m.hasColor,
      viewUuids: m.viewUuids,
      pos: view(b.pos, Float64Array),
      col: view(b.col, Uint8Array),
      colorMask: view(b.colorMask, Uint8Array),
      vcount: view(b.vcount, Uint32Array),
      vcam: view(b.vcam, Uint32Array),
      vkp: view(b.vkp, Uint32Array),
      vx: view(b.vx, Float32Array),
      vy: view(b.vy, Float32Array),
    },
    summary: {
      status: m.status,
      summary: m.summary,
      name: m.name ?? null,
      componentImageUuids: m.componentImageUuids ?? null,
      alignment: m.alignment ?? null,
    },
  })
}

// What the reference file keeps of a digest: per part, how many items it has and a hash
// of them, so that a mismatch names the part that changed.
export function hashScene({ model, secondary, logs }) {
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
  const parts = (m) => ({
    cameras: `${m.cameras.length} #${hash(m.cameras)}`,
    points: `${m.points.pointCount} #${hash(m.points)}`,
    summary: `#${hash(m.summary)}`,
  })
  return {
    ...parts(model),
    logs: `${logs.length} #${hash(logs)}`,
    ...(secondary.length ? { secondary: secondary.map(parts) } : {}),
  }
}

export async function runGoldenScene(name, { prepare = (scene) => scene } = {}) {
  const scene = prepare(goldenScenes()[name]())
  const logs = []
  const out = await reconstruct(
    {
      images: scene.images,
      pairs: scene.pairs,
      gcps: scene.gcps,
      cameraPriors: scene.cameraPriors,
      // WEBSFM_SFM_TRACKS=map|typed picks the track store (trackStore.js); neither choice
      // may change the digest.
      settings: {
        ...(scene.settings ?? {}),
        ...(process.env.WEBSFM_SFM_TRACKS ? { trackStore: process.env.WEBSFM_SFM_TRACKS } : {}),
      },
    },
    {
      onLog: (m, level, cat) => {
        if (!DROP_LOG.some((re) => re.test(m))) logs.push(`${level}|${cat}|${m}`)
      },
    },
  )
  const { result } = packReconstructionResult(out)
  return {
    model: digestModel(result),
    secondary: (result.secondaryModels || []).map(digestModel),
    logs,
  }
}

// First differing path between two digests, for a readable failure.
export function firstDiff(a, b, path = '') {
  if (Object.is(a, b)) return null
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${path || '<root>'}: ${JSON.stringify(a)?.slice(0, 200)} ≠ ${JSON.stringify(b)?.slice(0, 200)}`
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array vs object`
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) {
    const d = firstDiff(a[k], b[k], `${path}.${k}`)
    if (d) return d
  }
  return null
}
