// Check published frozen inputs: each stage runs alone from its input, in a new browser
// profile, and must give the digest of the run that made it (README.md ▸ Frozen stage
// inputs).
//
//   node scripts/bench/inputs/verify.mjs <set>… [--version <n>] [--stage depth,dem]
//        [--build <frozen build>] [--extra <config.json>] [--port <p>] [--dry]
//
// One version for the whole set: without `--version` the highest that any stage of it has.
// Without `--build` the build that made the input. Ends with 0 when every input holds, else
// 1; an input that is missing or cannot be read does not hold, and the others are still run.

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describeBuild } from '../campaign/build.mjs'
import { INPUTS, STAGES, inputArgs, inputDir, latestVersion, openInput, readInput, runStages } from './inputs.mjs'
import { verdictOf } from './verdict.mjs'
import { chooseSets, commandLine, inputStages, runBench, runFolder } from './runs.mjs'

/** The inputs that a command names, all of one version (null when the set has none). */
function namedInputs(set, { version, stage }) {
  const wanted = stage ? stage.split(',') : inputStages(set)
  const unknown = wanted.find((s) => !STAGES.includes(s))
  if (unknown) throw new Error(`no stage "${unknown}" (${STAGES.join(', ')})`)
  const published = inputStages(set).map((s) => latestVersion(INPUTS, set.id, s) ?? 0)
  const one = version ?? (Math.max(...published) || null)
  return wanted.map((s) => ({ set: set.id, stage: s, version: one }))
}

/** Whether the set's dense cloud got no octree, so that its version has no octree input. */
function hasNoOctree(ref) {
  if (ref.stage !== 'octree' || !ref.version || existsSync(inputDir(INPUTS, ref))) return false
  return readInput(INPUTS, { ...ref, stage: 'dem' }).manifest.octree === 'none'
}

/** Run one stage from its input. → what verify.json says of it, or null (`--dry`) */
async function check(ref, { dir, flags, extra }) {
  if (!ref.version) throw new Error(`no published input in ${INPUTS}`)
  const { manifest } = readInput(INPUTS, ref)
  const build = flags.build ? resolve(flags.build) : manifest.build.path
  console.log(`   from ${inputDir(INPUTS, ref)}, build ${build}`)
  // The project unpacked into the run's browser profile, deleted after it.
  console.log(`   disk: about ${(manifest.size / 1e9).toFixed(1)} GB while it runs`)
  if (flags.dry) return null
  const about = describeBuild(build)
  const same = about.contentSha256 === manifest.build.contentSha256
  if (!flags.build && !same) throw new Error(`${build} is not the build that made the input any more`)
  const input = await openInput(INPUTS, ref)
  const result = await runBench({
    dir,
    label: ref.stage,
    config: { ...manifest.settings, ...extra },
    build,
    port: flags.port,
    args: inputArgs(input, { check: true }),
  })
  return { build: about.commit, sameBuild: same, demSource: null, ...verdictOf(manifest, result) }
}

async function verify(set, flags, extra) {
  const refs = namedInputs(set, flags)
  const dir = flags.dry ? null : runFolder(set.id, 'verify')
  const checks = []
  for (const ref of refs) {
    console.log(`== ${ref.set}/${ref.stage} v${ref.version ?? '-'}: ${runStages(ref.stage)}`)
    let result
    try {
      if (hasNoOctree(ref)) {
        console.log('   no octree input: the dense cloud is below the size that gets one')
        continue
      }
      result = await check(ref, { dir, flags, extra })
    } catch (e) {
      result = { ok: false, problems: [e.message] }
    }
    if (!result) continue
    checks.push({ ...ref, ...result })
    console.log(`   ${result.ok ? 'holds' : `FAILS: ${result.problems.join('; ')}`}`)
    if (result.demSource) console.log(`   the DEM read its points from ${result.demSource}`)
  }
  if (dir) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'verify.json'), JSON.stringify(checks, null, 2) + '\n')
  }
  return checks
}

const { sets, flags } = commandLine(process.argv.slice(2), { stage: {} })
try {
  if (!sets.length)
    throw new Error('usage: verify.mjs <set>… [--version n] [--stage s,s] [--build b] [--extra c.json] [--dry]')
  const extra = flags.extra ? JSON.parse(readFileSync(flags.extra, 'utf8')) : {}
  const chosen = chooseSets(sets)
  const checks = []
  const unchecked = []
  for (const set of chosen) {
    const of = await verify(set, flags, extra)
    if (!of.length) unchecked.push(set.id)
    checks.push(...of)
  }
  if (!flags.dry) {
    const failed = checks.filter((c) => !c.ok)
    console.log(`== ${checks.length - failed.length} of ${checks.length} inputs hold`)
    // A cloud too large to grid from memory takes another path to the DEM: one set of
    // several must have shown it.
    const dems = checks.filter((c) => c.stage === 'dem')
    const unproven = chosen.length > 1 && dems.length && !dems.some((c) => c.demSource === 'octree')
    if (unproven) console.log('== no set read its DEM from the octree: that path is not checked')
    if (unchecked.length) console.log(`== nothing was checked of ${unchecked.join(', ')}`)
    if (failed.length || unproven || unchecked.length) process.exitCode = 1
  }
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
}
