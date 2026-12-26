// Photos as { width, height, data: RGB bytes }, through the system Python (photo.py).

import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const PHOTO = fileURLToPath(new URL('photo.py', import.meta.url))

function python(args, input) {
  return new Promise((res, rej) => {
    const child = spawn('python3', ['-I', PHOTO, ...args])
    const out = [],
      err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', rej)
    child.on('close', (code) =>
      code ? rej(new Error(`photo.py: ${Buffer.concat(err).toString().trim()}`)) : res(Buffer.concat(out)),
    )
    child.stdin.end(input)
  })
}

export async function decodePhoto(path) {
  const out = await python(['decode', path])
  const end = out.indexOf(10)
  const [width, height] = out.subarray(0, end).toString().split(' ').map(Number)
  return { width, height, data: out.subarray(end + 1) }
}

export const encodePhoto = (path, { width, height, data }) =>
  python(['encode', path, String(width), String(height)], data)

export const photoNames = async (dir) => (await readdir(dir)).filter((n) => /\.(jpe?g|png|tiff?)$/i.test(n)).sort()
