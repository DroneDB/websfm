// The sets of the regression gate, for gate.mjs and the CPU gate (src/core/sfm/sfmGate.test.js):
// the default set (gate.json) and, on request, more from another manifest.
//
// A manifest names no machine's folders: `{data}` in any of its strings is the data root and
// `{eval}` the eval root (../lib/paths.mjs: paths.local.json or the environment).

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DATA, EVAL, SHARED, repo } from '../lib/paths.mjs'
import { STAGES } from './gate-verdict.mjs'

export const DEFAULT_SETS = join(repo, 'scripts/bench/suites/gate.json')
export const BASELINE = join(repo, 'scripts/bench/suites/gate-baseline.json')

/** Where a set's saved SfM input lives (gate.mjs --dump writes it, the CPU gate replays it). */
export const dumpPath = (id) => join(SHARED, 'sfm-dumps', `${id}.sfminput`)

/** Every string of `value` with `{data}` and `{eval}` filled in. */
export function withRoots(value, roots) {
  if (typeof value === 'string')
    return value.replace(/\{(data|eval)\}/g, (_, root) => {
      if (roots[root]) return roots[root]
      throw new Error('no data root: set "data" in scripts/bench/paths.local.json, or $WEBSFM_DATA')
    })
  if (Array.isArray(value)) return value.map((v) => withRoots(v, roots))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRoots(v, roots)]))
  return value
}

/**
 * The default sets, then those of the manifest `extra`; `only` picks by id. A set runs the
 * stages it names, else all of them.
 * @param {{ extra?: string | null, only?: string | null, roots?: { data: string | null, eval: string } }} [o]
 */
export function loadSets({ extra = null, only = null, roots = { data: DATA, eval: EVAL } } = {}) {
  const read = (file) => JSON.parse(readFileSync(resolve(repo, file), 'utf8')).sets
  const all = [...read(DEFAULT_SETS), ...(extra ? read(extra) : [])]
  const ids = all.map((s) => s.id)
  const twice = ids.find((id, i) => ids.indexOf(id) !== i)
  if (twice) throw new Error(`two sets are called "${twice}"`)
  const wanted = only ? only.split(',') : ids
  const unknown = wanted.find((id) => !ids.includes(id))
  if (unknown) throw new Error(`no set "${unknown}" (${ids.join(', ')})`)
  return all.filter((s) => wanted.includes(s.id)).map((s) => withRoots({ stages: STAGES, ...s }, roots))
}
