// GPU vs WASM brute-force matching on planted descriptors (scripts/bench/checks/gpu-match-check.mjs,
// tests/browser/gpu-match.spec.js). `check({ shifts: true })` hides the language feature of
// the packed dot product first, so the byte cases run the kernel's fallback; one kernel a
// page load. `software` takes a software adapter, and then leaves out the largest cases.
// The last cases run at once, as the app runs pairs, in several chunks where they are large
// enough: the run's working buffers grow while pairs before are still on the GPU.
// Each case plants `shared` near-duplicate rows in B and compares the WebGPU matcher's
// match count with the WASM crate's. They must agree; a pair wider than one 64×64
// tile returning 0 on the GPU is the 2026-10 Vulkan/NVIDIA `acc` zero-init miscompile
// (match.wgsl). Cases of stored bytes (the integer kernel) and of bytes against floats
// must give the very matches of the WASM crate, distances included, as they are exact.
import { beginGpuMatchRun, matchDescriptorsGpu, endGpuMatchRun } from '/src/workers/gpu/matchGpu.js'
import { matchDescriptors } from '/src/core/features/bruteforce.js'
import { descriptorsAsFloat } from '/src/core/features/siftDescriptors.js'
import { ensureDevice } from '/src/workers/gpu/device.js'
let s = 12345
const rnd = () => {
  s = (s * 1664525 + 1013904223) >>> 0
  return s / 2 ** 32
}
function planted(nA, nB, dim, shared) {
  const A = new Float32Array(nA * dim),
    B = new Float32Array(nB * dim)
  for (let i = 0; i < A.length; i++) A[i] = Math.floor(rnd() * 64)
  for (let i = 0; i < B.length; i++) B[i] = Math.floor(rnd() * 64)
  for (let k = 0; k < shared; k++) for (let d = 0; d < dim; d++) B[k * dim + d] = A[k * dim + d] + Math.floor(rnd() * 3)
  return [A, B]
}
// A case's two images: planted floats, or their bytes (both, or the first alone with
// floats for the second).
function images(nA, nB, shared, kind) {
  let [A, B] = planted(nA, nB, 128, shared)
  // Bytes of the whole range: the sums reach their largest between rows of all 255.
  if (kind !== 'floats') {
    A = Uint8Array.from(A, (v) => v * 4)
    B = Uint8Array.from(B, (v) => Math.min(255, v * 4))
    A.fill(255, 0, 128)
    B.fill(255, 0, 128)
    if (kind === 'bytes, floats') B = descriptorsAsFloat(B)
  }
  return [A, B]
}
// Rows of A for one dispatch of the cases run at once, in blocks of 64.
const BLOCKS_AT_ONCE = 8
// nA, nB, planted, cross-check, kind: growing sizes, uploads under one staging slice in all, one
// kernel after the other, as the two are not on the GPU at once.
const AT_ONCE = [
  [128, 128, 60, true, 'floats'],
  [390, 1500, 200, false, 'floats'],
  [600, 1000, 300, true, 'floats'],
  [900, 700, 300, true, 'bytes, floats'],
  [300, 200, 100, true, 'bytes'],
  [700, 900, 300, false, 'bytes'],
  [1500, 390, 200, true, 'bytes'],
  [2000, 2000, 900, true, 'bytes'],
  [64, 64, 30, false, 'bytes'],
]
// A first pair of each kernel, with more than a quarter of the work of all its cases: the GPU is
// given four times what it has answered (workQueue.js), so then the cases of a kernel are on it
// together, unless it is so slow that they take more than some seconds. One block of rows without
// a cross-check, so that it leaves the working buffers small.
const FIRST = [64, 24_000]
async function atOnce(device) {
  await beginGpuMatchRun({ runId: 'q', cacheBudgetBytes: 256 * 2 ** 20 })
  const inputs = AT_ONCE.map(([nA, nB, shared, cross, kind]) => {
    const [A, B] = images(nA, nB, shared, kind)
    return { nA, nB, shared, cross, kind, A, B, o: { dim: 128, ratioThreshold: 0.8, crossCheck: cross } }
  })
  const cpu = []
  for (const x of inputs) cpu.push(await matchDescriptors(x.A, x.B, x.o))
  Object.defineProperty(device.limits, 'maxComputeWorkgroupsPerDimension', {
    value: BLOCKS_AT_ONCE,
    configurable: true,
  })
  for (const kind of ['floats', 'bytes']) {
    const [descA, descB] = images(...FIRST, 0, kind)
    await matchDescriptorsGpu({
      ...{ runId: 'q', idA: null, idB: null, descA, descB },
      ...{ dim: 128, ratioThreshold: 0.8, crossCheck: false },
    })
  }
  const gpu = await Promise.allSettled(
    inputs.map((x, k) =>
      matchDescriptorsGpu({ runId: 'q', idA: `qa${k}`, idB: `qb${k}`, descA: x.A, descB: x.B, ...x.o }),
    ),
  )
  delete device.limits.maxComputeWorkgroupsPerDimension
  const { retries, unproven } = endGpuMatchRun({ runId: 'q' })
  return inputs.map(({ nA, nB, shared, cross, kind }, k) => {
    const res = gpu[k].value
    const err = gpu[k].reason
      ? String(gpu[k].reason.message ?? gpu[k].reason)
      : retries || unproven
        ? 'a pair was retried'
        : null
    const chunks = Math.ceil(Math.ceil(nA / 64) / BLOCKS_AT_ONCE)
    return {
      ...{ nA, nB, shared, cross, kind, ids: true, atOnce: true, chunks: res?.chunks ?? null },
      cpu: cpu[k].matches.length,
      gpu: res?.matches.length ?? null,
      err,
      // (More on a slow GPU, whose pieces are shorter.)
      ok: !err && res.chunks >= chunks && same(res.matches, cpu[k].matches),
    }
  })
}
const same = (a, b) =>
  a.length === b.length && a.every((m, i) => m.ia === b[i].ia && m.ib === b[i].ib && m.dist === b[i].dist)
