import { nounFor, pluralize } from '../../core/textFormat.js'
import { compareMatchSets } from '../../core/features/nnSelect.js'
import { indexPairs } from '../../core/features/descriptorCache.js'
import { GPU_LEFT_OUT, afterLoss } from '../../core/vramPlan.js'
import { formatBytes } from '../../core/formatBytes.js'
// Per-run router for brute-force descriptor matching on WebGPU, with the WASM
// matcher as the fallback. Owned by `useMatchesStore.matchAll`; one instance per
// run, created only when the user enabled the GPU (Settings ▸ Compute) and the
// matcher is brute-force.
//
// These rules, all logged:
//   • VALIDATE FIRST. The run's first full match — and, separately, its first
//     subset-gate match — runs on both backends, the WASM half on another worker of
//     the pool at the same time as the GPU call, and logs the agreement. The pairs
//     after it go on matching on the GPU meanwhile, but no GPU answer of that kind is
//     used before the verdict: a failed check answers them, and the REST OF THE RUN,
//     on WASM, and the failing pair itself from the WASM result. (Waiting for the
//     check before matching on held every run's GPU for a full WASM match, ~4 s.)
//   • WORK LEFT OUT. A driver can cancel GPU work without a word. Such a pair is found by its
//     records (workers/gpu/matchGpu.js) and matched again there, by itself; the first is
//     logged. A second time is an error of the pair, and heard of like the first.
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
//   • A LOST DEVICE: the run begins again on a new one with half the GPU memory
//     (core/vramPlan.js afterLoss), and the pairs it cost are matched there. After a second
//     loss soon after, its pairs are matched on WASM, and after each of them the browser is
//     asked for a GPU again, without a pause or a timer and one request at a time: the run
//     goes back to it once it gives one, within half the memory again. A loss after that
//     keeps the run on WASM to its end, the runs inside it too. So does a browser that
//     gives no new device after a first loss: that run waits for one as well.
//
// A match that the GPU answered comes back with `onGpu`.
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
 * @returns {Promise<null | { setPairOrder: Function, match: Function, finish: Function }>} null when the GPU
 *   is unavailable (already logged) — the caller then matches on WASM as before.
 */
// Consecutive GPU errors after which a run stops trying the GPU (a lost device).
const GPU_ERRORS_TO_DISABLE = 3

