// The files under a folder by size and SHA-256: what two ends compare before they copy.
// The workstation also sends this file to the laptop's Node on its standard input, before
// anything of the bench is there, so it needs nothing but Node.

import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** { 'a/b': { size, sha256 } } of the files under `dir`; folders named in `skip` are left out. */
export async function manifest(dir, skip = []) {
  const out = {}
  const walk = async (prefix) => {
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name
      if (skip.includes(entry.name)) continue
      if (entry.isDirectory()) await walk(name)
      else {
        const file = join(dir, name)
        out[name] = { size: (await stat(file)).size, sha256: await sha256(file) }
      }
    }
  }
  if (existsSync(dir)) await walk('')
  return out
}
