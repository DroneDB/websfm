import { nounFor, pluralize } from '../../core/textFormat.js'
import { compareMatchSets } from '../../core/features/nnSelect.js'
import { indexPairs } from '../../core/features/descriptorCache.js'
import { CPU, GPU } from '../../core/computeDecision.js'
// Per-run router for brute-force descriptor matching on WebGPU, with the WASM
// matcher as the fallback. Owned by `useMatchesStore.matchAll`; one instance per
// run, created only when the user enabled the GPU (Settings ▸ Compute) and the
// matcher is brute-force.
//
// Three rules, all logged:
//   • VALIDATE FIRST. The run's first full match — and, separately, its first
//     subset-gate match — runs on both backends, the WASM half on another worker of
//     the pool at the same time as the GPU call, and logs the agreement. The pairs
//     after it go on matching on the GPU meanwhile, but no GPU answer of that kind is
//     used before the verdict: a failed check answers them, and the REST OF THE RUN,
//     on WASM, and the failing pair itself from the WASM result. (Waiting for the
//     check before matching on held every run's GPU for a full WASM match, ~4 s.)
//   • PER-PAIR FALLBACK. Any GPU error answers that pair on WASM; the first error is
//     logged, later ones are counted into the end-of-run summary. A CANCELLED run is
//     the exception: Cancel hard-terminates the pool, so every in-flight GPU call
//     rejects — falling back would spawn a fresh pool and run those pairs on WASM
//     after the user asked to stop. Once `shouldCancel()` is true, match() throws.
//   • SEND DESCRIPTORS ONCE. The GPU worker caches each image's descriptors for the
//     run, so a pair carries only uuids once both images were uploaded; a cache miss
//     (an eviction) comes back as `{ needs }` and the pair is resent with buffers.
//     Subset-gate samples are per image too (pairMatch.js gateSample), cached under
//     `<uuid>@gate<size>`. The worker is told the order of the pairs (setPairOrder), so
//     a full cache drops what is used furthest ahead.
//
// The CPU may match pairs of the same run beside the GPU (matchCompute.js): those never
// come through here.
//
// `client` is injected (computeClient in the app, a fake in tests):
//   { begin(opts), gpuMatch(args, hooks), end(opts), cpuMatch(descA, descB, opts, hooks) }

const MiB = 2 ** 20
// A failed GPU/WASM agreement check counts only when either side found this many matches.
const MIN_VALIDATE_MATCHES = 20

