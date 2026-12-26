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
