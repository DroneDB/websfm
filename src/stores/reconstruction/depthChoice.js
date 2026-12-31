// Which method and processor a depth-map run takes on this computer (core/
// computeDecision.js chooseDepthMethod), measuring what the machine profile lacks first.
// The profile stays in this browser (stores/stepDecision.js).

import { CPU, GPU, REASONS, chooseDepthMethod, ratesFor } from '../../core/computeDecision.js'
import { depthStep } from '../../core/dense/depthDecision.js'
import { qualityToMaxDim } from '../../core/dense/depthMap.js'
import { depthVramMap } from '../../core/dense/depthVramMap.js'
import { planDepthVram } from '../../core/vramPlan.js'
import { rateEntry, rateOf } from '../../core/rateProbe.js'
import { COMPUTE_TUNING, DENSE_TUNING } from '../../core/tuning.js'
import { requestGpuAdapter } from '../../workers/gpu/deviceAdapter.js'
import { depthBackend, isAbort } from '../../workers/computeClient.js'
import { applyTuningOverrides } from '../tuningOverrides.js'
import { createGpuRunLimits } from '../gpuStep.js'
import { FORCED, keepRates, knownProfile, machineFor } from '../stepDecision.js'

// The units a second of a processor none of whose calls ended: any other speed beats it.
const NOTHING_REACHED = 1

// What the log says of a measurement: the speed, or that there is none, and what was timed
// for it.
function measuredText(method, processor, rate, { whole, samples = [], warmMs = 0 }) {
  const n = (v, digits = 3) => v.toLocaleString('en', { maximumSignificantDigits: digits })
  const calls = samples.map((s) => `${n(s.width, 5)}×${n(s.height, 5)} px in ${n(s.ms / 1000, 2)} s`).join(', ')
  const what = `the ${method === 'full' ? 'Full' : 'Fast'} method on the ${processor}`
  return (
    (rate
      ? `Depth maps: measured ${what}: ${n(rate / 1e6)} million pixel-views a second` +
        (whole ? ' on a whole photo' : ' on a crop, which tells no time')
      : `Depth maps: ${what} gave no speed in the time limit`) +
    ` (first call ${n(warmMs / 1000, 2)} s, not counted; then ${calls || 'no call that ended'})`
  )
}

// Of `rates` (ratesFor's) what is known of the GPU, or null.
function gpuAlone(rates) {
  if (!rates) return null
  const of = Object.entries(rates).map(([k, v]) => [k, v && typeof v === 'object' ? { gpu: v.gpu } : v])
  return { ...Object.fromEntries(of), cpu: null }
}

// What is known of a side, as rateEntry takes it.
const knownSide = (rates, side) => ({
  rate: rates?.[side] ?? null,
  late: rates?.late?.[side],
  crop: rates?.crop?.[side],
  size: rates?.size?.[side],
})

/**
 * @param {object} o
 * @param {string} o.selected   Depth Maps ▸ Method: 'auto' | 'full' | 'fast'
 * @param {boolean} o.useGpu    the GPU is asked for and usable here
 * @param {object} o.info       the depth worker's { engine }
 * @param {(method: string) => object} o.work  decide()'s work of a method (depthWork),
 *        with `maps`, the number of maps
 * @param {Function} [o.measure] (method, processor, limitMs, firstLimitMs, wholeMs) → what
 *        core/rateProbe.js timeSizes tells. Without it nothing is measured: the choice follows what the
 *        profile has.
 * @param {number} [o.forTime] the pixels of the maps that a time is asked for, which only a
 *        whole photo tells, no far smaller one: one is timed wherever the limit takes it, also
 *        where the GPU's speed on a crop is known
 * @returns {Promise<{ method, backend, reason, rates, adapter, decision, key, abandoned }>}
 *        `rates`: what is known of the method's speed (computeDecision.js ratesFor), or null;
 *        `key`: the machine profile's; `abandoned`: a GPU call of a measurement did not end
 */
