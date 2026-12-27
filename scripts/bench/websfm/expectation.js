// Which backend each GPU stage of a bench run must use, and whether it did. A time from a
// run that left the GPU, in whole or in part, is not a time of the GPU: such a run stops
// (exit code 3) and reports no time. Plain Node.

import { LEARNED_DETECTORS, learnedDetector } from '../../../src/core/features/learnedDetectors.js'

export const WRONG_BACKEND_EXIT = 3

const FAMILIES = ['detect', 'match', 'depth', 'texture']
// 'mixed': both, for a stage that splits its work between them. 'auto': the processors that
// the app chose with the GPU at hand, which brute-force matching does by their speed; a GPU
// that is missing or fails is still not what was asked for.
const BACKENDS = ['webgpu', 'wasm', 'mixed', 'auto']
// What the flag `compute.force.match` of a stage makes of it.
const FORCED_MATCH = { gpu: 'webgpu', cpu: 'wasm', both: 'mixed' }

export class BackendError extends Error {
  constructor(stage, adapter, why) {
    super(`stage ${stage}: ${why} (WebGPU adapter: ${adapter})`)
    this.stage = stage
    this.adapter = adapter
  }
}

/** The config's `expect`, filled in: WebGPU, or the processor with `gpu: false`. */
export function expectedBackends(cfg) {
  const given = cfg.expect ?? {}
  for (const [k, v] of Object.entries(given)) {
    if (!FAMILIES.includes(k)) throw new Error(`expect.${k}: no such stage (${FAMILIES.join(', ')})`)
    if (!BACKENDS.includes(v)) throw new Error(`expect.${k}: "${v}" is not one of ${BACKENDS.join(', ')}`)
  }
  const usual = cfg.gpu === false ? 'wasm' : 'webgpu'
  return Object.fromEntries(FAMILIES.map((f) => [f, given[f] ?? usual]))
}

/**
 * The expectation a stage falls under (a mesh is textured as it is built), or null: SIFT is
 * detected on the processor whatever the computer has.
 */
export function stageFamily(stage, settings = {}) {
  if (stage === 'mesh') return 'texture'
  if (stage === 'detect' && !learnedDetector(settings?.detector)) return null
  return FAMILIES.includes(stage) ? stage : null
}

/**
 * The backend a stage with these settings must use: { family, backend }, or null for a
 * stage without one. A detector that cannot run on WebGPU (DISK) is expected on the
 * processor, and brute-force matching where the app or its flags put it, unless the config
 * itself says otherwise.
 */
export function stageExpectation(stage, settings, cfg) {
  const family = stageFamily(stage, settings)
  if (!family) return null
  const cpuOnly = family === 'detect' && learnedDetector(settings.detector).webgpu === false
  if (cpuOnly && !cfg.expect?.detect) return { family, backend: 'wasm' }
  const bruteForce = family === 'match' && !['lightglue', 'flexglue'].includes(settings?.matcher)
  if (bruteForce && !cfg.expect?.match && cfg.gpu !== false)
    return { family, backend: FORCED_MATCH[settings?.compute?.force?.match] ?? 'auto' }
  return { family, backend: expectedBackends(cfg)[family] }
}

/** Whether a stage that says it left the GPU is not what was expected. */
export const holdsGpu = ({ family, backend }) => backend === 'webgpu' || (family === 'match' && backend !== 'wasm')

// What a learned detector says as it makes a session (one per worker and backend, kept for
// the whole run), and when an image left the GPU.
const DETECTORS = Object.values(LEARNED_DETECTORS)
  .map((d) => d.label)
  .join('|')
const DETECTOR_SESSION = new RegExp(`^(${DETECTORS}): first run — backend (webgpu|wasm)`)
const DETECTOR_LEFT_GPU = new RegExp(`^(${DETECTORS}): WebGPU path failed`)

/** The backend a log line says a learned detector runs on: { detector (its label), backend } or null. */
export function detectorInLine(message) {
  const session = DETECTOR_SESSION.exec(message)
  if (session) return { detector: session[1], backend: session[2] }
  const left = DETECTOR_LEFT_GPU.exec(message)
  return left ? { detector: left[1], backend: 'wasm' } : null
}

