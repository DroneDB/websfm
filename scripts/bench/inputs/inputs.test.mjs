// Frozen stage inputs: what may be published and opened, what an input may hold, the runs
// that make one and how a run from one is judged.

import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zipParts, readZipIndex, zipEntryBlob } from '../../../src/utils/zip.js'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import { fileSource, laterContent, refuseLaterContent, withoutOctree } from './archive.mjs'
import { STAGES, inputArgs, latestVersion, openInput, publish, refuseStageBudgets, upstreamOf } from './inputs.mjs'
import { chooseSets, differences, inputStages, makingRuns, setConfig } from './runs.mjs'
import { verdictOf } from './verdict.mjs'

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
    expect(await laterContent(path, 'octree')).toEqual([
      'the octree of "Dense cloud"',
      'textured mesh "Mesh"',
      'lod/c.lod',
      'products/dem.json',
    ])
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

  it('leaves the octree out of a copy, and keeps every other byte', async () => {
    const dir = tempDir('lod-')
    const from = await archive(dir, [sparse, dense], ['lod/c.lod', 'lod/c.hier', 'depthmaps/a.depth.bin'])
    const to = join(dir, 'octree.websfm')
    expect(await withoutOctree(from, to)).toBe(1)
    const source = fileSource(to)
    const entries = await readZipIndex(source)
    expect(entries.map((e) => e.name)).toEqual([
      'manifest.json',
      'reconstruction/reconstruction.json',
      'depthmaps/a.depth.bin',
    ])
    const text = async (name) =>
      new TextDecoder().decode(
        await (
          await zipEntryBlob(
            source,
            entries.find((e) => e.name === name),
          )
        ).arrayBuffer(),
      )
    expect(JSON.parse(await text('reconstruction/reconstruction.json')).clouds).toEqual([
      sparse,
      { kind: 'dense', name: 'Dense cloud' },
    ])
    expect(await text('depthmaps/a.depth.bin')).toBe('bytes of depthmaps/a.depth.bin')
    expect(await laterContent(to, 'octree')).toEqual([])
    // A streamed cloud has nothing but its octree.
    const streamed = await archive(dir, [{ ...dense, streamed: true }], [], 's.websfm')
    await expect(withoutOctree(streamed, join(dir, 't.websfm'))).rejects.toThrow(/streamed/)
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

  it('publishes a set whole or not at all', async () => {
    const root = tempDir('inputs-')
    const gone = { stage: 'dem', archive: join(root, 'missing.websfm'), manifest: {} }
    await expect(publish(root, 's', 1, [made(root, 'first'), gone])).rejects.toThrow(/ENOENT/)
    expect(existsSync(join(root, 's', 'dense', 'v1'))).toBe(false)
  })
})

describe('a run from an input', () => {
  const manifest = { set: 's', stage: 'depth', version: 2, sha256: 'x' }

  it('opens the archive and runs that stage alone, the octree none', () => {
    const stagesOf = (stage) => {
      const args = inputArgs({ dir: '/d', file: '/d/input.websfm', manifest: { ...manifest, stage } })
      return args[args.indexOf('--stages') + 1]
    }
    expect([stagesOf('depth'), stagesOf('octree')]).toEqual(['openproject,depth', 'openproject'])
    expect(upstreamOf('dense')).toEqual(['detect', 'match', 'recon', 'depth'])
    expect(upstreamOf('octree')).toEqual(upstreamOf('dem'))
  })

  it('takes no memory budget of one stage', () => {
    expect(() => refuseStageBudgets({ memBudgetGb: 5, depth: { quality: 'low' } })).not.toThrow()
    expect(() => refuseStageBudgets({ 'depth:a': { memBudgetBytes: 1 } })).toThrow(/depth:a.*memBudgetGb/)
  })

  const of = (s, upstream = {}) => ({ stages: { openproject: { upstream }, depth: s } })
  const complete = { stage: 'depth', ac010: true, expected: 'd', digests: { recon: 'r' } }

  it.each([
    ['holds', complete, of({ digest: 'd' }, { recon: { digest: 'r', from: 'page' } }), null],
    ['another digest', complete, of({ digest: 'e' }), /gave e, the complete run d/],
    ['another project', complete, of({ digest: 'd' }, { recon: { digest: 'q', from: 'page' } }), /q for recon/],
    ['a digest only told', complete, of({ digest: 'd' }, { recon: { digest: 'q', from: 'manifest' } }), null],
    ['no stage', complete, { stages: {} }, /no depth stage/],
    ['maps recomputed', { stage: 'depth', expect: { keptMaps: 40 } }, of({ keptMaps: 0 }), /keptMaps is 0, not 40/],
  ])('%s', (_, held, result, problem) => {
    const verdict = verdictOf(held, result)
    expect(verdict.ok).toBe(problem == null)
    if (problem) expect(verdict.problems.join()).toMatch(problem)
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

  it('export before each stage, and run the same stages once without', () => {
    const [complete, exporting] = makingRuns(whole, setConfig(whole))
    expect(exporting.stages.filter((s) => !s.startsWith('export:'))).toEqual(complete.stages)
    expect(exporting.stages.slice(0, 3)).toEqual(['export:detect', 'detect', 'export:match'])
    expect(complete.config.images).toBe('/data/a')
    expect(complete.config.mesh).toEqual({ texture: false })
    expect(complete.config).not.toHaveProperty('export:detect')
    expect(inputStages(whole)).toBe(STAGES)
  })

  it('make a keep set for the depth stage alone, the maps of some photos missing', () => {
    const [run, ...others] = makingRuns(few, setConfig(few))
    expect(others).toEqual([])
    expect(run.stages).toEqual(['detect', 'match', 'recon', 'enable:off', 'depth', 'enable:on', 'export:depth'])
    expect(inputStages(few)).toEqual(['depth'])
  })

  it('differ in a stage with another digest or with none', () => {
    const result = (over) => ({
      stages: Object.fromEntries(
        Object.entries({ ...Object.fromEntries(STAGES.map((s) => [s, 'd'])), ...over }).flatMap(([s, digest]) =>
          digest === undefined ? [] : [[s, { digest }]],
        ),
      ),
    })
    expect(differences(result(), result())).toEqual([])
    const small = result({ octree: undefined })
    expect(differences(small, small)).toEqual([])
    expect(differences(result(), small)).toEqual([expect.stringMatching(/^octree/)])
    expect(differences(result({ dem: null }), result({ dem: null }))).toEqual([expect.stringMatching(/^dem/)])
    expect(differences(result(), result({ match: 'e' }))).toEqual([expect.stringMatching(/^match: d .*, e /)])
  })
})
