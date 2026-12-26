// Which backend each GPU stage of a bench run must use, and whether it did. A time from a
// run that left the GPU, in whole or in part, is not a time of the GPU: such a run stops
// (exit code 3) and reports no time. Plain Node.

export const WRONG_BACKEND_EXIT = 3

const FAMILIES = ['match', 'depth', 'texture']
const BACKENDS = ['webgpu', 'wasm']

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

/** The expectation a stage falls under (a mesh is textured as it is built), or null. */
export function stageFamily(stage) {
  if (stage === 'mesh') return 'texture'
  return FAMILIES.includes(stage) ? stage : null
}

// The app's own lines for a stage that runs on the processor instead, wholly or from
// some point on. The check of the first pair or map against the processor is not one.
const LEFT_GPU = [
  [
    'depth',
    /^Depth maps: .*(backend = WASM|running on the CPU|using WASM \(CPU\)|this map on the CPU|run continues on the CPU|the rest run on the CPU)/,
  ],
  [
    'match',
    /^(The GPU is not available|GPU matching failed|Backend = WASM \(CPU\)|LightGlue: WebGPU path failed|LightGlue: first run — backend wasm)/,
  ],
  ['texture', /^Texture: .*(depth pass on the CPU|using the CPU)/],
]
// The adapter a line says the GPU backend runs on.
const ON_GPU = /backend = WebGPU \((.*?)\) —/

/**
 * What a log line says about leaving the GPU: { family, software? } or null. `software`
 * names a software renderer the line reports as the adapter (`isSoftware(info)` judges).
 */
export function fallbackInLine(message, isSoftware) {
  for (const [family, re] of LEFT_GPU) if (re.test(message)) return { family }
  const on = ON_GPU.exec(message)
  if (on) {
    const software = on[1].includes('[software adapter]') || isSoftware({ description: on[1] })
    if (software) return { family: message.startsWith('Depth maps') ? 'depth' : 'match', software: on[1] }
  }
  return null
}

const one = (list) => (list.length === 0 ? null : list.every((b) => b === list[0]) ? list[0] : 'mixed')

/**
 * The backend a stage used: 'webgpu', 'wasm', 'mixed', or null when nothing shows it.
 * evidence: { match: the run's backend record (learned matchers leave none), learned:
 * true once such a matcher said it runs on WebGPU, depth: [{ backend }], texture:
 * [state of each visibility share] }.
 */
export function usedBackend(family, evidence) {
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
  if (used === expected) return null
  if (used === null && (expected === 'wasm' || stage === 'mesh')) return null
  if (used === null) return `expected ${expected}, and nothing shows that the stage used it`
  return `expected ${expected}, used ${used}`
}