function newRunId() {
  return globalThis.crypto?.randomUUID?.() ?? `run-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function describeValidation(kind, v) {
  const pct = (v.share * 100).toFixed(2)
  return (
    `GPU validate (${kind === 'gate' ? 'subset-gate' : 'full'} match, ${v.nA}×${v.nB} kp): ` +
    `WASM ${v.nCpu} / GPU ${v.nGpu} matches, ${v.common} shared (${pct}% of the larger set; ` +
    `≥99% and count within ±${v.countSlack} required) — ${v.pass ? 'PASS' : 'FAIL'}; ` +
    `GPU ${Number(v.gpuMs ?? 0).toFixed(1)} ms vs WASM ${Number(v.cpuMs ?? 0).toFixed(0)} ms`
  )
}

/**
 * @returns {Promise<null | { setPairOrder: Function, match: Function, stats: Function, lost: Function,
 *   discard: Function, finish: Function }>} null when the GPU is unavailable (already logged) — the
 *   caller then matches on WASM as before.
 */
// Consecutive GPU errors after which a run stops trying the GPU (a lost device).
const GPU_ERRORS_TO_DISABLE = 3

export async function createGpuMatchRun({
  client,
  log,
  cacheBudgetBytes,
  runId = newRunId(),
  shouldCancel = () => false,
}) {
  let init
  try {
    init = await client.begin({ runId, cacheBudgetBytes })
  } catch (err) {
    init = { ok: false, reason: err?.message ?? String(err) }
  }
  if (!init?.ok) {
    log(
      `The GPU is not available (${init?.reason ?? 'no reason given'}): nearest neighbours are matched on the CPU (WASM)`,
      'warn',
    )
    return null
  }
  const g = init.geometry
  log(
    `GPU matching: backend = WebGPU (${init.adapter}) — brute-force nearest neighbours on ${g.tileA}×${g.tileB} tiles ` +
      `(${g.workgroup} threads, ${g.microTile} per thread, k-chunk ${g.kChunk}), ` +
      `≤${(init.macPerDispatch / 1e9).toFixed(1)} GMAC per dispatch; descriptor cache ${Math.round(init.budgetBytes / MiB)} MB ` +
      `(requested ${Math.round(cacheBudgetBytes / MiB)} MB), stored SIFT as bytes with integer dot products ` +
      `(${init.byteDot}); ratio test and mutual nearest neighbours in JS. ` +
      'Verification stays on WASM.',
    'info',
  )

  const sent = new Set()
  const gates = { full: null, gate: null }
  const validation = { full: null, gate: null }
  const counts = { full: 0, gate: 0 }
  let fallbacks = 0
  // Descriptor comparisons (rows of A × rows of B) the GPU has done, for its rate, and in
  // how many matches.
  let compared = 0,
    matched = 0
  // GPU errors since its last success (GPU_ERRORS_TO_DISABLE moves the run to WASM).
  let errorsInARow = 0
  let resends = 0
  let firstError = null
  let disabledReason = null
  // A pair list not yet sent: it goes with the next GPU call.
  let order = null
  // `pairs`: image records, in the order the run takes them.
  const setPairOrder = (pairs) => {
    order = indexPairs(pairs)
  }

  const disable = (reason) => {
    if (disabledReason) return
    disabledReason = reason
    log(`GPU matching failed: ${reason}; the rest of this run matches on the CPU (WASM)`, 'warn')
  }

  const checkCancel = () => {
    if (shouldCancel()) throw new Error('matching cancelled')
  }

  // A failed check on a pair with almost no matches is too little evidence to judge the
  // GPU by (one match either way is 0 % or 100 % agreement), so it is inconclusive and
  // the NEXT pair of that kind validates instead; pairs waiting on the gate keep waiting
  // for a verdict. A broken GPU still fails on that next pair: the 2026-10 Vulkan/NVIDIA
  // miscompile (match.wgsl) showed as WASM 1 / GPU 0 on Iceland's first pair and as
  // WASM 63 / GPU 0 on Casa Grande's.
  const conclusive = (v) => v.pass || Math.max(v.nCpu ?? 0, v.nGpu ?? 0) >= MIN_VALIDATE_MATCHES
  const validated = { full: false, gate: false }
  // Whether its kind passed (a conclusive check that agreed).
  const passed = { full: false, gate: false }

  // The check's WASM half, on a pool worker beside the GPU call (cpuMatch keeps off the
  // GPU worker), so the GPU goes on matching the pairs after it meanwhile. It never
  // rejects: a failure comes back as { error }, for the validator to raise.
  const startCheck = (descA, descB, o) =>
    Promise.resolve()
      .then(() => client.cpuMatch(descA, descB, o))
      .then(
        (res) => ({ res: { ...res, backend: CPU } }),
        (error) => ({ error }),
      )

  // → the matcher's result, with the `backend` it is from (GPU or CPU).
  async function match(
    descA,
    descB,
    { idA = null, idB = null, dim, ratioThreshold, crossCheck, kind = 'full' },
    hooks,
  ) {
    const o = { dim, ratioThreshold, crossCheck }
    const cpu = async () => {
      checkCancel()
      return { ...(await client.cpuMatch(descA, descB, o, hooks)), backend: CPU }
    }
    checkCancel()
    if (disabledReason) return await cpu()
    // The validator of its kind: the first pair, or a later one when a check was
    // inconclusive. Its WASM match starts at once, beside its GPU call.
    let check = null
    let release = null
    const claim = () => {
      gates[kind] = new Promise((resolve) => {
        release = resolve
      })
      check = startCheck(descA, descB, o)
    }
    if (!validated[kind] && !gates[kind]) claim()
    try {
      let res
      try {
        const base = { runId, idA, idB, dim, ratioThreshold, crossCheck }
        const needsBuf = (id) => id == null || !sent.has(id)
        const first = {
          ...base,
          descA: needsBuf(idA) ? descA : null,
          descB: needsBuf(idB) ? descB : null,
          ...(order && { order }),
        }
        order = null
        res = await client.gpuMatch(first, hooks)
        if (res?.needs) {
          resends++
          res = await client.gpuMatch({ ...base, descA, descB }, hooks)
          if (res?.needs) throw new Error(`descriptor cache miss after resend (${res.needs.join(', ')})`)
        }
        if (idA != null) sent.add(idA)
        if (idB != null) sent.add(idB)
        errorsInARow = 0
        compared += (res.nA ?? 0) * (res.nB ?? 0)
        matched++
      } catch (err) {
        checkCancel()
        fallbacks++
        errorsInARow++
        const msg = err?.message ?? String(err)
        if (!firstError) {
          firstError = msg
          log(
            `GPU matching failed on a pair: ${msg}; the pair is matched on the CPU (WASM), later failures are counted, not logged`,
            'warn',
          )
        }
        if (check) disable(`GPU failed on its first ${kind === 'gate' ? 'subset-gate' : 'full'} match`)
        // A lost device fails every later call too: after a few in a row, stop trying it
        // for this run rather than paying a failed GPU call before each pair's WASM match.
        else if (errorsInARow >= GPU_ERRORS_TO_DISABLE)
          disable(`${errorsInARow} GPU errors in a row (the device may have been lost; last: ${msg})`)
        const checked = check ? await check : null
        checkCancel()
        return checked?.res ?? (await cpu())
      }
      // A GPU answer is used once its kind has passed the check; until then it waits for
      // the verdict, and is answered on WASM if the check failed.
      for (;;) {
        if (passed[kind]) {
          counts[kind]++
          return { ...res, backend: GPU }
        }
        // A check that failed sends every later answer to WASM, whatever else happened.
        if (disabledReason || (validated[kind] && !passed[kind])) return await cpu()
        if (!check && !validated[kind] && !gates[kind]) claim()
        if (check) {
          const checked = await check
          checkCancel()
          if (checked.error) {
            // The CPU half failed, not the GPU: the next pair checks instead.
            gates[kind] = null
            throw checked.error
          }
          const v = {
            ...compareMatchSets(checked.res.matches, res.matches),
            gpuMs: res.gpuMs,
            // The worker's own time of the match: not its queue, nor the start of its WASM.
            cpuMs: checked.res.ms,
            nA: res.nA,
            nB: res.nB,
          }
          validation[kind] = v
          if (!conclusive(v)) {
            log(
              `${describeValidation(kind, v)} — inconclusive (fewer than ${MIN_VALIDATE_MATCHES} matches), ` +
                'validating on the next pair',
              'info',
            )
            gates[kind] = null // the next caller (or a waiter) becomes the validator
          } else {
            validated[kind] = true
            passed[kind] = v.pass
            log(describeValidation(kind, v), v.pass ? 'info' : 'error')
            if (!v.pass) disable(`GPU/WASM disagreement on the first ${kind === 'gate' ? 'subset-gate' : 'full'} match`)
          }
          if (!v.pass) return { ...checked.res, validation: v }
          counts[kind]++
          return { ...res, validation: v, backend: GPU }
        }
        await gates[kind]
        checkCancel()
      }
    } finally {
      release?.()
    }
  }

  // What says how fast the two processors are: the comparisons the GPU has done, and the
  // check's pair with its WASM time (the full match's where there is one, the gate's else).
  const stats = () => {
    const check = validation.full ?? validation.gate
    return { compared, matched, check: check && { ...check, full: !!validation.full } }
  }
  // Whether the run no longer uses the GPU.
  const lost = () => !!disabledReason

  // Free the run's GPU buffers without a summary: the run does not use the GPU after all.
  const discard = async () => {
    await client.end({ runId }, { cancelled: false }).catch(() => null)
  }

  // `cancelled`: a Cancel ends the workers that held a job of the run, and the GPU worker
  // that held none lives on with the run's buffers, so the run is ended there all the same
  // (computeClient matchGpuEnd).
  async function finish({ cancelled = false } = {}) {
    const cache = await client.end({ runId }, { cancelled }).catch(() => null)
    const backend = fallbacks || disabledReason ? 'gpu→wasm' : 'gpu'
    const parts = [
      `${counts.full} full + ${counts.gate} subset-gate ${nounFor(counts.full + counts.gate, 'match', 'matches')} on GPU`,
    ]
    if (fallbacks) parts.push(`${fallbacks} fell back to WASM after a GPU error (first: ${firstError})`)
    if (disabledReason) parts.push(`run moved to WASM: ${disabledReason}`)
    if (cache) {
      parts.push(
        `cache ${pluralize(cache.uploads, 'upload')} / ${(cache.uploadBytes / MiB).toFixed(0)} MB, ` +
          `${pluralize(cache.hits, 'hit')}, ${pluralize(cache.misses, 'miss', 'misses')} → ${pluralize(resends, 'resend')}, ${pluralize(cache.evictions, 'eviction')}, ` +
          `peak ${(cache.peakBytes / MiB).toFixed(0)} MB, working buffers ${(cache.workingBytes / MiB).toFixed(0)} MB`,
      )
      if (cache.retries) parts.push(`${pluralize(cache.retries, 'pair')} tried again after a GPU error`)
      parts.push(
        `GPU kernel+readback ${(cache.gpuMs / 1000).toFixed(2)}s, JS selection ${(cache.selectMs / 1000).toFixed(2)}s (summed)`,
      )
    }
    log(`Matching GPU summary: ${parts.join('; ')}`, fallbacks || disabledReason ? 'warn' : 'info')
    return {
      backend,
      gpuRequested: true,
      adapter: init.adapter,
      gpuMatches: { ...counts },
      fallbacks,
      firstError,
      disabledReason,
      validation: { ...validation },
      cache,
    }
  }

  return { engine: init.engine, setPairOrder, match, stats, lost, discard, finish }
}
