// Golden-output test of the SfM core: a change to how the solver stores or orders its
// work must not change a single bit of its output.
//
// Runs the real `reconstruct()` with the real wasm on synthetic scenes that exercise
// EXIF-only self-calibration with distortion folds, calibrated ingest undistortion + F
// refit, guided extension, camera priors, GCP anchoring, weak bridges, seed retries and
// a stranded secondary block, and hashes what the worker would transfer (the packed
// result buffers, cameras, the summary and every log line, minus wall-clock times)
// against sfmGolden.ref.json.
//
// A change that is meant to alter the output rewrites the reference, in the same commit:
//   WEBSFM_SFM_GOLDEN=write  npx vitest run src/core/sfm/sfmGolden.test.js
// `write` also runs every scene twice and fails unless both runs are identical: the
// comparison is only meaningful on a deterministic solver.
// WEBSFM_SFM_GOLDEN_FILE reads and writes another reference file.
// WEBSFM_SFM_GOLDEN_DUMP=<file> also writes the full output, so that the dumps of two
// versions of the code show which value or log line differs.
// WEBSFM_SFM_TRACKS=map|typed runs the solver on that track store implementation.
// WEBSFM_SFM_GOLDEN_INPUTS adds real-data scenes: bench SfM input dumps (comma-separated
// paths; scripts/bench `dumpSfmInput`). Their hashes never go into sfmGolden.ref.json:
// set WEBSFM_SFM_GOLDEN_FILE, write it with the old code and compare with the new.

import { readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, it, expect } from 'vitest'

import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { goldenScenes, runGoldenScene, hashScene, firstDiff } from './sfmGolden.testutil.js'

const WRITE = process.env.WEBSFM_SFM_GOLDEN === 'write'
const REFERENCE = fileURLToPath(new URL('./sfmGolden.ref.json', import.meta.url))
const FILE = process.env.WEBSFM_SFM_GOLDEN_FILE || REFERENCE
const DUMP = process.env.WEBSFM_SFM_GOLDEN_DUMP
const INPUTS = process.env.WEBSFM_SFM_GOLDEN_INPUTS
// Real-data scenes can take tens of minutes.
const TIMEOUT_MS = INPUTS ? 4 * 3600_000 : 180_000

describe('SfM golden output', () => {
  beforeAll(async () => {
    const wasmUrl = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
    await initRecon({ module_or_path: await readFile(fileURLToPath(wasmUrl)) })
  })

  it(
    WRITE ? 'writes the reference hashes' : 'matches the reference hashes',
    async () => {
      expect(!INPUTS || FILE !== REFERENCE, 'real-data scenes need WEBSFM_SFM_GOLDEN_FILE').toBe(true)
      const digests = {}
      const got = {}
      for (const name of Object.keys(goldenScenes())) {
        digests[name] = await runGoldenScene(name)
        // WEBSFM_SFM_GOLDEN_ONCE=1 skips the determinism re-run (long real-data scenes).
        if (WRITE && !process.env.WEBSFM_SFM_GOLDEN_ONCE) {
          const d = firstDiff(digests[name], await runGoldenScene(name))
          expect(d, `scene ${name} is not deterministic: ${d}`).toBeNull()
        }
        got[name] = hashScene(digests[name])
      }
      if (DUMP) await writeFile(DUMP, JSON.stringify(digests, null, 1))
      if (WRITE) {
        await writeFile(FILE, `${JSON.stringify(got, null, 2)}\n`)
        return
      }
      const want = JSON.parse(await readFile(FILE, 'utf8'))
      expect(Object.keys(got), 'the scenes of the reference file').toEqual(Object.keys(want))
      for (const name of Object.keys(got)) {
        expect
          .soft(got[name], `scene ${name} changed (WEBSFM_SFM_GOLDEN=write rewrites the reference)`)
          .toEqual(want[name])
      }
    },
    TIMEOUT_MS,
  )
})