export async function chooseDepthRun({
  selected = 'auto',
  useGpu,
  info,
  work,
  measure = null,
  forTime = 0,
  onMeasure,
  slowGpuMs = DENSE_TUNING.gpuProbeMs,
  log,
}) {
  const flags = applyTuningOverrides('compute', COMPUTE_TUNING, (m) => log(m, 'info', 'Dense'))
  const { name, key } = await machineFor(info.engine, await requestGpuAdapter())
  const processors = useGpu ? [GPU, CPU] : [CPU]
  const planned = { full: work('full'), fast: work('fast') }
  const workOf = (method) => ({ ...planned[method], processors, ...(forTime && { size: forTime }) })
  const works = { full: workOf('full'), fast: workOf('fast') }
  const forced = (flag) => ({ forced: FORCED[flags.force[flag]] ?? null }) // the debug flags
  const budgets = { full: forced('depthFull'), fast: forced('depthFast') }
  let profile = knownProfile(key)
  // Measured with another number of CPU workers, as at a detail whose maps take less memory, the
  // speed of the GPU holds all the same.
  const ratesOf = (method) =>
    ratesFor(depthStep(method), works[method], profile) ??
    gpuAlone(ratesFor(depthStep(method), { ...works[method], workers: undefined }, profile))
  const pick = () => {
    // A speed of the CPU alone, from a run with the GPU off, says nothing of the GPU: such a
    // method is not measured, which is not a GPU that passed its limit or failed.
    const known = (method) => {
      const r = ratesOf(method)
      return !useGpu || r?.gpu > 0 || r?.late?.gpu > 0 || r?.failed?.gpu
    }
    const rates = {}
    for (const method of ['full', 'fast']) {
      const { workers, unitCost } = works[method]
      const of = ratesOf(method)
      if (of && known(method)) rates[depthStep(method)] = { ...of, workers, unitCost }
    }
    return chooseDepthMethod(selected, works, { ...profile, rates }, budgets)
  }

  const cpuFailed = new Set() // the methods the CPU could not be measured on
  let abandoned = false // a GPU call that did not end
  const measureSide = async (method, side) => {
    const known = ratesOf(method)
    const again = known?.small?.[side] || (forTime && side === 'gpu' && known?.crop?.gpu)
    if (!measure || (known?.[side] > 0 && !again) || known?.late?.[side] > 0) return
    if (side === 'gpu' ? known?.failed?.gpu : cpuFailed.has(method)) return
    onMeasure?.()
    const limitMs = flags.measureLimitS * 1000
    const wholeMs = forTime ? limitMs : undefined
    let timed
    try {
      timed = await measure(method, side === 'gpu' ? GPU : CPU, limitMs, flags.measureFirstCallS * 1000, wholeMs)
    } catch (err) {
      if (isAbort(err)) throw err
      timed = { failed: String(err?.message || err) }
    }
    // The CPU's lanes compute one map each.
    const parallel = side === 'cpu' ? works[method].workers : 1
    const processor = side.toUpperCase()
    const failure = timed.failed
    if (side === 'gpu' && failure == null && !timed.done) abandoned = true
    if (timed.error != null)
      log(`Depth maps: the ${processor} could not be timed on a whole photo (${timed.error})`, 'warn', 'Dense')
    if (failure != null) log(`Depth maps: the ${processor} could not be measured (${failure})`, 'warn', 'Dense')
    if (failure != null && side === 'cpu') return void cpuFailed.add(method)
    // The speed of a crop serves to choose and tells no time. Without a speed, the other
    // processor has to beat what the call that did not end would have taken, where calls
    // before it ended.
    const measured =
      failure != null
        ? null
        : timed.done
          ? {
              ...rateOf([timed], { units: timed.units, parallel }),
              ...(timed.whole ? { size: planned[method].size } : { crop: true }),
            }
          : {
              rate: null,
              late: timed.samples?.length ? (parallel * timed.units * 1000) / timed.ms : NOTHING_REACHED,
            }
    const sideOf = (s) => (s === side ? measured : knownSide(known, s))
    // A GPU that failed is left (REASONS.gpuFailed), as in the texture step.
    const failed = measured ? known?.failed : { gpu: failure }
    const entry = rateEntry({ gpu: sideOf('gpu'), cpu: sideOf('cpu'), failed })
    profile = keepRates(key, depthStep(method), entry, works[method], profile)
    if (measured) log(measuredText(method, processor, measured.rate, timed), 'info', 'Dense')
  }
  // A GPU slow enough that the CPU could beat it.
  const slow = (method) => {
    const r = ratesOf(method)
    // Without a speed: the CPU can be past what the GPU did not reach.
    if (r?.late?.gpu > 0) return true
    return r?.gpu > 0 && (1000 * works[method].units) / works[method].maps / r.gpu > slowGpuMs
  }

  // The GPU first, so that nothing is decided without its speed, unless it is too small; then the CPU where the run
  // goes there (its time) or where it could win.
  const first = selected === 'auto' ? 'full' : selected
  if (useGpu && !works[first].gpuTooSmall && budgets[first].forced !== CPU) await measureSide(first, 'gpu')
  let choice = pick()
  if (choice.decision.backend === CPU || slow(choice.method)) await measureSide(choice.method, 'cpu')
  choice = pick()
  // Auto may have gone to Fast by that: its own CPU speed.
  if (choice.decision.backend === CPU) await measureSide(choice.method, 'cpu')
  choice = pick()

  const { method, decision, cause } = choice
  const rates = ratesOf(method)
  let reason = cause ?? decision.reason
  // A CPU that was not measured, as the GPU was certain to win.
  if (reason === REASONS.onlyRate && decision.backend === GPU && !(rates?.late?.cpu > 0)) reason = REASONS.gpuFaster
  return { method, backend: decision.backend, reason, rates, adapter: name, decision, key, abandoned }
}

