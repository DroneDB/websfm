// A frozen build: the bench's production build of one source tree, with what it was made
// from written beside it, so that a campaign can tell that it is still the same.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pageHash } from './driver.mjs'

const FROZEN = 'frozen.json'

/** One SHA-256 of the names and bytes of the files under `dir` that `keep` accepts. */
export function treeHash(dir, keep = () => true) {
  if (!existsSync(dir)) return null
  const files = readdirSync(dir, { recursive: true })
    .filter((f) => keep(f) && statSync(join(dir, f)).isFile())
    .sort()
  if (!files.length) return null
  const hash = createHash('sha256')
  for (const f of files) {
    const bytes = readFileSync(join(dir, f))
    hash.update(`${f}\0${bytes.length}\0`)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

/**
 * What a build folder is: its content now, and what `freeze` wrote about its source. A build
 * that does not say which commit it was made from cannot be compared.
 */
export function describeBuild(dir) {
  const content = treeHash(dir, (f) => f !== FROZEN)
  if (!content) throw new Error(`no build in ${dir} (make one with "freeze")`)
  const file = join(dir, FROZEN)
  const made = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  if (!made.commit) throw new Error(`${dir} does not say which commit it was made from: make it with "freeze"`)
  return {
    commit: made.commit,
    dirty: made.dirty ?? null,
    wasmSha256: made.wasmSha256 ?? null,
    contentSha256: content,
    pageSha256: made.pageSha256 ?? null,
  }
}

/** Throws when two builds measure themselves in different ways, or one does not say how. */
export function checkSamePage({ A, B }) {
  if (!A.pageSha256 || !B.pageSha256 || A.pageSha256 !== B.pageSha256)
    throw new Error(
      'the two builds do not have the same bench page (tests/bench): bring the measurement code of today to both trees and freeze them again',
    )
}

/** Build the source tree `tree` into `out` with the bench's build config. */
export function freeze(tree, out) {
  tree = resolve(tree)
  out = resolve(out)
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`)
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: tree, encoding: 'utf8' })
    return r.status === 0 ? r.stdout.trim() : null
  }
  const commit = git('rev-parse', 'HEAD')
  if (!commit) throw new Error(`${tree} is not a git working tree: a frozen build names its commit`)
  const changes = git('status', '--porcelain', '--untracked-files=no', '--', 'src', 'crates', 'scripts', 'tests')
  const build = spawnSync(
    process.execPath,
    [
      join(tree, 'node_modules/vite/bin/vite.js'),
      'build',
      ...['--config', 'scripts/bench/websfm/vite.bench.config.mjs', '--logLevel', 'warn'],
    ],
    { cwd: tree, stdio: 'inherit', env: { ...process.env, BENCH_OUT_DIR: out } },
  )
  if (build.status !== 0) throw new Error(`the build of ${tree} failed (${build.status})`)
  const made = {
    commit,
    dirty: changes == null ? null : changes !== '',
    wasmSha256: treeHash(join(tree, 'src/wasm'), (f) => f.endsWith('.wasm')),
    // The code that measures from inside the page.
    pageSha256: pageHash(tree),
    builtAt: new Date().toISOString(),
  }
  writeFileSync(join(out, FROZEN), JSON.stringify(made, null, 2) + '\n')
  return describeBuild(out)
}
