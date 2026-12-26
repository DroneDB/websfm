// A campaign plan (the JSON a campaign is started from) and the order of its runs.
//
// The measured runs come in blocks of four, ABBA then BAAB in turn, so a drift of the
// machine within a block or between two weighs on both builds alike. Two adjacent runs, one
// of each build, are a pair. One AB pair at the start of
// each session warms the machine up and is not used.

import { isAbsolute, resolve } from 'node:path'
import { checkRef } from '../inputs/inputs.mjs'
import { MAX_PAIRS, MIN_PAIRS } from './stats.mjs'

export const MODES = ['time', 'memory', 'quality']
/** `self-test`: the runner tried on one block; it proves nothing about a build. */
export const PROOFS = ['card', 'group', 'baseline', 'capacity', 'release', 'self-test']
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

/**
 * The two runs of one variant of a variants campaign, a pair of its own: AB and BA in turn.
 * @param {number} block the variant's place in the plan
 */
export const variantRuns = (block, name) =>
  (block % 2 ? ['B', 'A'] : SIDES).map((side, position, sides) => ({
    warmup: false,
    block,
    position,
    pair: block + 1,
    side,
    order: sides.join(''),
    seq: 2 * block + position,
    variant: name,
    blockSize: 2,
  }))

// `variants`: [{ name, include?, exclude?, reversePairs? }], the photo names that each takes
// or leaves out. Quality runs only: their photos differ, so their times say nothing.
function checkVariants(raw, fail) {
  const { variants } = raw
  if (!Array.isArray(variants) || !variants.length) fail('"variants" is a list')
  if (raw.mode !== 'quality') fail('"variants" needs "mode": "quality"')
  if (raw.input) fail('"variants" change the photos, which a frozen input holds already')
  const names = new Set()
  for (const v of variants) {
    if (!v?.name || names.has(v.name)) fail('each variant needs a "name" of its own')
    names.add(v.name)
    for (const key of ['include', 'exclude'])
      if (v[key] != null && !Array.isArray(v[key])) fail(`variant ${v.name}: "${key}" is a list of photo names`)
  }
  if (raw.pairs != null && raw.pairs !== variants.length) fail('"pairs" of a variants plan is one a variant')
  return variants.length
}

// The arguments the runner gives a run from an input, which a side must not give too.
const INPUT_ARGS = ['--input', '--openProject', '--stages']

/** `pairs` as a campaign may fix it: even, from 6 (a self-test: 2) to 20. */
export function checkPairs(pairs, proof) {
  const least = proof === 'self-test' ? 2 : MIN_PAIRS
  if (!Number.isInteger(pairs) || pairs % 2 || pairs < least || pairs > MAX_PAIRS)
    throw new Error(`pairs must be an even number from ${least} to ${MAX_PAIRS}, not ${pairs}`)
  return pairs
}

// What only some plans have: that one of them is gone is a change as well.
const OPTIONAL = ['input', 'variants']

/**
 * The first key of what must not change between the nights of a campaign that is not as it
 * was when the campaign began, or null. `pairs` is compared when the plan names a number.
 */
export function changedKey(fixed, earlier) {
  const keys = new Set([...Object.keys(fixed), ...OPTIONAL])
  return [...keys].find((k) => JSON.stringify(fixed[k]) !== JSON.stringify(earlier[k])) ?? null
}

/** The locked graphics clock, chosen for this card by a test (README ▸ GPU clock). */
export const GPU_CLOCK_MHZ = 2700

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
  let pairs = raw.pairs
  if (raw.variants) pairs = checkVariants(raw, fail)
  else if (raw.pairs === 'auto') {
    if (!raw.aa?.records || !(raw.aa.limit > 0) || !raw.aa.metric || !raw.aa.stage)
      fail('"pairs": "auto" needs "aa": { records, limit, stage, metric }')
  } else checkPairs(raw.pairs, raw.proof)
  const input = raw.input ? checkRef(raw.input) : null
  const side = (key) => {
    const s = raw[key]
    if (!s?.build) fail(`"${key}.build" (a frozen build) is missing`)
    const args = (s.args ?? []).map(String)
    const taken = input && args.find((a) => INPUT_ARGS.includes(a))
    if (taken) fail(`"${key}.args": ${taken} is the input's`)
    return { build: at(s.build), args, env: s.env ?? {} }
  }
  return {
    ...raw,
    ...(raw.variants ? { pairs } : {}),
    config: at(raw.config),
    driver: at(raw.driver ?? 'scripts/bench/websfm/run-bench.mjs'),
    a: side('a'),
    b: side('b'),
    aa: raw.aa ? { ...raw.aa, records: at(raw.aa.records) } : null,
    computer: raw.computer ?? 'workstation',
    gpuClockMHz: raw.gpuClockMHz ?? GPU_CLOCK_MHZ,
    // A peak of memory is the app's only when the stages follow each other as in the app.
    followApp: raw.followApp ?? (raw.mode === 'memory' || raw.proof === 'capacity'),
    night: raw.night ?? { start: '22:00', end: '07:00' },
  }
}
