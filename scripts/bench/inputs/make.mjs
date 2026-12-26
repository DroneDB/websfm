// Make the frozen stage inputs of photo sets (README.md ▸ Frozen stage inputs).
//
//   node scripts/bench/inputs/make.mjs <set>… --build <frozen build> --version <n>
//        [--extra <config.json>] [--port <p>] [--dry]
//
// `<set>`: a name of sets.json, or `all`. One run exports a project file before each stage,
// a second runs the same stages without stopping; the inputs are published only when both
// give the same digest for every stage. `--dry` prints the runs, the folders and the disk
// estimate, and starts no browser.

import { readFileSync, readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { describeBuild } from '../campaign/build.mjs'
import { photoList } from '../lib/record.mjs'
import { refuseLaterContent, withoutOctree } from './archive.mjs'
import { estimateDisk } from './disk.mjs'
import {
  CHAIN,
  INPUTS,
  MIN_FREE_BYTES,
  assertUnpublished,
  freeBytes,
  inputDir,
  publish,
  refuseStageBudgets,
  upstreamOf,
} from './inputs.mjs'
import {
  chooseSets,
  commandLine,
  differences,
  inputStages,
  makingRuns,
  runBench,
  heldDigest,
  runFolder,
  setConfig,
  stageDigests,
} from './runs.mjs'

const GB = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`
const PHOTO = /\.(jpe?g|png|tiff?)$/i

/** The photos a set's runs take: { files, bytes, width, height } (the size of one). */
async function photosOf(set) {
  const { files, bytes } = photoList(set.images, set.config) ?? {}
  if (!files) throw new Error(`no photos in ${set.images}`)
  const first = readdirSync(set.images).find((n) => PHOTO.test(n))
  const { default: exifr } = await import('exifr')
  const meta = await exifr.parse(join(set.images, first)).catch(() => null)
  // A size that cannot be read is taken large: the estimate is from above.
  const width = meta?.ExifImageWidth ?? meta?.ImageWidth ?? 8000
  const height = meta?.ExifImageHeight ?? meta?.ImageHeight ?? 6000
  return { files, bytes, width, height }
}

/** What the run that exported puts in a set's manifests, read from the run it is held to. */
function manifestOf({ set, stage, reference, build, config, digests }) {
  const depth = reference.stages.depth
  const hasOctree = !!reference.stages.octree
  const after = upstreamOf(stage).includes('dense')
  const { files, sha256 } = photoList(config.images, config)
  return {
    build: { path: build.path, ...build.about },
    settings: config,
    // A campaign's bench config must take the same photos.
    dataset: { files, sha256 },
    environment: {
      adapter: reference.adapter,
      browserVersion: reference.browserVersion,
      threads: availableParallelism(),
    },
    maxDim: depth?.maxDim ?? null,
    demSource: reference.stages.dem?.demSource ?? null,
    octree: !after || !hasOctree ? 'none' : stage === 'octree' ? 'left out' : 'built',
    digests: Object.fromEntries(
      [...upstreamOf(stage), ...(after && hasOctree && stage !== 'octree' ? ['octree'] : [])].map((s) => [
        s,
        heldDigest(reference, s, stage),
      ]),
    ),
    ...(set.keep
      ? {
          ac010: false,
          note: 'For A/B comparisons only: the depth maps of a few photos are computed beside the kept ones, so the digest is not that of a complete run of all the photos.',
          expect: keptOf(set, reference),
        }
      : { ac010: true, expected: digests[stage] }),
    createdAt: new Date().toISOString(),
  }
}

/**
 * The maps a keep set holds and the maps its depth stage must compute: those of the other
 * photos with a camera (a photo that found no place in the model gets no map).
 */
function keptOf(set, result) {
  const kept = result.stages.depth.depthMaps
  return { keptMaps: kept, computedMaps: result.stages.recon.cameras - kept }
}

async function make(set, { build, version, extra, port, dry }) {
  const stages = inputStages(set)
  assertUnpublished(INPUTS, set.id, stages, version)
  const config = setConfig(set, extra)
  refuseStageBudgets(config, set.id)
  const runs = makingRuns(set, config)
  const photos = await photosOf(set)
  const disk = estimateDisk(photos, stages)
  const free = freeBytes(INPUTS)
  console.log(`== ${set.id}: ${photos.files} photos (${GB(photos.bytes)}, ${photos.width}×${photos.height})`)
  console.log(
    `   disk: inputs about ${GB(disk.published)}, ${GB(disk.peak)} while making; ${GB(free)} free, ` +
      `${GB(MIN_FREE_BYTES)} must stay free`,
  )
  for (const run of runs) console.log(`   run ${run.label}: ${run.stages.join(',')}`)
  for (const stage of stages) console.log(`   publishes ${inputDir(INPUTS, { set: set.id, stage, version })}`)
  if (free - disk.peak < MIN_FREE_BYTES)
    throw new Error(`${set.id}: making it would leave less than ${GB(MIN_FREE_BYTES)} free on ${INPUTS}`)
  if (dry) return

  const dir = runFolder(set.id, `make-v${version}`)
  const results = {}
  for (const run of runs) results[run.label] = await runBench({ dir, ...run, build: build.path, port })
  const exported = results.export
  const reference = results.complete ?? exported
  const digests = stageDigests(reference)
  if (results.complete) {
    const differ = differences(results.complete, exported)
    if (differ.length)
      throw new Error(`${set.id}: nothing is published, the exporting run differs:\n  ${differ.join('\n  ')}`)
  } else {
    const { keptMaps, computedMaps } = keptOf(set, exported)
    const { changed, enabled } = exported.stages['enable:off']
    if (!(keptMaps > 0 && keptMaps <= enabled && computedMaps > 0 && computedMaps <= changed))
      throw new Error(
        `${set.id}: nothing is published, ${keptMaps} maps were saved and ${computedMaps} are left to compute, ` +
          `with ${enabled} photos on and ${changed} off`,
      )
  }

  const archiveOf = (stage) => exported.stages[`export:${stage}`].files[0].file
  const inputs = []
  for (const stage of stages) {
    if (stage === 'octree' && !reference.stages.octree) {
      console.log(`   no octree input: the dense cloud is below the size that gets one`)
      continue
    }
    // The octree's input is the DEM's, which holds the finished octree, without it.
    const archive = stage === 'octree' ? join(dir, 'octree.websfm') : archiveOf(stage)
    if (stage === 'octree' && !(await withoutOctree(archiveOf('dem'), archive)))
      throw new Error(`${set.id}: the project after the dense stage has no octree to leave out`)
    inputs.push({ stage, archive, manifest: manifestOf({ set, stage, reference, build, config, digests }) })
  }
  // Every archive is checked before the first is moved: stripping reads the DEM's.
  for (const input of inputs)
    await refuseLaterContent(input).catch((e) => {
      throw new Error(`${set.id}: nothing is published, ${e.message}`, { cause: e })
    })
  for (const published of await publish(INPUTS, set.id, version, inputs)) console.log(`== published ${published}`)
  console.log(`   runs: ${dir}; stages of the chain: ${CHAIN.join(', ')}`)
}

const { sets, flags } = commandLine(process.argv.slice(2))
try {
  if (!sets.length || !flags.build || !flags.version)
    throw new Error('usage: make.mjs <set>… --build <frozen build> --version <n> [--extra c.json] [--port p] [--dry]')
  const path = resolve(flags.build)
  // A dry run prints the plan without a build to read.
  const build = { path, about: flags.dry ? null : describeBuild(path) }
  const extra = flags.extra ? JSON.parse(readFileSync(flags.extra, 'utf8')) : {}
  for (const set of chooseSets(sets))
    await make(set, { build, version: flags.version, extra, port: flags.port, dry: flags.dry })
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
}
