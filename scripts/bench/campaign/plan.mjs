// A campaign plan (the JSON a campaign is started from) and the order of its runs.
//
// The measured runs come in blocks of four, ABBA then BAAB in turn, so a drift of the
// machine within a block or between two weighs on both builds alike. Two adjacent runs, one
// of each build, are a pair. One AB pair before them warms the machine up and is not used.

import { isAbsolute, resolve } from 'node:path'
import { MAX_PAIRS, MIN_PAIRS } from './stats.mjs'

export const MODES = ['time', 'memory', 'quality']
export const PROOFS = ['card', 'group', 'baseline', 'capacity', 'release']
export const SIDES = ['A', 'B']

export const blockSides = (block) => (block % 2 ? ['B', 'A', 'A', 'B'] : ['A', 'B', 'B', 'A'])

const slot = (block, sides, position) => ({
  warmup: false,
  block,
  position,
  pair: 2 * block + 1 + (position >> 1),
  side: sides[position],
  order: sides.slice(position & ~1, (position & ~1) + 2).join(''),
  seq: 2 + 4 * block + position,
})

/** The four runs of a block. */
export const blockRuns = (block) => [0, 1, 2, 3].map((p) => slot(block, blockSides(block), p))

/** The warm-up pair: pair 0, block null. */
export const warmupRuns = () =>
  SIDES.map((side, position) => ({ warmup: true, block: null, position, pair: 0, side, order: 'AB', seq: position }))

/** `pairs` as a campaign may fix it: even, from 6 to 20. */
export function checkPairs(pairs) {
  if (!Number.isInteger(pairs) || pairs % 2 || pairs < MIN_PAIRS || pairs > MAX_PAIRS)
    throw new Error(`pairs must be an even number from ${MIN_PAIRS} to ${MAX_PAIRS}, not ${pairs}`)
  return pairs
}

/**
 * The plan with its defaults and its paths made absolute. Relative paths are relative to
 * `root` (the repository), as in a bench config.
 */
export function readPlan(raw, root) {
  const at = (p) => (p == null || isAbsolute(p) ? p : resolve(root, p))
  const fail = (what) => {
    throw new Error(`campaign plan: ${what}`)
  }
  if (!raw.name) fail('"name" is missing')
  if (!MODES.includes(raw.mode)) fail(`"mode" is one of ${MODES.join(', ')}`)
  if (!PROOFS.includes(raw.proof)) fail(`"proof" is one of ${PROOFS.join(', ')}`)
  if (!raw.config) fail('"config" (a bench config) is missing')
  if (raw.pairs === 'auto') {
    if (!raw.aa?.records || !(raw.aa.limit > 0) || !raw.aa.metric || !raw.aa.stage)
      fail('"pairs": "auto" needs "aa": { records, limit, stage, metric }')
  } else checkPairs(raw.pairs)
  const side = (key) => {
    const s = raw[key]
    if (!s?.build) fail(`"${key}.build" (a frozen build) is missing`)
    return { build: at(s.build), args: (s.args ?? []).map(String), env: s.env ?? {} }
  }
  return {
    ...raw,
    config: at(raw.config),
    driver: at(raw.driver ?? 'scripts/bench/websfm/run-bench.mjs'),
    a: side('a'),
    b: side('b'),
    aa: raw.aa ? { ...raw.aa, records: at(raw.aa.records) } : null,
    computer: raw.computer ?? 'workstation',
    gpuClockMHz: raw.gpuClockMHz ?? 2100,
    night: raw.night ?? { start: '22:00', end: '07:00' },
  }
}
