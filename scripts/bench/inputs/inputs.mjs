// Frozen stage inputs: what one is, where it lives and how a run uses it. An input is a
// project file (.websfm) as it stood before one stage, with a manifest.json of what made
// it, under <eval root>/inputs/<set>/<stage>/v<n>/. A published version is never written
// again (README.md ▸ Frozen stage inputs).

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, readdirSync, statfsSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { EVAL } from '../lib/paths.mjs'

export const INPUTS = join(EVAL, 'inputs')
export const ARCHIVE = 'input.websfm'
export const MANIFEST = 'manifest.json'

/** The stages of a complete run, in order. */
export const CHAIN = ['detect', 'match', 'recon', 'depth', 'dense', 'dem', 'ortho', 'mesh', 'texture']
/** The stages that have an input: the octree is built by itself while a project opens. */
export const STAGES = [...CHAIN, 'octree']

/** The stages whose products the input of `stage` already holds. */
export const upstreamOf = (stage) => CHAIN.slice(0, CHAIN.indexOf(stage === 'octree' ? 'dem' : stage))

export const inputName = ({ set, stage }) => `${set}/${stage}`
export const inputDir = (root, { set, stage, version }) => join(root, set, stage, `v${version}`)

/** `{ set, stage, version }` as a plan or a command gives it; throws on another shape. */
export function checkRef(ref) {
  const { set, stage, version } = ref ?? {}
  if (!/^[\w.-]+$/.test(set ?? '') || /^\.+$/.test(set))
    throw new Error(`an input needs a "set", not ${JSON.stringify(set)}`)
  if (!STAGES.includes(stage)) throw new Error(`an input's "stage" is one of ${STAGES.join(', ')}`)
  if (!Number.isInteger(version) || version < 1) throw new Error(`an input's "version" is a number from 1`)
  return { set, stage, version }
}

export async function hashFile(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { highWaterMark: 8 * 2 ** 20 })) hash.update(chunk)
  return hash.digest('hex')
}

/** A published input: { dir, file, manifest }. The bytes are not read (`openInput`). */
export function readInput(root, ref) {
  const at = checkRef(ref)
  const dir = inputDir(root, at)
  const file = join(dir, ARCHIVE)
  if (!existsSync(join(dir, MANIFEST)) || !existsSync(file)) throw new Error(`no input in ${dir}`)
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'))
  for (const [key, value] of Object.entries(at))
    if (manifest[key] !== value) throw new Error(`${dir}: the manifest is of another ${key} (${manifest[key]})`)
  return { dir, file, manifest }
}

/** A published input whose archive is the one its manifest describes. */
export async function openInput(root, ref) {
  const input = readInput(root, ref)
  const { size, sha256 } = input.manifest
  const actual = (await stat(input.file)).size
  if (actual !== size) throw new Error(`${input.file} is ${actual} bytes, not ${size} as its manifest says`)
  const hash = await hashFile(input.file)
  if (hash !== sha256)
    throw new Error(`${input.file} does not have the SHA-256 of its manifest (${hash}, not ${sha256})`)
  return input
}

/** The highest version of an input, or null. */
export function latestVersion(root, set, stage) {
  const dir = join(root, set, stage)
  const versions = existsSync(dir)
    ? readdirSync(dir).flatMap((n) => (/^v(\d+)$/.exec(n) ? [Number(n.slice(1))] : []))
    : []
  return versions.length ? Math.max(...versions) : null
}

/** Throws when a version of these stages is there already. */
export function assertUnpublished(root, set, stages, version) {
  for (const stage of stages) {
    const dir = inputDir(root, checkRef({ set, stage, version }))
    if (existsSync(dir)) throw new Error(`${dir} is published already: an input is never written again (--version)`)
  }
}

/**
 * Publish the inputs of one set: each `{ stage, archive, manifest }` gets its folder. The
 * archives are moved (same disk), written beside their folders first and renamed into place,
 * so a folder is either a whole input or not there. An error takes every move back: no
 * folder of this call stays, and each archive is again where it was.
 */
export async function publish(root, set, version, inputs) {
  assertUnpublished(
    root,
    set,
    inputs.map((i) => i.stage),
    version,
  )
  const staging = join(root, set, `.v${version}-${process.pid}.partial`)
  const moves = []
  const move = async (from, to) => {
    await rename(from, to)
    moves.push({ from, to })
  }
  const published = []
  try {
    for (const { stage, archive, manifest } of inputs) {
      const dir = join(staging, stage)
      await mkdir(dir, { recursive: true })
      await move(archive, join(dir, ARCHIVE))
      const full = {
        schema: 1,
        set,
        stage,
        version,
        file: ARCHIVE,
        sha256: await hashFile(join(dir, ARCHIVE)),
        size: (await stat(join(dir, ARCHIVE))).size,
        ...manifest,
      }
      await writeFile(join(dir, MANIFEST), JSON.stringify(full, null, 2) + '\n')
    }
    for (const { stage } of inputs) {
      const to = inputDir(root, { set, stage, version })
      await mkdir(dirname(to), { recursive: true })
      // A rename onto a folder that has files fails; an empty one is not an input.
      if (existsSync(to)) throw new Error(`${to} is published already`)
      await move(join(staging, stage), to)
      published.push(to)
    }
  } catch (error) {
    try {
      for (const { from, to } of moves.reverse()) await rename(to, from)
    } catch (e) {
      // The archives are hours of work: what could not be moved back is left where it is.
      throw new Error(`${error.message}; and taking it back failed, look in ${staging}: ${e.message}`, { cause: error })
    }
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  await rm(staging, { recursive: true, force: true })
  return published
}

/**
 * The config entries that set a memory budget for one stage. A run from a frozen input may
 * set only the run's own (`memBudgetGb`, `memBudgetScope`): a stage budget changes the
 * working size, and with it what the stage takes over from its input.
 */
export const stageBudgets = (config) =>
  Object.entries(config ?? {})
    .filter(([, v]) => v && typeof v === 'object' && v.memBudgetBytes != null)
    .map(([k]) => k)

export function refuseStageBudgets(config, what = 'config') {
  const keys = stageBudgets(config)
  if (keys.length)
    throw new Error(
      `${what}: "memBudgetBytes" of ${keys.join(', ')} cannot be used with a frozen input; set "memBudgetGb" for the run`,
    )
}

/** The `stages` of a run that measures `stage` from its input. */
export const runStages = (stage) => (stage === 'octree' ? 'openproject' : `openproject,${stage}`)

/**
 * The bench arguments of a run from an input. `check`: the page also takes the digests of
 * what the input holds after opening (else the manifest's are recorded).
 */
export function inputArgs({ dir, file, manifest }, { check = false } = {}) {
  const { set, stage, version, sha256, expect } = manifest
  return [
    ...['--openProject', file],
    ...['--stages', runStages(stage)],
    ...['--input', JSON.stringify({ set, stage, version, sha256, dir, check, expect })],
  ]
}

// ── disk ──

/** A published set must leave this much of the disk free. */
export const MIN_FREE_BYTES = 200e9

export function freeBytes(dir) {
  let at = dir
  while (!existsSync(at)) at = dirname(at)
  const { bavail, bsize } = statfsSync(at)
  return bavail * bsize
}
