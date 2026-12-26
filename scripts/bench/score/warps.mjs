// Seeded homography warps of photos, for keypoint repeatability: a folder with the photos,
// their warps and warps.json {warps: [{source, warped, H, width, height}]}, H taking a
// source pixel to a warped pixel (the first pixel's centre is 0, 0). Run the detection on
// that folder, then repeatability.mjs.
//
//   node scripts/bench/score/warps.mjs --photos <dir> --dir <new folder> [--warps 2] [--limit 20] [--seed 1] [--out x.json]

import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { solveLinear } from '../../../src/core/linearSolve.js'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { seededPick } from './lib/blockShift.mjs'
import { decodePhoto, encodePhoto, photoNames } from './lib/image.mjs'

/** H (row-major 3 × 3) applied to (x, y); null behind the plane. */
export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8]
  return w > 0 ? [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w] : null
}

export function invertHomography(H) {
  const [a, b, c, d, e, f, g, h, i] = H
  const adj = [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f]
  adj.push(d * h - e * g, b * g - a * h, a * e - b * d)
  const det = a * adj[0] + b * adj[3] + c * adj[6]
  if (!det) throw new Error('a homography cannot be inverted')
  return adj.map((v) => v / det)
}

/**
 * A turn of up to ±30°, a scale of 0.75 to 1.25 about the middle, and each corner moved by
 * up to 8 % of the photo's size, which gives the perspective.
 */
export function randomHomography(seed, width, height) {
  const rand = seededRandom(seed)
  const span = (a) => (2 * rand() - 1) * a
  const turn = span(Math.PI / 6),
    scale = 1 + span(0.25)
  const cx = (width - 1) / 2,
    cy = (height - 1) / 2
  const A = [],
    b = []
  for (const [x, y] of [
    [0, 0],
    [width - 1, 0],
    [width - 1, height - 1],
    [0, height - 1],
  ]) {
    const u = cx + scale * (Math.cos(turn) * (x - cx) - Math.sin(turn) * (y - cy)) + span(0.08 * width)
    const v = cy + scale * (Math.sin(turn) * (x - cx) + Math.cos(turn) * (y - cy)) + span(0.08 * height)
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y])
    b.push(u, v)
  }
  const h = solveLinear(A, b)
  if (!h) throw new Error('no homography for these corners')
  return [...h, 1]
}

/** The photo seen through H, the same size, bilinear; black where the source has nothing. */
export function warpPhoto({ width, height, data }, H) {
  const back = invertHomography(H)
  const out = Buffer.alloc(3 * width * height)
  for (let v = 0; v < height; v++)
    for (let u = 0; u < width; u++) {
      const p = applyHomography(back, u, v)
      if (!p || p[0] < 0 || p[1] < 0 || p[0] > width - 1 || p[1] > height - 1) continue
      const x = Math.min(width - 2, Math.floor(p[0])),
        y = Math.min(height - 2, Math.floor(p[1]))
      const tx = p[0] - x,
        ty = p[1] - y,
        at = 3 * (y * width + x),
        below = at + 3 * width
      for (let c = 0; c < 3; c++)
        out[3 * (v * width + u) + c] = Math.round(
          (1 - ty) * ((1 - tx) * data[at + c] + tx * data[at + 3 + c]) +
            ty * ((1 - tx) * data[below + c] + tx * data[below + 3 + c]),
        )
    }
  return { width, height, data: out }
}

runScorer(import.meta.url, {
  usage: 'warps.mjs --photos dir --dir new-folder [--warps 2] [--limit 20] [--seed 1] [--out x.json]',
  options: ['photos', 'dir', 'warps', 'limit', 'seed'],
  async run(v) {
    required(v, 'photos', 'dir')
    const seed = numberArg(v, 'seed', 1),
      each = numberArg(v, 'warps', 2)
    const all = await photoNames(v.photos)
    if (!all.length) throw new Error(`no photo in ${v.photos}`)
    const names = seededPick(all, numberArg(v, 'limit', 20), seed)
    await mkdir(v.dir, { recursive: true })
    const warps = []
    for (const [i, name] of names.entries()) {
      const photo = await decodePhoto(join(v.photos, name))
      await copyFile(join(v.photos, name), join(v.dir, name))
      for (let k = 1; k <= each; k++) {
        const H = randomHomography(seed * 65537 + i * 257 + k, photo.width, photo.height)
        const warped = `${name.replace(/\.[^.]+$/, '')}_warp${k}.png`
        await encodePhoto(join(v.dir, warped), warpPhoto(photo, H))
        warps.push({ source: name, warped, H, width: photo.width, height: photo.height })
      }
    }
    await writeFile(join(v.dir, 'warps.json'), JSON.stringify({ seed, warps }, null, 2) + '\n')
    return { photos: names.length, warps: warps.length, dir: v.dir }
  },
})