/**
 * Keep the speed of a run's own maps for the next one: that of its first pass, in units a
 * second, made by one processor (`gpu` or not). It takes the place of the timing before the
 * run, which another program may have held up. `choice`: chooseDepthRun's; `work`: decide()'s,
 * of the run.
 */
export function keepDepthPace({ key, method, rates }, { gpu, rate }, work) {
  const [own, other] = gpu ? ['gpu', 'cpu'] : ['cpu', 'gpu']
  const { late, ...known } = knownSide(rates, other)
  const failed = other === 'gpu' ? rates?.failed : null
  const keep = (of, failed) =>
    keepRates(key, depthStep(method), rateEntry({ [own]: { rate, size: work.size }, [other]: of, failed }), work, null)
  keep(known)
  // What this session alone knows of the other processor stays with it.
  if (late || failed) keep({ ...known, late }, failed)
}

/** The method Auto would run here now, from what is already known (nothing is measured):
 *  what Build Depth Maps shows before Run. `useGpu`: Settings ▸ Compute. `sizes`: the photos'
 *  ({ width, height }), and `settings` the dialog's: with them a GPU that takes the maps in no
 *  tile is known too, but for what the memory budget changes. */
export async function expectedDepthMethod({ useGpu, sizes = [], settings = {} }) {
  const info = await depthBackend(0, { gpu: useGpu })
  const usable = !!(useGpu && info.gpu)
  const { limits } = await createGpuRunLimits({ useGpu: usable, log: () => {}, source: 'Dense', probe: false })
  const nativeLong = sizes.reduce((m, s) => Math.max(m, s.width || 0, s.height || 0), 0)
  const maxDim = settings.maxDim > 0 ? settings.maxDim : qualityToMaxDim(settings.quality, nativeLong)
  const work = (method) => {
    const full = method === 'full'
    const passes = { viewSelection: full ? 'acmh' : 'bestk', planarPrior: full, geomPass: full }
    const map = limits && sizes.length ? depthVramMap(sizes, { ...settings, ...passes, maxDim }) : null
    return { units: 1, maps: 1, gpuTooSmall: !!map && !planDepthVram({ ...map, limits }).gpu }
  }
  return (await chooseDepthRun({ useGpu: usable, info, work, log: () => {} })).method
}