window.check = async ({ shifts = false, software = false } = {}) => {
  if (shifts) Object.defineProperty(navigator.gpu, 'wgslLanguageFeatures', { value: new Set() })
  const st = await ensureDevice({ allowSoftware: software })
  const i = st?.info ?? {}
  const out = {
    adapter: st ? `${i.vendor ?? '?'} / ${i.architecture ?? '?'}${st.isFallback ? ' [software]' : ''}` : null,
    limits: st && {
      maxStorage: st.device.limits.maxStorageBufferBindingSize,
      wgStorage: st.device.limits.maxComputeWorkgroupStorageSize,
    },
  }
  const b = await beginGpuMatchRun({ runId: 'p', cacheBudgetBytes: 256 * 2 ** 20 })
  out.begin = b.ok ? 'ok' : b.reason
  out.byteDot = b.byteDot
  const cases = []
  for (const [nA, nB, shared, ids, cross, kind = 'floats'] of [
    [390, 387, 200, false, true, 'bytes'],
    [390, 387, 200, true, true, 'bytes, floats'],
    [65, 1, 1, false, true, 'bytes'],
    [9000, 9000, 3000, true, true, 'bytes'],
    [390, 387, 200, false, true],
    [390, 387, 200, true, true],
    [390, 387, 200, false, false],
    [64, 64, 40, false, true],
    [2000, 2000, 1000, true, true],
    [9000, 9000, 3000, true, true],
  ].filter(([nA]) => !software || nA <= 2000)) {
    const [A, B] = images(nA, nB, shared, kind)
    const o = { dim: 128, ratioThreshold: 0.8, crossCheck: cross }
    const cpu = await matchDescriptors(A, B, o)
    let gpu,
      err = null
    try {
      gpu = await matchDescriptorsGpu({
        runId: 'p',
        idA: ids ? `a${nA}${kind}` : null,
        idB: ids ? `b${nB}${kind}` : null,
        descA: A,
        descB: B,
        ...o,
      })
    } catch (e) {
      err = String(e?.message ?? e)
    }
    cases.push({
      nA,
      nB,
      shared,
      ids,
      cross,
      kind,
      cpu: cpu.matches.length,
      gpu: gpu?.matches?.length ?? null,
      err,
      ok: !err && (kind === 'floats' ? gpu.matches.length === cpu.matches.length : same(gpu.matches, cpu.matches)),
    })
  }
  // A pair that was made again agrees too: that it had to be is a failure of its own.
  const { retries, unproven } = endGpuMatchRun({ runId: 'p' }) ?? {}
  out.again = { retries, unproven }
  cases.push(...(await atOnce(st.device)))
  out.cases = cases
  out.ok = retries === 0 && unproven === 0 && cases.every((c) => c.ok)
  return out
}
window.checkReady = true
