// UseGeo (undistorted drone photos with their adjusted orientations) → bench reference data.
//
//   node scripts/bench/prep/usegeo-prep.mjs <flight dir> <out dir> [--crs EPSG:32632]
//
// The flight dir holds Image_orientations_dataset<n>.xyz (file, centre E N H, omega phi kappa
// in degrees, focal length and principal point in pixels) and Camera_Inputs/ (tp.txt, the
// tie points, and the observations of each photo in Metashape_outputs_images/). Writes:
//   reference.txt      name lat lon h, the camera centres, for `reference.cameras`. The
//                      heights are the dataset's own, above a geoid, passed on as they are:
//                      the products then count from the same zero as the laser scan
//   camera.json        the one camera of the photos, pixel-centre as `sensor` takes it
//   mask.json          the outline of the camera positions [E, N], for `reference.lidar.mask`
//   colmap/            the dataset's cameras as a COLMAP text model (config `colmap`), about
//                      the origin in colmap/origin.json, with the tie points as its points
//
// The orientations are OPALS's: R = Rx(omega) Ry(phi) Rz(kappa) takes the camera (x right,
// y up, z back) to the world, and the principal point is (x0, −y0) from the top left corner.
// The tie points and their observations are those from before the dataset adjusted its
// cameras to the scan, on the photos from before the lens was taken out. So only which photos
// see a point is taken from the observations: each observation is the point as the adjusted
// camera sees it. The points are good for the depth search's range and for choosing source
// photos. They are no truth.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { rotationToQuat, serializeColmapModelParts } from '../../../src/core/io/colmapModel.js'
import { transpose3 } from '../score/lib/geometry.mjs'
import { crsFrame } from '../score/lib/frames.mjs'
import { outline } from '../score/lib/mesh.mjs'

const { values, positionals } = parseArgs({ allowPositionals: true, options: { crs: { type: 'string' } } })
const [dir, out] = positionals
if (!dir || !out) throw new Error('usage: usegeo-prep.mjs <flight dir> <out dir> [--crs EPSG:32632]')
const crs = values.crs ?? 'EPSG:32632'
// The size of the camera's photos.
const WIDTH = 7953,
  HEIGHT = 5279

const rows = async (path) =>
  (await readFile(path, 'utf8'))
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => l.trim().split(/\s+/))

const mul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, v, i) => s + v * B[i][j], 0)))

// World → camera (x right, y down, z forward) of OPALS's three angles in degrees.
function worldToCamera(omega, phi, kappa) {
  const [w, p, k] = [omega, phi, kappa].map((a) => (a * Math.PI) / 180)
  const { cos, sin } = Math
  const Rx = [
    [1, 0, 0],
    [0, cos(w), -sin(w)],
    [0, sin(w), cos(w)],
  ]
  const Ry = [
    [cos(p), 0, sin(p)],
    [0, 1, 0],
    [-sin(p), 0, cos(p)],
  ]
  const Rz = [
    [cos(k), -sin(k), 0],
    [sin(k), cos(k), 0],
    [0, 0, 1],
  ]
  const toCamera = transpose3(mul(mul(Rx, Ry), Rz))
  return [toCamera[0], toCamera[1].map((v) => -v), toCamera[2].map((v) => -v)]
}

const orientations = (await readdir(dir)).filter((f) => /^Image_orientations_.*\.xyz$/.test(f))
if (orientations.length !== 1) throw new Error(`${dir} has ${orientations.length} files of image orientations`)
const cameras = (await rows(join(dir, orientations[0]))).map(([name, ...v]) => {
  const [E, N, H, omega, phi, kappa, f, x0, y0, ...lens] = v.map(Number)
  if (lens.some((term) => term !== 0)) throw new Error(`${name} has a lens: the photos are taken to be undistorted`)
  return { name, C: [E, N, H], R: worldToCamera(omega, phi, kappa), f, cx: x0, cy: -y0 }
})
const [{ f, cx, cy }] = cameras
if (cameras.some((c) => c.f !== f || c.cx !== cx || c.cy !== cy)) throw new Error('the photos have several cameras')

await mkdir(join(out, 'colmap'), { recursive: true })
const frame = crsFrame(crs)
await writeFile(
  join(out, 'reference.txt'),
  cameras
    .map(({ name, C }) => {
      const g = frame.toGeodetic(C)
      return `${name}\t${g.lat.toFixed(10)}\t${g.lon.toFixed(10)}\t${g.h.toFixed(3)}\n`
    })
    .join(''),
)
await writeFile(
  join(out, 'camera.json'),
  JSON.stringify({ width: WIDTH, height: HEIGHT, focal: f, focalUnit: 'px', cx: cx - 0.5, cy: cy - 0.5 }) + '\n',
)
await writeFile(join(out, 'mask.json'), JSON.stringify(outline(Float64Array.from(cameras.flatMap((c) => c.C)))) + '\n')

// The model is about a point near the block: the app keeps positions in 32 bits in places.
const origin = [Math.floor(cameras[0].C[0]), Math.floor(cameras[0].C[1]), 0]
const tiePoints = new Map(
  (await rows(join(dir, 'Camera_Inputs', 'tp.txt'))).map(([id, ...xyz]) => [
    Number(id),
    { point3dId: Number(id), xyz: xyz.map((v, i) => Number(v) - origin[i]), rgb: [128, 128, 128], track: [] },
  ]),
)
const images = []
for (const [at, { name, C, R }] of cameras.entries()) {
  const local = C.map((v, i) => v - origin[i])
  const t = R.map((r) => -(r[0] * local[0] + r[1] * local[1] + r[2] * local[2]))
  const points2D = []
  const seen = await rows(join(dir, 'Camera_Inputs', 'Metashape_outputs_images', name.replace(/\.jpg$/i, '_obs.txt')))
  for (const [id] of seen) {
    const point = tiePoints.get(Number(id))
    if (!point) continue
    const [x, y, z] = R.map((r, i) => r[0] * point.xyz[0] + r[1] * point.xyz[1] + r[2] * point.xyz[2] + t[i])
    const u = cx + (f * x) / z,
      v = cy + (f * y) / z
    if (!(z > 0 && u >= 0 && v >= 0 && u <= WIDTH && v <= HEIGHT)) continue
    point.track.push([at + 1, points2D.length])
    points2D.push([u, v, point.point3dId])
  }
  images.push({ imageId: at + 1, q: rotationToQuat(R), t, cameraId: 1, name, points2D })
}
// A point that one photo sees is none.
const points3D = [...tiePoints.values()].filter((p) => p.track.length > 1)
const kept = new Set(points3D.map((p) => p.point3dId))
for (const im of images) im.points2D = im.points2D.map(([u, v, id]) => [u, v, kept.has(id) ? id : -1])
const model = {
  cameras: [{ cameraId: 1, model: 'PINHOLE', width: WIDTH, height: HEIGHT, params: [f, f, cx, cy] }],
  images,
  points3D,
}
for (const [file, parts] of Object.entries(serializeColmapModelParts(model)))
  await writeFile(join(out, 'colmap', file), [...parts].join(''))
await writeFile(join(out, 'colmap', 'origin.json'), JSON.stringify({ crs, origin }) + '\n')
console.log(
  `${cameras.length} cameras, ${points3D.length} tie points, ` +
    `${images.reduce((s, i) => s + i.points2D.length, 0)} observations → ${out}`,
)
