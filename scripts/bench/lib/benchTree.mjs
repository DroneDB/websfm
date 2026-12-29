// The files of this repository that a run of the bench needs on another computer.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { moduleFiles } from '../campaign/driver.mjs'
import { repo } from './paths.mjs'

/**
 * The headless runner and `more`, each with all it imports, and the files that name the
 * packages: { 'scripts/bench/…': { size, sha256 } }, to run a frozen build.
 * @param {string[]} [more] other programs, relative to the repository
 */
export function treeManifest(more = []) {
  const runner = join(repo, 'scripts/bench/websfm/run-bench.mjs')
  const files = [
    ...moduleFiles([runner, ...more.map((f) => join(repo, f))]),
    ...['package.json', 'package-lock.json'].map((f) => join(repo, f)),
  ]
  return Object.fromEntries(
    files.map((file) => {
      const bytes = readFileSync(file)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return [relative(repo, file).replaceAll('\\', '/'), { size: bytes.length, sha256 }]
    }),
  )
}
