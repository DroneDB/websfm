// Keypoint repeatability on known homography warps (warps.mjs): of the keypoints in the
// part both photos show, the share that has its partner within the tolerance, one to one.
//
//   node scripts/bench/score/repeatability.mjs --warps <warps.json> --keypoints <file> [--tolerance 3] [--out x.json]
// --keypoints: a bench run's SfM input dump (`dumpSfmInput: true`, *.sfminput) of the warp
// folder, or {images: {name: {keypoints: [[x, y], …]}}}.

import { readFile } from 'node:fs/promises'
import { buildKnnIndex, knnQuery } from '../../../src/core/products/knn.js'
import { decodeSfmInput } from '../../../tests/bench/sfmInputDump.js'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { readJson } from './lib/inputs.mjs'
import { applyHomography, invertHomography } from './warps.mjs'

// A photo and its warps differ in their extension only when the warp does, so the whole
// file name is the key.
const key = (name) => name.split('/').pop().toLowerCase()

/** → Map file name → [[x, y], …] */
export async function readKeypoints(path) {
  if (path.endsWith('.json')) {
    const doc = await readJson(path)
    if (!doc.images) throw new Error(`${path} has no images`)
    return new Map(Object.entries(doc.images).map(([name, v]) => [key(name), v.keypoints]))
  }
  const { images } = decodeSfmInput(await readFile(path))
  return new Map(images.map((im) => [key(im.name), im.keypoints.map((k) => [k.x, k.y])]))
}

export function repeatabilityOfPair({ H, width, height }, source, warped, { tolerance = 3, border = 16 } = {}) {
  const within = (p) => p && p[0] >= border && p[1] >= border && p[0] < width - border && p[1] < height - border
  const back = invertHomography(H)
  const moved = source
    .filter(within)
    .map(([x, y]) => applyHomography(H, x, y))
    .filter(within)
  const there = warped.filter(([x, y]) => within([x, y]) && within(applyHomography(back, x, y)))
  const fewer = Math.min(moved.length, there.length)
  if (!fewer) return { moved: moved.length, warped: there.length, matched: 0, repeatabilityPct: null }
  const index = buildKnnIndex({ count: there.length, pos: Float64Array.from(there.flatMap(([x, y]) => [x, y, 0])) })
  const K = 8
  const found = new Int32Array(K),
    d2 = new Float64Array(K)
  const candidates = []
  moved.forEach(([x, y], i) => {
    const n = knnQuery(index, x, y, 0, K, found, d2, -1, tolerance * tolerance * (1 + 1e-9))
    for (let k = 0; k < n; k++) candidates.push([d2[k], i, found[k]])
  })
  candidates.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
  const usedA = new Set(),
    usedB = new Set()
  for (const [, i, j] of candidates) {
    if (usedA.has(i) || usedB.has(j)) continue
    usedA.add(i)
    usedB.add(j)
  }
  return {
    moved: moved.length,
    warped: there.length,
    matched: usedA.size,
    repeatabilityPct: (100 * usedA.size) / fewer,
  }
}

export function repeatability(warps, keypoints, options = {}) {
  if (!warps.length) throw new Error('no warps')
  const of = (name) => {
    const k = keypoints.get(key(name))
    if (!k) throw new Error(`no keypoints for "${name}"`)
    return k
  }
  const pairs = warps.map((w) => {
    const r = repeatabilityOfPair(w, of(w.source), of(w.warped), options)
    if (r.repeatabilityPct == null) throw new Error(`"${w.warped}" shares no keypoints' area with "${w.source}"`)
    return { source: w.source, warped: w.warped, ...r }
  })
  return {
    tolerancePx: options.tolerance ?? 3,
    repeatabilityPct: pairs.reduce((s, p) => s + p.repeatabilityPct, 0) / pairs.length,
    pairs,
  }
}

runScorer(import.meta.url, {
  usage: 'repeatability.mjs --warps warps.json --keypoints (x.sfminput | k.json) [--tolerance 3] [--out x.json]',
  options: ['warps', 'keypoints', 'tolerance'],
  async run(v) {
    required(v, 'warps', 'keypoints')
    const { warps } = await readJson(v.warps)
    const keypoints = await readKeypoints(v.keypoints)
    // The homographies are known exactly.
    return { against: 'truth', ...repeatability(warps, keypoints, { tolerance: numberArg(v, 'tolerance', 3) }) }
  },
})
