// The code that measures: what a campaign must keep as it was from its first run to its last.
// The driver is the headless run and all it imports, the campaign's own code, and the
// sampler. The bench page is part of each frozen build, and has a hash of its own there.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+)\1/g

/** `entries` and every file they import by a relative path, in turn. */
export function moduleFiles(entries, within = () => true) {
  const seen = new Set()
  const queue = entries.map((f) => resolve(f))
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file) || !existsSync(file) || !within(file)) continue
    seen.add(file)
    if (!/\.m?js$/.test(file)) continue
    for (const [, , path] of readFileSync(file, 'utf8').matchAll(IMPORT)) queue.push(resolve(dirname(file), path))
  }
  return [...seen]
}

// One SHA-256 of the files' names under `root` and their bytes.
function filesHash(files, root) {
  const hash = createHash('sha256')
  for (const file of files.map((f) => [relative(root, f), f]).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const bytes = readFileSync(file[1])
    hash.update(`${file[0]}\0${bytes.length}\0`)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

/** The hash of the driver `runBench` (a run-bench.mjs) with this campaign's code. */
export const driverHash = (runBench) =>
  filesHash(
    moduleFiles([runBench, join(HERE, 'cli.mjs'), join(HERE, 'gpu-watchdog.mjs'), join(HERE, 'sampler.py')]),
    HERE,
  )

/** The hash of the bench page of a source tree (its own files, not the app's it calls), or null. */
export function pageHash(tree) {
  const dir = join(tree, 'tests/bench')
  const files = moduleFiles([join(dir, 'bench.js'), join(dir, 'bench.html')], (f) => !relative(dir, f).startsWith('..'))
  return files.length ? filesHash(files, dir) : null
}
