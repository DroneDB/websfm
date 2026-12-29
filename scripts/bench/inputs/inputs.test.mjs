// Frozen stage inputs: what may be published and opened, what an input may hold, the runs
// that make one and how a run from one is judged.

import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipParts } from '../../../src/utils/zip.js'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import { laterContent, refuseLaterContent } from './archive.mjs'
import { CHAIN, inputArgs, latestVersion, openInput, publish, refuseStageBudgets, upstreamOf } from './inputs.mjs'
import {
  TRIAL_PHOTOS,
  heldDigest,
  chooseSets,
  differences,
  inputStages,
  makingRuns,
  refuseTrial,
  setConfig,
} from './runs.mjs'
import { summaryOf, verdictOf } from './verdict.mjs'

// A project file as the app lays one out, with these clouds and files.
async function archive(dir, clouds, files = [], name = 'p.websfm') {
  const entries = [
    { name: 'manifest.json', data: '{}' },
    { name: 'reconstruction/reconstruction.json', data: JSON.stringify({ version: 3, clouds }) },
    ...files.map((f) => ({ name: f, data: `bytes of ${f}` })),
  ]
  const path = join(dir, name)
  writeFileSync(path, Buffer.from(await new Blob(await zipParts(entries)).arrayBuffer()))
  return path
}

const sparse = { kind: 'sparse', name: 'Sparse cloud' }
const dense = { kind: 'dense', name: 'Dense cloud', lod: { dataFile: 'c.lod', points: 5 } }

describe('what an input may hold', () => {
  it('names what a later stage would find ready', async () => {
    const dir = tempDir('later-')
    const files = ['keypoints/a.bin', 'depthmaps/a.depth.bin', 'lod/c.lod', 'products/dem.json']
    const path = await archive(dir, [sparse, dense, { kind: 'mesh', name: 'Mesh', hasUv: true }], files)
    expect(await laterContent(path, 'texture')).toEqual(['textured mesh "Mesh"'])
    expect(await laterContent(path, 'dense')).toEqual([
      'dense cloud "Dense cloud"',
      'textured mesh "Mesh"',
      'lod/c.lod',
      'products/dem.json',
    ])
    expect(await laterContent(path, 'detect')).toContain('keypoints/a.bin')
  })

  it('lets a depth input hold the maps its manifest names, no other number of them', async () => {
    const dir = tempDir('kept-')
    const planes = (photo) => ['depth', 'cost', 'rgb'].map((key) => `depthmaps/${photo}.${key}.bin`)
    const held = [sparse],
      maps = ['depthmaps/index.json', ...planes('a'), ...planes('b')]
    const input = async (more, expected) => ({
      stage: 'depth',
      archive: await archive(dir, held, [...maps, ...more]),
      manifest: expected,
    })
    await expect(refuseLaterContent(await input([], { expect: { keptMaps: 2 } }))).resolves.toBeUndefined()
    await expect(refuseLaterContent(await input(planes('c'), { expect: { keptMaps: 2 } }))).rejects.toThrow(/3 .* 2/)
    await expect(refuseLaterContent(await input(['lod/c.lod'], { expect: { keptMaps: 2 } }))).rejects.toThrow(/lod/)
    // The input of a complete run holds none.
    await expect(refuseLaterContent(await input([], { expected: 'd' }))).rejects.toThrow(/a\.depth\.bin/)
  })
})

describe('publishing and opening', () => {
  const ref = { set: 's', stage: 'dense', version: 1 }
  const made = (dir, text) => {
    const file = join(dir, `${text}.websfm`)
    writeFileSync(file, text)
    return { stage: 'dense', archive: file, manifest: { digests: {} } }
  }

  it('never writes a version again, and opens only the bytes it published', async () => {
    const root = tempDir('inputs-')
    const [published] = await publish(root, 's', 1, [made(root, 'first')])
    expect((await openInput(root, ref)).manifest).toMatchObject({ size: 5, stage: 'dense', version: 1 })
    await expect(publish(root, 's', 1, [made(root, 'second')])).rejects.toThrow(/never written again/)
    expect(readFileSync(join(published, 'input.websfm'), 'utf8')).toBe('first')
    expect(latestVersion(root, 's', 'dense')).toBe(1)

    writeFileSync(join(published, 'input.websfm'), 'other')
    await expect(openInput(root, ref)).rejects.toThrow(/SHA-256/)
    writeFileSync(join(published, 'input.websfm'), 'longer than before')
    await expect(openInput(root, ref)).rejects.toThrow(/bytes, not/)
    await expect(openInput(root, { ...ref, version: 2 })).rejects.toThrow(/no input/)
    await expect(openInput(root, { ...ref, stage: 'ingest' })).rejects.toThrow(/one of/)
  })

  it('publishes a set whole or not at all, and keeps the archives when it cannot', async () => {
    const root = tempDir('inputs-')
    const [first, second] = [made(root, 'first'), { ...made(root, 'second'), stage: 'dem' }]
    const untouched = () => {
      expect(existsSync(join(root, 's', 'dense', 'v1'))).toBe(false)
      expect([first, second].map((i) => readFileSync(i.archive, 'utf8'))).toEqual(['first', 'second'])
      expect(readdirSync(join(root, 's')).filter((n) => n.endsWith('.partial'))).toEqual([])
    }
    const gone = { stage: 'ortho', archive: join(root, 'missing.websfm'), manifest: {} }
    await expect(publish(root, 's', 1, [first, second, gone])).rejects.toThrow(/ENOENT/)
    untouched()
    // The first folder is in place already when the second one cannot be made.
    writeFileSync(join(root, 's', 'dem'), '')
    await expect(publish(root, 's', 1, [first, second])).rejects.toThrow(/EEXIST|ENOTDIR/)
    untouched()
    rmSync(join(root, 's', 'dem'))
    expect(await publish(root, 's', 1, [first, second])).toHaveLength(2)
  })
})

