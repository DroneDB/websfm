// Whether two outputs of a scorer that scores one run (dense.mjs, depth.mjs,
// mesh-distance.mjs, lidar-score.mjs --config) can be compared, and the figures of both side by side. They are refused
// when they were made against another truth or with other settings (`basis`), and are not
// comparable when one run answers for less of the truth than the other (`shares`).
//
//   node scripts/bench/score/compare.mjs --a <x.json> --b <y.json> [--out z.json]

import { required, runScorer } from './lib/cli.mjs'
import { comparison } from './lib/blockShift.mjs'
import { readJson } from './lib/inputs.mjs'

export function compareOutputs(a, b) {
  for (const [name, x] of Object.entries({ A: a, B: b }))
    if (!x.basis || !x.shares || !x.figures)
      throw new Error(`${name} is not an output of dense.mjs, depth.mjs, mesh-distance.mjs or lidar-score.mjs`)
  const differs = [...new Set([...Object.keys(a.basis), ...Object.keys(b.basis)])].filter(
    (k) => JSON.stringify(a.basis[k]) !== JSON.stringify(b.basis[k]),
  )
  if (differs.length) throw new Error(`A and B were scored with another ${differs.join(', ')}`)
  const at = (x, path) => path.split('.').reduce((o, k) => o?.[k], x) ?? null
  return {
    scorer: a.basis.scorer,
    against: a.basis.against,
    ...comparison({ A: a.shares, B: b.shares }),
    shares: { A: a.shares, B: b.shares },
    figures: Object.fromEntries(a.figures.map((f) => [f, { A: at(a, f), B: at(b, f) }])),
  }
}

runScorer(import.meta.url, {
  usage: 'compare.mjs --a x.json --b y.json [--out z.json], two outputs of dense, depth, mesh-distance or lidar-score',
  options: ['a', 'b'],
  async run(v) {
    required(v, 'a', 'b')
    return compareOutputs(await readJson(v.a), await readJson(v.b))
  },
})
