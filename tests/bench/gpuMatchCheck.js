// GPU vs WASM brute-force matching on planted descriptors (scripts/bench/checks/gpu-match-check.mjs,
// tests/browser/gpu-match.spec.js). `check({ shifts: true })` hides the language feature of
// the packed dot product first, so the byte cases run the kernel's fallback; one kernel a
// page load. `software` takes a software adapter, and then leaves out the largest cases.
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
    let [A, B] = planted(nA, nB, 128, shared)
    // Bytes of the whole range: the sums reach their largest between rows of all 255.
    if (kind !== 'floats') {
      A = Uint8Array.from(A, (v) => v * 4)
      B = Uint8Array.from(B, (v) => Math.min(255, v * 4))
      A.fill(255, 0, 128)
      B.fill(255, 0, 128)
      if (kind === 'bytes, floats') B = descriptorsAsFloat(B)
    }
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
  out.cases = cases
  out.ok = cases.every((c) => c.ok)
  endGpuMatchRun({ runId: 'p' })
  return out
}
window.checkReady = true