// The app's own lines for a stage that runs on the processor instead, wholly or from
// some point on. The check of the first pair or map against the processor is not one, nor is
// a matching run that the app put on the processor (`Backend = WASM (CPU)` with no hint
// after it: the GPU was asked for).
const LEFT_GPU = [
  [
    'depth',
    /^Depth maps: .*(backend = WASM|running on the CPU|using WASM \(CPU\)|this map on the CPU|run continues on the CPU|the rest run on the CPU)/,
  ],
  [
    'match',
    /^(The GPU is not available|GPU matching failed|Backend = WASM \(CPU\) —|LightGlue: WebGPU path failed|LightGlue: first run — backend wasm)/,
  ],
  ['texture', /^Texture: .*(depth pass on the CPU|using the CPU)/],
]
// The adapter a line says the GPU backend runs on.
const ON_GPU = /backend = WebGPU \((.*?)\) —/

// A depth run that keeps saved maps says how many it keeps and how many it computes.
const KEPT_SOME = /^(\d+) depth maps? of \d+ kept \(.*\); computing (\d+) maps?$/
const KEPT_ALL = /^All (\d+) depth maps? kept /

/** The maps a depth run keeps and computes, from its log line: { keptMaps, computedMaps } or null. */
export function keptMapsInLine(message) {
  const some = KEPT_SOME.exec(message)
  if (some) return { keptMaps: Number(some[1]), computedMaps: Number(some[2]) }
  const all = KEPT_ALL.exec(message)
  return all ? { keptMaps: Number(all[1]), computedMaps: 0 } : null
}

/**
 * How a stage from a frozen input did other work than the input is made for, or null.
 * `expect`: the values of the stage that its manifest gives (the maps a keep set holds).
 */
export function missedWork(stage, expect) {
  const missed = Object.entries(expect ?? {}).filter(([key, want]) => stage[key] !== want)
  return missed.length
    ? missed.map(([key, want]) => `${key} is ${stage[key] ?? 'not logged'}, not ${want}`).join(', ')
    : null
}

/**
 * What a log line says about leaving the GPU: { family, software? } or null. `software`
 * names a software renderer the line reports as the adapter (`isSoftware(info)` judges).
 */
export function fallbackInLine(message, isSoftware) {
  if (detectorInLine(message)?.backend === 'wasm') return { family: 'detect' }
  for (const [family, re] of LEFT_GPU) if (re.test(message)) return { family }
  const on = ON_GPU.exec(message)
  if (on) {
    const software = on[1].includes('[software adapter]') || isSoftware({ description: on[1] })
    if (software) return { family: message.startsWith('Depth maps') ? 'depth' : 'match', software: on[1] }
  }
  return null
}

// The app matches again the few photos that it detects anew after bridge repair, at full size
// or turned; an older build did so on the processor also in a GPU run. These lines announce
// such a pass.
const CPU_PASS = /again at full size \(|to detect again turned/

/**
 * Whether a line begins the matching of such a pass, given the stage's lines before it:
 * `stage.cpuPass` notes the announcement. Any other sign that the GPU was left still counts.
 */
export function isCpuPass(stage, message) {
  if (CPU_PASS.test(message)) stage.cpuPass = true
  return !!stage.cpuPass && message.startsWith('Backend = WASM (CPU) —')
}

const one = (list) => (list.length === 0 ? null : list.every((b) => b === list[0]) ? list[0] : 'mixed')

/**
 * The backend a stage used: 'webgpu', 'wasm', 'mixed', or null when nothing shows it.
 * evidence: { detect: [the backends the stage's detector said it runs on], match: the run's backend record (learned matchers leave none), learned:
 * true once such a matcher said it runs on WebGPU, depth: [{ backend }], texture:
 * [state of each visibility share] }.
 */
export function usedBackend(family, evidence) {
  if (family === 'detect') return one(evidence.detect ?? [])
  if (family === 'match') {
    const record = evidence.match?.backend
    if (!record) return evidence.learned ? 'webgpu' : null
    return record === 'gpu' ? 'webgpu' : record === 'wasm' ? 'wasm' : 'mixed'
  }
  if (family === 'depth')
    return one(
      (evidence.depth ?? []).map((d) => (d.backend === 'gpu' ? 'webgpu' : d.backend === 'wasm' ? 'wasm' : 'mixed')),
    )
  const states = evidence.texture ?? []
  if (states.includes('off')) return states.includes('on') ? 'mixed' : 'wasm'
  if (states.includes('on')) return 'webgpu'
  // Only the check ran: every view's depth came from the processor.
  return states.includes('check') ? 'wasm' : null
}

/**
 * Why a finished stage did not use its expected backend, or null. A mesh built without
 * texture shows nothing and passes.
 */
export function wrongBackend(stage, expected, used) {
  if (used === expected || (expected === 'auto' && used)) return null
  if (used === null && (expected === 'wasm' || stage === 'mesh')) return null
  if (used === null) return `expected ${expected}, and nothing shows that the stage used it`
  return `expected ${expected}, used ${used}`
}