describe('a run from an input', () => {
  const manifest = { set: 's', stage: 'depth', version: 2, sha256: 'x' }

  it('opens the archive and runs that stage alone', () => {
    const stagesOf = (stage) => {
      const args = inputArgs({ dir: '/d', file: '/d/input.websfm', manifest: { ...manifest, stage } })
      return args[args.indexOf('--stages') + 1]
    }
    expect(stagesOf('depth')).toBe('openproject,depth')
    expect(upstreamOf('dense')).toEqual(['detect', 'match', 'recon', 'depth'])
  })

  it('takes no memory budget of one stage', () => {
    expect(() => refuseStageBudgets({ memBudgetGb: 5, depth: { quality: 'low' } })).not.toThrow()
    expect(() => refuseStageBudgets({ 'depth:a': { memBudgetBytes: 1 } })).toThrow(/depth:a.*memBudgetGb/)
  })

  const of = (s, upstream = {}) => ({ stages: { openproject: { upstream }, depth: s } })
  const complete = { stage: 'depth', ac010: true, expected: 'd', digests: { recon: 'r' } }
  const kept = { stage: 'depth', expect: { keptMaps: 40 } }
  const dem = { stage: 'dem', ac010: true, expected: 'd', digests: {} }
  const demOf = (demSource) => ({ stages: { dem: { digest: 'd', demSource } } })

  it.each([
    ['holds', complete, of({ digest: 'd' }, { recon: { digest: 'r', from: 'page' } }), null],
    ['another digest', complete, of({ digest: 'e' }), /gave e, the complete run d/],
    ['another project', complete, of({ digest: 'd' }, { recon: { digest: 'q', from: 'page' } }), /q for recon/],
    ['a digest only told', complete, of({ digest: 'd' }, { recon: { digest: 'q', from: 'manifest' } }), null],
    ['no stage', complete, { stages: {} }, /no depth stage/],
    ['no digest', complete, of({ digest: null }), /no digest/],
    ['maps kept', kept, of({ digest: 'd', keptMaps: 40 }), null],
    ['maps recomputed', kept, of({ digest: 'd', keptMaps: 0 }), /keptMaps is 0, not 40/],
    ['a DEM from memory, as made', { ...dem, demSource: 'memory' }, demOf('memory'), null],
    ['a DEM from memory, made from the octree', { ...dem, demSource: 'octree' }, demOf('memory'), /points from memory/],
    ['maps kept, no digest', kept, of({ digest: null, keptMaps: 40 }), /no digest/],
  ])('%s', (_, held, result, problem) => {
    const verdict = verdictOf(held, result)
    expect(verdict.ok).toBe(problem == null)
    if (problem) expect(verdict.problems.join()).toMatch(problem)
  })
})

describe('the checks of several sets', () => {
  const dem = (demSource, ok = true) => ({ stage: 'dem', ok, demSource })
  it.each([
    ['hold where every DEM is gridded from memory', [dem('memory'), dem('memory')], [], true],
    ['hold where one is read from the octree', [dem('memory'), dem('octree')], [], true],
    ['fail with one of them', [dem('memory'), dem('octree', false)], [], false],
    ['fail where nothing of a set was checked', [dem('octree')], ['b'], false],
  ])('%s', (_, checks, unchecked, ok) => {
    expect(summaryOf(checks, unchecked).ok).toBe(ok)
  })
})

