// The time left to the orthophoto, from the speed this computer showed on the depth maps.
// Nothing is estimated before that: the alignment runs on the processor and the depth maps
// on the graphics processor, so the one does not give the other. Pure: the clock comes in
// with each call.

import { DETAIL_SCALE } from './capacityGate.js'

export const STEPS_TO_ORTHO = ['depth', 'dense', 'dem', 'ortho']

// Each later step's time as a share of the depth maps' time, from complete test runs at
// Medium detail on 77 to 3,000 photos (the sum of the three shares ran from 0.3 to 2).
const SHARE = { dense: 0.22, dem: 0.04, ortho: 0.9 }

export function createRunEstimate() {
  // The measured depth run: { key, seconds (all its maps), orthoScale }.
  let measured = null
  let run = null

  // The orthophoto is made at the photos' resolution whatever the depth maps' detail.
  const predicted = (step, { seconds, orthoScale }) => SHARE[step] * seconds * (step === 'ortho' ? orthoScale : 1)
  const after = (step, depth) =>
    STEPS_TO_ORTHO.slice(STEPS_TO_ORTHO.indexOf(step) + 1).reduce((sum, s) => sum + predicted(s, depth), 0)

  return {
    /** A step of `STEPS_TO_ORTHO` starts in project `key`; `scale`: the depth run's. */
    start(step, { key, scale = null, now }) {
      if (step === 'depth') measured = null
      run = {
        step,
        key,
        orthoScale: scale ? DETAIL_SCALE.medium / scale : 1,
        startedAt: now,
        anchor: null,
        depth: null,
      }
    },

    /** → the seconds left to the orthophoto, or null when there is nothing to say. */
    report({ done, fraction, phase, now }) {
      if (!run) return null
      if (run.step === 'depth') {
        // Measured from the first progress on, so that starting the workers is not counted
        // as the speed of a map. A run that only fills the kept maps ('fill') computes none.
        if (fraction > 0 && !run.anchor && phase !== 'fill') run.anchor = { fraction, at: now }
        const { anchor } = run
        if (!anchor || done < 1 || !(fraction > anchor.fraction) || !(now > anchor.at)) return null
        const seconds = (now - anchor.at) / 1000 / (fraction - anchor.fraction)
        run.depth = { key: run.key, seconds, orthoScale: run.orthoScale }
        return (1 - fraction) * seconds + after('depth', run.depth)
      }
      if (measured?.key !== run.key) return null
      const own = Math.max(0, predicted(run.step, measured) - (now - run.startedAt) / 1000)
      const left = own + after(run.step, measured)
      return left > 0 ? left : null
    },

    /** The step ended; only a completed depth run gives a speed. */
    finish({ ok }) {
      if (run?.step === 'depth' && ok) measured = run.depth
      run = null
    },
  }
}
