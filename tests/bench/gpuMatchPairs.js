// Many pairs on the GPU under the app's load, each compared with the processor
// (scripts/bench/checks/gpu-match-pairs.mjs): which pairs are wrong, whether always the
// same ones, and what is wrong in them. Images share points, as photos do.
import { beginGpuMatchRun, matchDescriptorsGpu, endGpuMatchRun } from '/src/workers/gpu/matchGpu.js'
import { matchDescriptors } from '/src/core/features/bruteforce.js'
import { descriptorsAsFloat } from '/src/core/features/siftDescriptors.js'
import { ensureDevice } from '/src/workers/gpu/device.js'

const DIM = 128
let s = 1
const rnd = () => {
  s = (Math.imul(s, 1664525) + 1013904223) >>> 0
  return s / 2 ** 32
}

// Stored bytes like RootSIFT's: most values small, a few large. Image k holds the scene's
// points from k·shift on, each with a little noise, in an order of its own.
function scene(images, n, shift) {
  const points = new Uint8Array((n + images * shift) * DIM)
  for (let i = 0; i < points.length; i++) points[i] = Math.floor(rnd() ** 3 * 200)
  return Array.from({ length: images }, (_, k) => {
    const out = new Uint8Array(n * DIM)
    const order = Uint32Array.from({ length: n }, (_, i) => i)
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    for (let i = 0; i < n; i++)
      for (let d = 0; d < DIM; d++)
        out[i * DIM + d] = Math.min(255, points[(order[i] + k * shift) * DIM + d] + Math.floor(rnd() * 12))
    return out
  })
}

const said = new Map() // the processor's matches of a pair, by the set-up they belong to
let made = null

// What differs between two lists of matches.
function difference(gpu, cpu) {
  const of = (list) => new Map(list.map((m) => [m.ia, m]))
  const a = of(gpu)
  const b = of(cpu)
  const missing = cpu.filter((m) => !a.has(m.ia))
  const extra = gpu.filter((m) => !b.has(m.ia))
  const other = gpu.filter((m) => b.has(m.ia) && b.get(m.ia).ib !== m.ib)
  const distance = gpu.filter((m) => b.get(m.ia)?.ib === m.ib && b.get(m.ia).dist !== m.dist)
  const wrong = [...missing, ...extra, ...other]
  const range = (key) =>
    wrong.length ? [Math.min(...wrong.map((m) => m[key])), Math.max(...wrong.map((m) => m[key]))] : null
  return {
    ...{ gpu: gpu.length, cpu: cpu.length },
    ...{ missing: missing.length, extra: extra.length, other: other.length, distance: distance.length },
    ia: range('ia'),
    ib: range('ib'),
  }
}

/**
 * @param {object} o
 * @param {number} o.n keypoints of each image; `images`, `shift`: the scene
 * @param {number} o.inFlight pairs at once; `rounds`: how often all pairs are done
 * @param {'bytes' | 'shifts' | 'floats'} o.kind the kernel
 * @param {boolean} o.cached whether an image's buffers are kept from pair to pair
 * @param {[string, string][]} o.edits texts of the shader to replace
 */
window.run = async (o) => {
  const { n = 10_000, images = 6, shift = 1500, inFlight = 32, rounds = 1, kind = 'bytes', cached = true } = o
  const { edits = [], crossCheck = true, one = false } = o
  if (kind === 'shifts') Object.defineProperty(navigator.gpu, 'wgslLanguageFeatures', { value: new Set() })
  if (edits.length) {
    const create = GPUDevice.prototype.createShaderModule
    GPUDevice.prototype.createShaderModule = function (d) {
      let { code } = d
      for (const [from, to] of edits) {
        if (!code.includes(from)) throw new Error(`the shader has no "${from}"`)
        code = code.replaceAll(from, to)
      }
      return create.call(this, { ...d, code })
    }
  }
  const state = await ensureDevice()
  const key = [n, images, shift].join()
  if (made?.key !== key) {
    s = 1
    made = { key, list: scene(images, n, shift) }
  }
  const list = kind === 'floats' ? made.list.map(descriptorsAsFloat) : made.list
  let pairs = []
  for (let a = 0; a < images; a++) for (let b = a + 1; b < images; b++) pairs.push([a, b])
  if (one) pairs = [pairs[0]]
  const settings = { dim: DIM, ratioThreshold: 0.8, crossCheck }
  for (const [a, b] of pairs) {
    const k = [a, b].join()
    if (!said.has(k)) said.set(k, (await matchDescriptors(list[a], list[b], settings)).matches)
  }
  const begun = await beginGpuMatchRun({ runId: 'r', cacheBudgetBytes: 2 ** 30 })
  if (!begun.ok) return { adapter: null, reason: begun.reason, wrong: [] }
  const work = Array.from({ length: rounds }, (_, round) => pairs.map((p) => ({ round, p }))).flat()
  const wrong = []
  const t0 = performance.now()
  let next = 0
  const sent = new Set()
  let slowest = 0 // the longest that a pair took from its submit to its answer
  await Promise.all(
    Array.from({ length: Math.min(inFlight, work.length) }, async () => {
      while (next < work.length) {
        const { round, p } = work[next++]
        const [a, b] = p
        const id = (i) => (cached ? `i${i}` : null)
        const call = { runId: 'r', idA: id(a), idB: id(b), ...settings }
        // As the app: an image that the GPU was given is not sent again.
        const give = (i) => (!cached || !sent.has(i) ? list[i] : null)
        const descA = give(a)
        const descB = give(b)
        sent.add(a).add(b)
        let res = await matchDescriptorsGpu({ ...call, descA, descB })
        if (res.needs) res = await matchDescriptorsGpu({ ...call, descA: list[a], descB: list[b] })
        if (res.lost) throw new Error(`the device was lost after ${Math.round(performance.now() - t0)} ms: ${res.lost}`)
        slowest = Math.max(slowest, res.gpuMs)
        const d = difference(res.matches, said.get([a, b].join()))
        if (d.missing || d.extra || d.other || d.distance)
          wrong.push({
            ...{ round, pair: `${a}-${b}`, chunks: res.chunks },
            ...{ endedMs: Math.round(performance.now() - t0), waitedMs: Math.round(res.gpuMs) },
            ...d,
          })
      }
    }),
  )
  const ms = performance.now() - t0
  const { retries, unproven } = endGpuMatchRun({ runId: 'r' })
  const adapter = `${state.info.vendor} ${state.info.architecture}`
  return {
    adapter,
    dot: begun.byteDot,
    pairs: work.length,
    ms: Math.round(ms),
    slowestMs: Math.round(slowest),
    retries,
    unproven, // tries that the GPU left out, which the matcher then made again
    wrong,
  }
}
window.checkReady = true