export async function createGpuMatchRun({
  client,
  log,
  cacheBudgetBytes,
  runId = newRunId(),
  shouldCancel = () => false,
  // Of gpuStep.js, with the largest image of the run (matchGpu.js beginGpuMatchRun) and
  // what hears of a lost device.
  limits = null,
  largest = null,
  onLoss = () => {},
  // Where lost devices left the whole matching run, shared with the runs inside it (the
  // passes that detect photos again): `vramLimit`; `away`, on the CPU until the browser gives
  // a GPU again; `returned`, it had done so; `ended`, it stays on the CPU. `resumed`: `away`
  // is that of the stopped run that this one continues.
  lostGpu = {},
  // The GPU gets one piece of work at a time (workers/gpu/workQueue.js): a device was lost, or
  // left work out, before this run. From the first one in the run it does so as well, and
  // `onLeftOut` hears of work left out.
  careful = false,
  onLeftOut = () => {},
  // Hears that the run is on the GPU again, with what `client.begin` answered.
  onBack = () => {},
  // Hears why the rest of the run is matched on the CPU (core/leftGpu.js `cause`), and
  // whether the run goes back once the browser gives a GPU again.
  onLeft = () => {},
  // Hears why the run gets no GPU at all (the same causes), which then is null.
  onRefused = () => {},
  // Weighs the two processors in this run: hears `{ checks, answers }` (core/rateProbe.js
  // rateOfChecks) and → null to hear more, else the processor of the rest of the run
  // ('wasm': the pairs not yet sent go to the CPU). Of full matches of byte descriptors
  // alone: both give those bit for bit (core/features/siftDescriptors.js), while float ones
  // can differ in a match or two, so their pairs stay where they are. Not after a lost
  // device, whose GPU is not the one that was weighed.
  onWeigh = null,
  // The full matches that the GPU must still have to answer for its answers to say what it
  // can do: as many as the CPU's workers that are weighed against it.
  queued = 1,
  now = Date.now,
}) {
  // A failure of the GPU, which Report a problem lists.
  const logFailure = (text) => log(text, 'warn', { fallback: true })
  // Without its limits (no GPU to read them from), the one that lost devices left.
  let vramBytes = limits?.vramBytes ?? lostGpu.vramLimit ?? null
  let lastLossAt = limits?.lastLossAt ?? null
  // `again`: a run that waits for the GPU asks the browser for it now.
  const begin = async (again = false) => {
    try {
      return await client.begin({
        runId,
        cacheBudgetBytes,
        ...(vramBytes && { vramBytes }),
        ...(largest && { largest }),
        ...(again && { again }),
        ...((careful || lastLossAt != null || lostGpu.vramLimit != null) && { careful: true }),
      })
    } catch (err) {
      return { ok: false, reason: err?.message ?? String(err) }
    }
  }
  if (lostGpu.ended) {
    log('The lost GPU keeps this matching run on the CPU (WASM) to its end', 'info')
    onRefused('device-lost')
    return null
  }
  // Asking later changes nothing of this.
  const forGood = (answer) => answer?.cause === 'too-small' || answer?.cause === 'shader'
  // Only the first run of a continued one starts on the wait of the stopped run.
  const resumed = lostGpu.resumed
  lostGpu.resumed = false
  let init = await begin(!!lostGpu.away)
  if (!init?.ok && (!lostGpu.away || forGood(init))) {
    lostGpu.ended = !!lostGpu.away
    lostGpu.away = false
    logFailure(
      `The GPU is not available (${init?.reason ?? 'no reason given'}): nearest neighbours are matched on the CPU (WASM)`,
    )
    onRefused(init?.cause ?? 'gpu-failed')
    return null
  }
  let described = false
  const describeBackend = () => {
    if (described) return
    described = true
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
    if (init.plannedBytes)
      log(
        `GPU matching: planned GPU memory ${formatBytes(init.plannedBytes)}, largest buffer ${formatBytes(init.bufferBytes)}`,
        'info',
      )
  }
  let toTell = null // the answer the run is back with, until a call is sent there
  if (init?.ok) {
    // A GPU that an earlier part of the matching run waited for.
    const backInThisRun = lostGpu.away && !resumed
    lostGpu.away = false
    describeBackend()
    if (backInThisRun) {
      lostGpu.returned = true
      toTell = init
    }
  } else onLeft(init?.cause ?? 'no-adapter', true)

  const sent = new Set()
  const gates = { full: null, gate: null }
  const validation = { full: null, gate: null }
  const counts = { full: 0, gate: 0 }
  let fallbacks = 0
  // GPU errors since its last success (GPU_ERRORS_TO_DISABLE moves the run to WASM).
  let errorsInARow = 0
  let resends = 0
  let firstError = null
  let unproven = 0 // the pairs that the GPU had to be asked for twice
  let disabledReason = null
  // The checked pairs and what the GPU answered after their check, until it is weighed.
  const checks = [],
    answers = []
  let moved = false // the CPU was weighed faster: no more byte pairs go to the GPU
  function weigh() {
    if (!onWeigh || generation || lostGpu.away || lostGpu.returned) return
    const processor = onWeigh({ checks, answers })
    if (processor == null) return
    onWeigh = null
    if (processor !== 'wasm') return
    moved = true
    onLeft('cpu-faster')
  }
  // A pair list not yet sent: it goes with the next GPU call.
  let order = null
  // `pairs`: image records, in the order the run takes them.
  // The last list's pairs, for a run begun again: the client gives a sent index away.
  let lastPairs = null
  const setPairOrder = (pairs) => {
    lastPairs = pairs
    order = indexPairs(pairs)
  }

  // A lost device: the run begun again on a new one. Calls of the lost run share that
  // (`generation` counts the runs begun again); false: no new run, the pairs fall back.
  let generation = 0
  let restarting = null
  let gaveUp = false
  // What the worker holds of the descriptors and the pair list goes to the new run again.
  const startAfresh = () => {
    sent.clear()
    order = lastPairs && indexPairs(lastPairs)
    generation++
  }
  // The pairs are matched on the CPU until the browser gives a GPU again; `what`: why.
  const waitForGpu = (what) => {
    lostGpu.away = true
    logFailure(
      `${what}: the pairs are matched on the CPU (WASM) until the browser gives a GPU again, and there within ` +
        `${formatBytes(vramBytes)} of GPU memory`,
    )
    onLeft('device-lost', true)
  }
  const restart = async (reason) => {
    const at = now()
    const { vramBytes: half, next } = afterLoss({
      limitBytes: vramBytes,
      plannedBytes: init.plannedBytes,
      atLeastBytes: limits?.atLeastBytes,
      lastLossAt,
      returned: !!lostGpu.returned,
      now: at,
    })
    lastLossAt = at
    if (half) vramBytes = half
    // A run that GPU errors took off the GPU before does not wait for it.
    const wait = next === 'wait' && !disabledReason
    // Before the limit is told, so that the journal gets both at once.
    if (wait) lostGpu.away = true
    onLoss({ at, vramBytes: half })
    if (wait) {
      waitForGpu(`The GPU device was lost again (${reason})`)
      return false
    }
    if (next !== 'device') {
      lostGpu.ended ||= next === 'processor'
      disable(`the GPU device was lost again (${reason})`, 'device-lost')
      return false
    }
    logFailure(
      `The GPU device was lost (${reason}): matching goes on on a new one, within ${formatBytes(half)} of GPU memory`,
    )
    await client.end({ runId }).catch(() => null)
    const answer = await begin()
    if (answer?.ok) {
      init = answer
      startAfresh()
      return true
    }
    // A request that was refused or failed is no further loss: the run waits with the limit
    // it has. One that a Cancel ended changes nothing.
    if (!shouldCancel() && !disabledReason && !forGood(answer))
      waitForGpu(`The browser gave no new GPU device (${answer?.reason ?? 'no reason given'})`)
    return false
  }
  // While the run waits for the GPU: asked after each pair matched on WASM, one request at a
  // time. The pairs under way end where they are.
  let asking = null
  let ended = false
  const askAgain = () => {
    if (!lostGpu.away || asking || ended) return
    asking = begin(true)
      .then((answer) => {
        if (ended) {
          // The request was still open as the run ended: the run it began is ended too.
          if (answer?.ok) client.end({ runId }, { cancelled: true }).catch(() => null)
          return
        }
        if (!lostGpu.away) return
        if (answer?.ok) {
          init = answer
          startAfresh()
          errorsInARow = 0
          gaveUp = false
          lostGpu.away = false
          lostGpu.returned = true
          describeBackend()
          toTell = init
        } else if (forGood(answer)) {
          disable(`the GPU that the browser gives again cannot run it: ${answer.reason}`, answer.cause)
        }
      })
      .finally(() => (asking = null))
  }
  const recover = async (of, reason) => {
    if (of !== generation) return true
    // One loss for all the calls that see it, also where no new device follows it.
    if (gaveUp || lostGpu.away) return false
    restarting ??= restart(reason).finally(() => (restarting = null))
    const again = await restarting
    gaveUp ||= !again
    return again
  }

  // A pair that the GPU had to be asked for twice.
  const noteLeftOut = () => {
    careful = true
    if (unproven++) return
    onLeftOut()
    logFailure(
      'The GPU left out work of a pair and reported no error (its driver may have cancelled it): the pair is ' +
        'matched again by itself, and the GPU gets one piece of work at a time from here on. Later ones are ' +
        'counted, not logged',
    )
  }
  const heard = (answer) => {
    if (answer?.unproven) noteLeftOut()
    return answer
  }

  // `send()` on the GPU, once more on the new run where the one it ran on was lost.
  async function onGpu(send) {
    for (let tries = 0; ; tries++) {
      if (restarting) await restarting
      checkCancel()
      const of = generation
      let res
      try {
        res = await send()
      } catch (err) {
        // A call of a run that was ended to begin again: once more on the new one.
        if (tries || (of === generation && !restarting)) throw err
        continue
      }
      if (!res?.lost) return res
      // Recovered before the tries are counted, so that a second loss is heard of too.
      if (!(await recover(of, res.lost)) || tries) throw new Error(res.lost)
    }
  }

  const disable = (reason, cause) => {
    if (disabledReason) return
    disabledReason = reason
    // A run that waited for the GPU stops: this one is not to be used.
    if (lostGpu.away) {
      lostGpu.away = false
      lostGpu.ended = true
    }
    logFailure(`GPU matching failed: ${reason}; the rest of this run matches on the CPU (WASM)`)
    onLeft(cause)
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
  // GPU worker), so the GPU goes on matching the pairs after it meanwhile. Timed, and it
  // never rejects: a failure comes back as { error }, for the validator to raise.
  const startCheck = (descA, descB, o) => {
    const t0 = performance.now()
    let workerMs = null // the worker's own time, without the wait for it
    const onTiming = (t) => (workerMs = t.workerMs)
    return Promise.resolve()
      .then(() => client.cpuMatch(descA, descB, o, { onTiming, moved }))
      .then(
        (res) => ({ res, ms: performance.now() - t0, workerMs }),
        (error) => ({ error }),
      )
  }

  async function match(
    descA,
    descB,
    { idA = null, idB = null, dim, ratioThreshold, crossCheck, kind = 'full' },
    hooks,
  ) {
    const o = { dim, ratioThreshold, crossCheck }
    const cpu = async () => {
      checkCancel()
      // (`moved`: the GPU's worker is free for the CPU's pairs.)
      const res = await client.cpuMatch(descA, descB, o, { ...hooks, moved })
      askAgain()
      return res
    }
    checkCancel()
    // A pair that counts in the weighing, and that a move takes to the CPU.
    const bytes = descA instanceof Uint8Array && descB instanceof Uint8Array
    const weighed = bytes && kind === 'full'
    if (disabledReason || lostGpu.away || (moved && bytes)) return await cpu()
    // The pair's work: its multiply-adds.
    const units = (descA.length * descB.length) / dim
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
        res = await onGpu(async () => {
          const first = {
            ...base,
            descA: needsBuf(idA) ? descA : null,
            descB: needsBuf(idB) ? descB : null,
            ...(order && { order }),
          }
          order = null
          if (toTell) {
            onBack(toTell)
            toTell = null
          }
          const answer = heard(await client.gpuMatch(first, hooks))
          if (!answer?.needs) return answer
          resends++
          const second = heard(await client.gpuMatch({ ...base, descA, descB }, hooks))
          if (second?.needs) throw new Error(`descriptor cache miss after resend (${second.needs.join(', ')})`)
          return second
        })
        if (idA != null) sent.add(idA)
        if (idB != null) sent.add(idB)
        errorsInARow = 0
        // Those since the check: while it ran, the GPU's answers were held and it idled. And
        // those of a GPU with work waiting: one that the run does not keep busy (a gate that
        // stops most pairs, verification, storage, a page held up) is not slow for that, so
        // the time starts again where the queue runs down. Times of the GPU's worker.
        if (onWeigh && weighed && checks.length) {
          if (!(res.waiting >= queued)) answers.length = 0
          else {
            answers.push({ units, at: res.at })
            weigh()
          }
        }
      } catch (err) {
        checkCancel()
        if (err?.code === GPU_LEFT_OUT) noteLeftOut()
        fallbacks++
        errorsInARow++
        const msg = err?.message ?? String(err)
        if (!firstError) {
          firstError = msg
          logFailure(
            `GPU matching failed on a pair: ${msg}; the pair is matched on the CPU (WASM), later failures are counted, not logged`,
          )
        }
        // A device that is waited for is no error of the pair, and a check that it cut off
        // is made again on a later pair.
        if (lostGpu.away) {
          if (check) gates[kind] = null
        } else if (check)
          disable(
            `GPU failed on its first ${kind === 'gate' ? 'subset-gate' : 'full'} match`,
            gaveUp ? 'device-lost' : 'gpu-failed',
          )
        // A lost device fails every later call too: after a few in a row, stop trying it
        // for this run rather than paying a failed GPU call before each pair's WASM match.
        else if (errorsInARow >= GPU_ERRORS_TO_DISABLE)
          disable(
            `${errorsInARow} GPU errors in a row (the device may have been lost; last: ${msg})`,
            gaveUp ? 'device-lost' : 'gpu-errors',
          )
        const checked = check ? await check : null
        checkCancel()
        if (!checked?.res) return await cpu()
        askAgain()
        return checked.res
      }
      // A GPU answer is used once its kind has passed the check; until then it waits for
      // the verdict, and is answered on WASM if the check failed.
      for (;;) {
        if (passed[kind]) {
          counts[kind]++
          return { ...res, onGpu: true }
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
            cpuMs: checked.ms,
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
            if (!v.pass)
              disable(
                `GPU/WASM disagreement on the first ${kind === 'gate' ? 'subset-gate' : 'full'} match`,
                'gpu-check',
              )
          }
          if (!v.pass) return { ...checked.res, validation: v, backend: 'wasm' }
          if (weighed) checks.push({ units, gpuMs: v.gpuMs ?? 0, cpuMs: checked.workerMs ?? checked.ms })
          counts[kind]++
          return { ...res, validation: v, onGpu: true }
        }
        await gates[kind]
        checkCancel()
      }
    } finally {
      release?.()
    }
  }

  // `cancelled`: a Cancel ends the workers that held a job of the run, and the GPU worker
  // that held none lives on with the run's buffers, so the run is ended there all the same
  // (computeClient matchGpuEnd).
  async function finish({ cancelled = false } = {}) {
    // Not waited for, a request under way may never be answered, also after a Cancel.
    ended = true
    const cache = await client.end({ runId }, { cancelled }).catch(() => null)
    const backend = fallbacks || disabledReason || lostGpu.away || lostGpu.returned ? 'gpu→wasm' : 'gpu'
    const parts = [
      `${counts.full} full + ${counts.gate} subset-gate ${nounFor(counts.full + counts.gate, 'match', 'matches')} on GPU`,
    ]
    if (fallbacks) parts.push(`${fallbacks} fell back to WASM after a GPU error (first: ${firstError})`)
    if (disabledReason) parts.push(`run moved to WASM: ${disabledReason}`)
    if (unproven) parts.push(`${pluralize(unproven, 'pair')} matched again whose work the GPU had left out`)
    if (moved) parts.push('the pairs left after the check matched on WASM, which is faster here')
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
      adapter: init?.adapter,
      gpuMatches: { ...counts },
      fallbacks,
      firstError,
      disabledReason,
      validation: { ...validation },
      cache,
    }
  }

  return {
    plannedBytes: init?.plannedBytes,
    adapter: init?.adapter,
    setPairOrder,
    match,
    finish,
    // Whether the run was weighed to the CPU: its worker of the GPU is then like the others.
    get moved() {
      return moved
    },
  }
}
