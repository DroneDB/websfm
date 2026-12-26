// The CPU half of the regression gate (`npm run gate:sfm`): every saved SfM input of the
// gate's sets (made by `gate.mjs --dump` into the eval root's shared/sfm-dumps) replayed in
// Node, held to the gate's baseline (scripts/bench/suites/gate-baseline.json) and, for a set
// with reference cameras, scored against them. WEBSFM_SFM_GATE_SETS adds the sets of another
// manifest, as `gate.mjs --sets` does. The inputs are the exact worker payloads, so a
// change under src/core/sfm is judged without the GPU and without matching's own changes.
// About a minute a set, twice. A set without a saved input fails.
//
// Each input also runs a second time with its photo pairs in reverse order. Registration
// should not depend on that order; a set whose camera count changes with it is on a knife
// edge (a photo just over the correspondence floor), where any small change elsewhere can
// cost cameras: reported as a warning, with both counts.
import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { beforeAll, describe, expect, it } from 'vitest'

import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { reconstruct } from './sfm.js'
import { wrapPackedMatches } from './matchCodec.js'
import { decodeSfmInput } from '../../../tests/bench/sfmInputDump.js'
import { readTruth, scoreCameras } from '../../../scripts/bench/score/camera-score.mjs'
import { BASELINE, dumpPath, loadSets } from '../../../scripts/bench/suites/gate-sets.mjs'

const RUN = process.env.WEBSFM_SFM_GATE

const nest = (R) =>
  Array.isArray(R[0]) ? R : [Array.from(R.slice(0, 3)), Array.from(R.slice(3, 6)), Array.from(R.slice(6, 9))]

async function replay(input) {
  const out = await reconstruct(
    {
      images: input.images,
      pairs: input.pairs,
      gcps: input.gcps,
      cameraPriors: input.cameraPriors,
      settings: input.settings ?? {},
    },
    {},
  )
  const names = new Map(input.images.map((im) => [im.uuid, im.name]))
  const model = Object.fromEntries(
    (out.cameras ?? []).map((c) => [names.get(c.uuid), { R: nest(c.R), t: Array.from(c.t) }]),
  )
  return { model, cameras: Object.keys(model).length }
}

describe.skipIf(!RUN)('SfM replay gate', () => {
  beforeAll(async () => {
    const wasmUrl = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
    await initRecon({ module_or_path: await readFile(fileURLToPath(wasmUrl)) })
  })

  // Read only when the gate is asked for: `npm test` collects this file too.
  const sets = RUN ? loadSets({ extra: process.env.WEBSFM_SFM_GATE_SETS, only: process.env.WEBSFM_SFM_GATE_ONLY }) : []
  const baseline = RUN ? JSON.parse(readFileSync(BASELINE, 'utf8')) : { sets: {} }

  for (const set of sets) {
    const path = dumpPath(set.id)
    it(
      set.id,
      async () => {
        // A set that is not judged must not look like one that passed.
        if (!existsSync(path)) throw new Error(`no SfM input at ${path}: save it with "npm run gate -- --dump"`)
        const load = () => {
          const input = decodeSfmInput(readFileSync(path))
          wrapPackedMatches(input.pairs)
          return input
        }
        const b = baseline.sets[set.id]?.metrics.recon
        const r = await replay(load())
        const score = set.truth ? scoreCameras(r.model, readTruth(set.truth)) : null
        const reversed = load()
        reversed.pairs = [...reversed.pairs].reverse()
        const rr = await replay(reversed)
        const line =
          `${set.id}: ${r.cameras} cameras (baseline ${b?.cameras.value ?? '–'})` +
          (score ? `, median ${score.median} (${b?.medianError?.value ?? '–'}), ${score.off} off` : '') +
          (rr.cameras !== r.cameras ? ` — KNIFE EDGE: ${rr.cameras} with the pairs reversed` : '')
        process.stderr.write(`\n${line}\n`)
        expect(b, `${set.id} has no baseline`).toBeTruthy()
        expect(r.cameras, line).toBeGreaterThanOrEqual(b.cameras.value)
        if (score) {
          expect(score.off, line).toBeLessThanOrEqual(b.off?.value ?? 0)
          expect(score.median, line).toBeLessThanOrEqual((1 + b.medianError.tol) * b.medianError.value)
        }
      },
      3600_000,
    )
  }
})
