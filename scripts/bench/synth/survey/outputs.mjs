// The files of a survey: photos with their EXIF, rasters, mesh, and the hashes of all of it.
// JPEG through PIL, GeoTIFF through GDAL (system Python), EXIF through exiftool.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const python = (script, args, options) => execFileSync('python3', ['-I', join(here, script), ...args], options)

const bytesOf = (array) => new Uint8Array(array.buffer, array.byteOffset, array.byteLength)

/** A typed array as a file, in the machine's (little-endian) order, however large. */
export function writeArray(path, array) {
  const bytes = bytesOf(array)
  const file = openSync(path, 'w')
  try {
    for (let at = 0; at < bytes.length;) at += writeSync(file, bytes, at, Math.min(1 << 28, bytes.length - at))
  } finally {
    closeSync(file)
  }
}

export function writeJpeg(path, rgb, width, height, { quality, chroma }) {
  python('encode_jpeg.py', [width, height, quality, chroma, path].map(String), { input: Buffer.from(bytesOf(rgb)) })
}

/**
 * The tags a camera of this survey would write. The focal length in pixels is exactly
 * FocalLength × FocalPlaneXResolution (per inch) / 25.4, and there is no 35 mm equivalent,
 * which the app would prefer. `rtk` = standard deviations {h, v} of a fixed solution.
 */
export function exifArgs({ lens, focalMm, make, model, time, lat, lon, altitude, rtk }) {
  const perInch = (lens.fx * 25.4) / focalMm
  const tags = {
    Make: make,
    Model: model,
    FocalLength: focalMm,
    FocalPlaneXResolution: perInch,
    FocalPlaneYResolution: perInch,
    FocalPlaneResolutionUnit: 2,
    DateTimeOriginal: time,
    GPSLatitude: Math.abs(lat),
    GPSLatitudeRef: lat < 0 ? 'S' : 'N',
    GPSLongitude: Math.abs(lon),
    GPSLongitudeRef: lon < 0 ? 'W' : 'E',
    GPSAltitude: Math.abs(altitude),
    GPSAltitudeRef: altitude < 0 ? 1 : 0,
  }
  if (rtk)
    Object.assign(tags, {
      'XMP-drone-dji:RtkFlag': 50,
      'XMP-drone-dji:RtkStdLon': rtk.h,
      'XMP-drone-dji:RtkStdLat': rtk.h,
      'XMP-drone-dji:RtkStdHgt': rtk.v,
    })
  return Object.entries(tags).map(([key, value]) => `-${key}=${value}`)
}

export function writeExif(path, args) {
  execFileSync('exiftool', ['-q', '-n', '-overwrite_original', ...args, path])
}

/** GeoTIFF of the heights, and of the colours when `rgb` is given (raw files, then removed). */
export function writeRasters(dir, { heights, rgb }, raster, epsg) {
  const heightsFile = join(dir, 'heights.raw'),
    rgbFile = join(dir, 'rgb.raw'),
    jobFile = join(dir, 'raster.json')
  writeArray(heightsFile, heights)
  writeArray(rgbFile, rgb)
  const { width, height, e0: west, n1: north, cell } = raster
  for (const [out, colours] of [
    ['dsm.tif', null],
    ['ortho.tif', rgbFile],
  ]) {
    const job = { out: join(dir, out), width, height, west, north, cell, epsg, heights: heightsFile, rgb: colours }
    writeFileSync(jobFile, JSON.stringify(job))
    python('write_raster.py', [jobFile])
  }
  for (const file of [heightsFile, rgbFile, jobFile]) rmSync(file)
}

/** Binary PLY of the surface in ENU. */
export function writeMesh(path, { enu, used, faces, kept }) {
  const index = new Int32Array(used.length).fill(-1)
  const vertices = []
  for (let i = 0; i < used.length; i++)
    if (used[i]) {
      index[i] = vertices.length / 3
      vertices.push(enu[i * 3], enu[i * 3 + 1], enu[i * 3 + 2])
    }
  const header = [
    'ply',
    'format binary_little_endian 1.0',
    'comment east-north-up metres about the origin of cameras.json',
    `element vertex ${vertices.length / 3}`,
    'property float x',
    'property float y',
    'property float z',
    `element face ${kept.length}`,
    'property list uchar int vertex_indices',
    'end_header',
    '',
  ].join('\n')
  const body = Buffer.alloc(kept.length * 13)
  kept.forEach((f, t) => {
    body[t * 13] = 3
    for (let c = 0; c < 3; c++) body.writeInt32LE(index[faces[f * 3 + c]], t * 13 + 1 + c * 4)
  })
  writeFileSync(path, Buffer.concat([Buffer.from(header), Buffer.from(bytesOf(Float32Array.from(vertices))), body]))
}

export function sha256File(path) {
  const hash = createHash('sha256')
  const chunk = Buffer.alloc(1 << 22)
  const file = openSync(path, 'r')
  try {
    for (let n; (n = readSync(file, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n))
  } finally {
    closeSync(file)
  }
  return hash.digest('hex')
}

/** `{ relative path: sha256 }` of every file under `root`, but the named ones. */
export function hashTree(root, except = []) {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)))
    .filter((f) => !except.includes(f))
    .sort()
  return Object.fromEntries(files.map((f) => [f, sha256File(join(root, f))]))
}