// The command itself, on inputs whose build is gone: no check of these gets as far as a browser.
describe('verify', () => {
  const VERIFY = fileURLToPath(new URL('./verify.mjs', import.meta.url))
  const verify = (root, ...args) => {
    const env = { ...process.env, WEBSFM_EVAL: root, WEBSFM_DATA: root }
    const { status, stdout } = spawnSync(process.execPath, [VERIFY, 'aukerman', ...args], { env, encoding: 'utf8' })
    const [report] = readdirSync(join(root, 'exp'), { recursive: true }).filter((f) => f.endsWith('verify.json'))
    const checks = JSON.parse(readFileSync(join(root, 'exp', report), 'utf8'))
    return { status, stdout, checks, problemOf: (s) => checks.find((c) => c.stage === s)?.problems.join() }
  }
  const publishOne = async (root, stage, version) => {
    const archive = join(root, 'a.websfm')
    writeFileSync(archive, stage)
    const build = { path: join(root, 'no-build') }
    await publish(join(root, 'inputs'), 'aukerman', version, [{ stage, archive, manifest: { build } }])
  }

  it('checks every stage of one version, a missing input too', async () => {
    const root = tempDir('verify-')
    await publishOne(root, 'depth', 1)
    await publishOne(root, 'dem', 2)
    const { status, checks, problemOf } = verify(root)
    expect(status).toBe(1)
    expect(checks.map((c) => [c.stage, c.version])).toEqual(CHAIN.map((stage) => [stage, 2]))
    expect(problemOf('depth')).toMatch(/no input in/) // version 1 is another set of inputs
    expect(problemOf('dem')).toMatch(/no build in/)
  })
})

describe('heldDigest', () => {
  it('gives the stages after matching the features that matching left', () => {
    const stages = { detect: { digest: 'd' }, match: { digest: 'm', featuresDigest: 'd2' } }
    expect(['match', 'recon', 'dem'].map((s) => heldDigest({ stages }, 'detect', s))).toEqual(['d', 'd2', 'd2'])
    expect(heldDigest({ stages }, 'match', 'recon')).toBe('m')
    expect(heldDigest({ stages: { detect: { digest: 'd' }, match: {} } }, 'detect', 'recon')).toBe('d')
  })
})

describe('the runs that make a set', () => {
  const sets = {
    all: ['a'],
    sets: {
      a: { images: '{data}/a', config: {} },
      few: { images: '{data}/a', config: { gpu: false }, keep: { every: 5 } },
    },
  }
  const [whole, few] = chooseSets(['all', 'few'], sets, { data: '/data' })

  it('export before each stage, after a trial of that on a few photos, and run the same stages once without', () => {
    const [trial, complete, exporting] = makingRuns(whole, setConfig(whole))
    expect(trial).toEqual({ ...exporting, label: 'trial', config: { ...exporting.config, limit: TRIAL_PHOTOS } })
    expect(exporting.stages.filter((s) => !s.startsWith('export:'))).toEqual(complete.stages)
    expect(exporting.stages.slice(0, 3)).toEqual(['export:detect', 'detect', 'export:match'])
    expect(complete.config.images).toBe('/data/a')
    expect(complete.config.mesh).toEqual({ texture: false })
    expect(complete.config).not.toHaveProperty('export:detect')
    expect(inputStages(whole)).toBe(CHAIN)
  })

  it('make a keep set for the depth stage alone, the maps of some photos missing', () => {
    const [run, ...others] = makingRuns(few, setConfig(few))
    expect(others).toEqual([])
    expect(run.stages).toEqual(['detect', 'match', 'recon', 'enable:off', 'depth', 'enable:on', 'export:depth'])
    expect(inputStages(few)).toEqual(['depth'])
  })

  // A trial run's result: a digest a stage, and the project exported before it.
  const trialOf = async (digests, atDense) => {
    const projects = tempDir('trial-')
    const stages = {}
    for (const stage of CHAIN) {
      const file = await archive(projects, [], stage === 'dense' ? atDense : [], `${stage}.websfm`)
      stages[stage] = { digest: stage in digests ? digests[stage] : 'd' }
      stages[`export:${stage}`] = { files: [{ file }] }
    }
    return { stages }
  }

  it.each([
    ['holds', {}, [], null],
    ['has a stage without a digest', { ortho: null }, [], /no digest for ortho/],
    ['has a project that holds what its stage makes', {}, ['lod/c.lod'], /input of dense holds lod/],
  ])('refuses a trial that shows what would stop the publication: %s', async (_, digests, atDense, problem) => {
    const trial = refuseTrial(await trialOf(digests, atDense))
    if (problem) await expect(trial).rejects.toThrow(problem)
    else await expect(trial).resolves.toBeUndefined()
  })

  it('differ in a stage with another digest or with none', () => {
    const result = (over) => ({
      stages: Object.fromEntries(
        Object.entries({ ...Object.fromEntries([...CHAIN, 'octree'].map((s) => [s, 'd'])), ...over }).flatMap(
          ([s, digest]) => (digest === undefined ? [] : [[s, { digest }]]),
        ),
      ),
    })
    expect(differences(result(), result())).toEqual([])
    const small = result({ octree: undefined })
    expect(differences(small, small)).toEqual([])
    expect(differences(result(), small)).toEqual([expect.stringMatching(/^octree/)])
    expect(differences(result({ dem: null }), result({ dem: null }))).toEqual([expect.stringMatching(/^dem/)])
    const failed = result()
    failed.stages.dense = { digest: null, digestError: 'why' }
    expect(differences(failed, result())).toEqual([
      'dense: no digest (why) in the uninterrupted run, d while exporting',
    ])
    expect(differences(result(), result({ match: 'e' }))).toEqual([expect.stringMatching(/^match: d .*, e /)])
  })
})
