// Whether a run from a frozen input did what its manifest says.

import { missedWork } from '../websfm/expectation.js'

/**
 * @param {object} manifest of the input
 * @param {object} result the JSON of a run from it, made with the upstream digests taken
 * @returns {{ ok: boolean, problems: string[], digest: string | null, demSource?: string }}
 */
export function verdictOf(manifest, result) {
  const { stage } = manifest
  const s = result.stages[stage]
  const problems = []
  if (!s) return { ok: false, problems: [`the run has no ${stage} stage`], digest: null }
  if (s.digest == null) problems.push(`${stage} gave no digest${s.digestError ? ` (${s.digestError})` : ''}`)
  else if (manifest.expected != null && s.digest !== manifest.expected)
    problems.push(`${stage} gave ${s.digest}, the complete run ${manifest.expected}`)
  if (manifest.ac010 && manifest.expected == null) problems.push('the manifest has no digest to hold the run to')
  // What the opened project holds, where the page can tell.
  for (const [name, { digest, from }] of Object.entries(result.stages.openproject?.upstream ?? {}))
    if (from === 'page' && digest !== manifest.digests[name])
      problems.push(`the opened project has ${digest ?? 'no digest'} for ${name}, not ${manifest.digests[name]}`)
  const missed = missedWork(s, manifest.expect)
  if (missed) problems.push(missed)
  if (manifest.demSource && stage === 'dem' && s.demSource !== manifest.demSource)
    problems.push(`the DEM read its points from ${s.demSource ?? '?'}, in the complete run from ${manifest.demSource}`)
  return {
    ok: !problems.length,
    problems,
    digest: s.digest ?? null,
    ...(s.demSource ? { demSource: s.demSource } : {}),
  }
}

/**
 * What a command says at its end of all its checks, and whether they hold. A set whose DEM is
 * gridded from memory is no failure: whether a DEM took the path of the complete run is part of
 * its own verdict. That no set took the other one, for large clouds, is only said.
 * @param {{ stage: string, ok: boolean, demSource?: string | null }[]} checks
 * @param {string[]} unchecked the sets of which nothing was checked
 */
export function summaryOf(checks, unchecked = []) {
  const held = checks.filter((c) => c.ok).length
  const lines = [`${held} of ${checks.length} inputs hold`]
  const dems = checks.filter((c) => c.stage === 'dem' && c.ok)
  if (dems.length && !dems.some((c) => c.demSource === 'octree'))
    lines.push('no set read its DEM from the octree: that path was not run')
  if (unchecked.length) lines.push(`nothing was checked of ${unchecked.join(', ')}`)
  return { ok: held === checks.length && !unchecked.length, lines }
}
