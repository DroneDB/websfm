// The renderer against scenes whose answers are known: a textured plane with a box on it,
// about 300 m from the origin, where a flat UTM grid and the ENU frame differ by
// millimetres. The test of the whole survey writes its files, so it needs Python (PIL,
// GDAL) and exiftool and is skipped without them.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import exifr from 'exifr'
import { fromFile } from 'geotiff'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exifPoseFromMetadata } from '../../../../src/core/io/exifPose.js'
import { normalizeExifMetadata } from '../../../../src/core/io/metadata.js'
import { resolveK } from '../../../../src/core/sfm/reconstruction.js'
import { makeCaster, shared } from './bvh.mjs'
import { idealRay, projectPoint, rotationFromAttitude } from './camera.mjs'
import { planFlight } from './flight.mjs'
import { makeSurveyFrame } from './frame.mjs'
import { pixelNormalAt } from './random.mjs'
import { fillRays, rasterBand, renderBand, toLinear, toSrgb8 } from './render.mjs'
import { makeScene } from './scene.mjs'
import { finishBand, noiseSeed } from './sensor.mjs'
import { copyTiles, layoutPages } from './textures.mjs'
import { rasterGrid, renderSurvey } from './survey.mjs'
import { SURVEYS } from './surveys.mjs'

const OFFSET = { e: 475246, n: 5633610 }
const CRS = 'EPSG:32634'
const GROUND = 200,
  TOP = 206
// Model coordinates (metres from the offset): a square of ground and a box standing on it.
const PLANE = { x0: 192, y0: 192, size: 40 }
const BOX = { x0: 207, y0: 209, x1: 213, y1: 215 }
const frame = makeSurveyFrame({ crs: CRS, origin: OFFSET })

const texture = (width, colourAt) => {
  const data = new Uint8Array(width * width * 3)
  for (let row = 0; row < width; row++)
    for (let col = 0; col < width; col++) data.set(colourAt(col, row), (row * width + col) * 3)
  return { width, height: width, data }
}

// Quads as two triangles each, corners in the order of the texture's (0,0) (1,0) (1,1) (0,1).
function modelOf(quads, pages) {
  const vertices = [],
    faces = [],
    uvs = [],
    facePage = []
  const uv = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ]
  for (const { corners, page } of quads) {
    const first = vertices.length / 3
    vertices.push(...corners.flat())
    for (const tri of [
      [0, 1, 2],
      [0, 2, 3],
    ]) {
      faces.push(...tri.map((c) => first + c))
      uvs.push(...tri.flatMap((c) => uv[c]))
      facePage.push(page)
    }
  }
  return {
    vertices: Float64Array.from(vertices),
    faces: Int32Array.from(faces),
    uvs: Float64Array.from(uvs),
    facePage: Int32Array.from(facePage),
    pages,
  }
}

const flat = (x0, y0, x1, y1, z) => [
  [x0, y0, z],
  [x1, y0, z],
  [x1, y1, z],
  [x0, y1, z],
]
const wall = (ax, ay, bx, by) => [
  [ax, ay, GROUND],
  [bx, by, GROUND],
  [bx, by, TOP],
  [ax, ay, TOP],
]
// The corners of a box's floor plan, anticlockwise from above.
const plan = ({ x0, y0, x1, y1 }) => flat(x0, y0, x1, y1).map(([x, y]) => [x, y])
const planeQuad = { corners: flat(PLANE.x0, PLANE.y0, PLANE.x0 + PLANE.size, PLANE.y0 + PLANE.size, GROUND), page: 0 }

// Ground in squares of 5 m, each of its own colour; the box in one colour.
const squares = (col, row) => [30 * Math.floor(col / 32) + 20, 30 * Math.floor(row / 32) + 20, 90]
const boxModel = (corners = plan(BOX), more = [], morePages = []) =>
  modelOf(
    [
      planeQuad,
      { corners: corners.map(([x, y]) => [x, y, TOP]), page: 1 },
      ...corners.map((a, i) => ({ corners: wall(...a, ...corners[(i + 1) % 4]), page: 1 })),
      ...more,
    ],
    [texture(256, squares), texture(8, () => [220, 60, 40]), ...morePages],
  )

const sceneOf = (model) => {
  const scene = makeScene(model, frame, { offset: OFFSET })
  scene.pages = layoutPages(scene, new Uint8Array(scene.page.length).fill(1), model.pages)
  scene.pages.forEach((page, i) => copyTiles(model.pages[i].data, page))
  return scene
}

const camera = (x, y, height, yaw, tilt, roll) => ({
  R: rotationFromAttitude(yaw, tilt, roll),
  C: frame.utmToEnu(OFFSET.e + x, OFFSET.n + y, height),
})

const LENS = {
  width: 400,
  height: 300,
  fx: 300,
  fy: 300,
  cx: 195.2,
  cy: 152.6,
  k1: -0.12,
  k2: 0.1,
  k3: -0.02,
  p1: 0.001,
  p2: -0.0015,
}

function render(scene, cam, lens, n = 3) {
  const rays = shared(Float32Array, lens.width * lens.height * n * n * 2)
  fillRays(lens, n, rays, 0, lens.height)
  const colour = new Float32Array(lens.width * lens.height * 3),
    depth = new Float32Array(lens.width * lens.height)
  const met = renderBand(scene, makeCaster(scene), cam, lens, n, [0, 0, 0], rays, 0, lens.height, colour, depth)
  return { colour, depth, ...met }
}

describe('lens', () => {
  // OpenCV's model written out: the app's own code stays out of what it is compared with.
  const recorded = ({ fx, fy, cx, cy, k1, k2, k3, p1, p2 }, x, y) => {
    const r2 = x * x + y * y
    const radial = 1 + k1 * r2 + k2 * r2 ** 2 + k3 * r2 ** 3
    return [
      fx * (x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x)) + cx,
      fy * (y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y) + cy,
    ]
  }

  it.each([
    ['wietrznia', 0.6, 0.4],
    ['wietrznia', -0.65, 0.1],
    ['wietrznia', 0.05, -0.48],
    ['zoo', 0.6, 0.4],
    ['zoo', -0.6, -0.45],
    ['zoo', 0.3, -0.1],
  ])('of %s records the ray (%f, %f) where the OpenCV formula says', (name, x, y) => {
    const { lens } = SURVEYS[name]
    const [u, v] = recorded(lens, x, y)
    const eye = {
      R: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      C: [0, 0, 0],
    }
    const p = projectPoint(eye, lens, [7 * x, 7 * y, 7])
    expect(Math.hypot(p.u - u, p.v - v)).toBeLessThan(1e-8)
    const ray = idealRay(lens, u, v)
    expect(lens.fx * Math.hypot(ray[0] - x, ray[1] - y)).toBeLessThan(1e-3)
  })
})

describe('photo', () => {
  it('puts a known point of the surface at its projected pixel, within 0.01 px', () => {
    // Soft dots on black ground, 0.3 m (3 px) wide.
    const size = 1024,
      texel = PLANE.size / size,
      sigma = 0.3
    const dots = [
      [211, 212],
      [203, 206],
      [218, 216],
      [204, 218],
      [217, 205],
    ]
    const light = (x, y) =>
      dots.reduce((sum, [dx, dy]) => sum + Math.exp(-((x - dx) ** 2 + (y - dy) ** 2) / (2 * sigma ** 2)), 0)
    const page = texture(size, (col, row) => {
      const v = toSrgb8(light(PLANE.x0 + (col + 0.5) * texel, PLANE.y0 + PLANE.size - (row + 0.5) * texel))
      return [v, v, v]
    })
    const scene = sceneOf(modelOf([planeQuad], [page]))
    const cam = camera(210, 211, GROUND + 30, 25, 8, 4)
    const { colour } = render(scene, cam, LENS)

    const { enu } = scene
    const corner = (i) => Array.from(enu.subarray(i * 3, i * 3 + 3))
    for (const [x, y] of dots) {
      // Where the model point (x, y) is in ENU: on the triangle it falls in, as drawn.
      const s = (x - PLANE.x0) / PLANE.size,
        t = (y - PLANE.y0) / PLANE.size
      const [a, b, c, d] = [0, 1, 2, 3].map(corner)
      const at = (ds, dt) => {
        const ss = s + ds / PLANE.size,
          tt = t + dt / PLANE.size
        return [0, 1, 2].map((i) =>
          ss >= tt ? a[i] + ss * (b[i] - a[i]) + tt * (c[i] - b[i]) : a[i] + tt * (d[i] - a[i]) + ss * (c[i] - d[i]),
        )
      }
      // The dot's centre of light in the photo, by the forward model alone: each patch of
      // the ground weighted by its light and by the pixels it covers.
      let sum = 0,
        su = 0,
        sv = 0
      const step = sigma / 8
      for (let dy = -5 * sigma; dy <= 5 * sigma; dy += step)
        for (let dx = -5 * sigma; dx <= 5 * sigma; dx += step) {
          const p = projectPoint(cam, LENS, at(dx, dy)),
            px = projectPoint(cam, LENS, at(dx + step, dy)),
            py = projectPoint(cam, LENS, at(dx, dy + step))
          const area = Math.abs((px.u - p.u) * (py.v - p.v) - (px.v - p.v) * (py.u - p.u))
          const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma ** 2)) * area
          sum += w
          su += w * p.u
          sv += w * p.v
        }
      const expected = [su / sum, sv / sum]

      const centre = projectPoint(cam, LENS, at(0, 0))
      expect(Math.min(centre.u, centre.v, LENS.width - centre.u, LENS.height - centre.v)).toBeGreaterThan(20)
      let total = 0,
        mu = 0,
        mv = 0
      for (let v = Math.round(centre.v) - 18; v <= Math.round(centre.v) + 18; v++)
        for (let u = Math.round(centre.u) - 18; u <= Math.round(centre.u) + 18; u++) {
          const w = colour[(v * LENS.width + u) * 3]
          total += w
          mu += w * u
          mv += w * v
        }
      expect(Math.hypot(mu / total - expected[0], mv / total - expected[1])).toBeLessThan(0.01)
    }
  })

  it('has its top to the north and its right to the east when it looks down heading north', () => {
    const cam = camera(212, 212, GROUND + 30, 0, 0, 0)
    const at = (x, y) => projectPoint(cam, LENS, frame.utmToEnu(OFFSET.e + x, OFFSET.n + y, GROUND))
    expect(at(217, 212).u).toBeGreaterThan(at(212, 212).u + 30)
    expect(at(212, 217).v).toBeLessThan(at(212, 212).v - 30)
  })

  it('gives the depth along the axis of the surface each pixel centre sees', () => {
    const scene = sceneOf(boxModel())
    const cam = camera(204, 207, GROUND + 25, 40, 25, -3)
    const { depth } = render(scene, cam, LENS)
    let box = 0
    for (let v = 3; v < LENS.height; v += 7)
      for (let u = 3; u < LENS.width; u += 7) {
        const d = depth[v * LENS.width + u]
        if (d < 0) continue
        const [x, y] = idealRay(LENS, u, v)
        const X = [0, 1, 2].map((i) => cam.C[i] + d * (cam.R[0][i] * x + cam.R[1][i] * y + cam.R[2][i]))
        const back = projectPoint(cam, LENS, X)
        expect(Math.hypot(back.u - u, back.v - v)).toBeLessThan(1e-3)
        expect(back.depth).toBeCloseTo(d, 9)
        // On one of the planes of the scene: its distance to the nearest triangle's plane.
        const distances = []
        for (let t = 0; t < scene.page.length; t++) {
          const [p, e1, e2] = [0, 3, 6].map((o) => Array.from(scene.tri.subarray(t * 9 + o, t * 9 + o + 3)))
          const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
          const length = Math.hypot(...n)
          distances.push(Math.abs(n.reduce((s, c, i) => s + c * (X[i] - p[i]), 0)) / length)
          if (distances[t] < 1e-4 && scene.page[t] === 1) box++
        }
        expect(Math.min(...distances)).toBeLessThan(1e-4)
      }
    expect(box).toBeGreaterThan(20)
  })
})

describe('rasters', () => {
  const scene = sceneOf(boxModel())
  const cast = (grid) => {
    const heights = new Float32Array(grid.width * grid.height),
      rgb = new Uint8Array(grid.width * grid.height * 3)
    rasterBand(scene, makeCaster(scene), frame, { ...grid, top: 300 }, 0, grid.height, heights, rgb)
    return { heights, rgb }
  }

  it('hold at each cell centre the height and the colour of the first surface from above', () => {
    const grid = rasterGrid({ e0: OFFSET.e + 195, n0: OFFSET.n + 195, e1: OFFSET.e + 229, n1: OFFSET.n + 229 }, 0.25)
    const { heights, rgb } = cast(grid)
    let checked = 0
    for (let row = 0; row < grid.height; row += 3)
      for (let col = 0; col < grid.width; col += 3) {
        const x = grid.e0 + (col + 0.5) * grid.cell - OFFSET.e,
          y = grid.n1 - (row + 0.5) * grid.cell - OFFSET.n
        const onBox = x > BOX.x0 && x < BOX.x1 && y > BOX.y0 && y < BOX.y1
        // Away from the borders between the squares, where the texture blends two colours.
        const edge = (v) => Math.abs((v % 5) - 2.5) > 2.2
        if (edge(x - PLANE.x0) || edge(y - PLANE.y0)) continue
        const at = row * grid.width + col
        expect(heights[at]).toBeCloseTo(onBox ? TOP : GROUND, 3)
        const texel = PLANE.size / 256
        const expected = onBox ? [220, 60, 40] : squares((x - PLANE.x0) / texel, (PLANE.y0 + PLANE.size - y) / texel)
        expect(Array.from(rgb.subarray(at * 3, at * 3 + 3))).toEqual(expected)
        checked++
      }
    expect(checked).toBeGreaterThan(1000)
  })

  it('place an edge of the box, 300 m from the origin, within 1 mm of the mesh', () => {
    const cell = 0.0005
    const grid = rasterGrid(
      { e0: OFFSET.e + BOX.x1 - 0.01, n0: OFFSET.n + 212, e1: OFFSET.e + BOX.x1 + 0.01, n1: OFFSET.n + 212 + cell },
      cell,
    )
    const { heights } = cast(grid)
    const last = heights.subarray(0, grid.width).findLastIndex((h) => h > TOP - 1)
    const edge = frame.utmToEnu(grid.e0 + (last + 1) * cell, grid.n1 - cell / 2, TOP)
    // The edge of the top in the mesh: its two corners at x1.
    const { enu } = scene
    const corner = (x, y) => {
      const want = frame.utmToEnu(OFFSET.e + x, OFFSET.n + y, TOP)
      for (let i = 0; i < enu.length; i += 3)
        if (Math.hypot(enu[i] - want[0], enu[i + 1] - want[1], enu[i + 2] - want[2]) < 1e-9) return [enu[i], enu[i + 1]]
      return null
    }
    const a = corner(BOX.x1, BOX.y0),
      b = corner(BOX.x1, BOX.y1)
    const off =
      Math.abs((b[0] - a[0]) * (edge[1] - a[1]) - (b[1] - a[1]) * (edge[0] - a[0])) /
      Math.hypot(b[0] - a[0], b[1] - a[1])
    expect(off).toBeLessThan(1e-3)
  })
})

describe('the back of a triangle', () => {
  // A plate of 4 m over the ground, seen from above.
  const up = flat(208, 208, 212, 212, GROUND + 3)
  it.each([
    ['facing up', up, 0],
    ['facing down', [up[0], up[3], up[2], up[1]], 1],
  ])('is counted on a plate %s', (_, corners, share) => {
    const pages = [texture(8, () => [90, 90, 90])]
    const scene = sceneOf(modelOf([planeQuad, { corners, page: 0 }], pages))
    const grid = rasterGrid({ e0: OFFSET.e + 205, n0: OFFSET.n + 205, e1: OFFSET.e + 215, n1: OFFSET.n + 215 }, 0.25)
    const cells = grid.width * grid.height
    const heights = new Float32Array(cells)
    const caster = makeCaster(scene)
    const back = rasterBand(
      scene,
      caster,
      frame,
      { ...grid, top: 300 },
      0,
      grid.height,
      heights,
      new Uint8Array(cells * 3),
    )
    expect(heights.filter((h) => h > GROUND + 2).length).toBe(256)
    expect(back).toBe(256 * share)

    // Straight down from 30 m: the plate is 27 m away, the ground 30 m.
    const photo = render(scene, camera(212, 212, GROUND + 30, 0, 0, 0), LENS, 1)
    const onPlate = photo.depth.filter((d) => d > 26 && d < 28).length
    expect(onPlate).toBeGreaterThan(1000)
    expect(photo.back).toBe(onPlate * share)
  })
})

describe('noise', () => {
  it.each(Object.values(SURVEYS))('of no photo of $name is a stretch of the noise of another', (spec) => {
    const seeds = planFlight(spec.name, spec.flight, 0).map(({ name }) => noiseSeed(spec.name, name))
    expect(seeds.length).toBe(76)
    // The first `step` numbers of each photo, and every `step`-th of its whole length: a
    // stretch shared by two photos at any shift has one of the first among the second.
    const values = spec.lens.width * spec.lens.height * 3,
      step = 6000
    const starts = new Map()
    seeds.forEach((seed, photo) => {
      for (let i = 0; i < step; i++) starts.set(pixelNormalAt(seed, i), photo)
    })
    const pairs = new Set()
    seeds.forEach((seed, photo) => {
      for (let i = 0; i < values; i += step) {
        const other = starts.get(pixelNormalAt(seed, i))
        if (other !== undefined && other !== photo) pairs.add(`${photo} ${other}`)
      }
    })
    expect([...pairs]).toEqual([])
  })
})

describe('sensor', () => {
  const width = 400,
    height = 300,
    signal = 0.2
  const noise = { shot: 2e-3, read: 0.01 }
  const colour = new Float32Array(width * height * 3).fill(signal)
  const file = (seed, rows) => {
    const out = new Uint8Array(width * height * 3)
    for (const [y0, y1] of rows) finishBand(colour, width, height, { sigma: 0.8, noise, seed }, y0, y1, out)
    return out
  }

  it('adds shot and read noise that depend on the seed and the pixel alone', () => {
    const whole = file(7, [[0, height]])
    let sum = 0,
      sum2 = 0
    for (const value of whole) {
      sum += toLinear[value]
      sum2 += toLinear[value] ** 2
    }
    const mean = sum / whole.length
    expect(mean).toBeCloseTo(signal, 3)
    const expected = Math.sqrt(noise.shot * signal + noise.read ** 2)
    expect(Math.sqrt(sum2 / whole.length - mean ** 2) / expected).toBeCloseTo(1, 1)
    // Even light is unchanged by the blur, so each value is the light plus its own number.
    const values = Array.from({ length: 300 }, (_, i) => toSrgb8(colour[i] + expected * pixelNormalAt(7, i)))
    expect(Array.from(whole.subarray(0, 300))).toEqual(values)
    const banded = file(7, [
      [128, height],
      [0, 128],
    ])
    expect(Buffer.from(banded).equals(Buffer.from(whole))).toBe(true)
    expect(Buffer.from(file(8, [[0, height]])).equals(Buffer.from(whole))).toBe(false)
  })

  it('spreads one lit pixel about its place with the width asked for', () => {
    const size = 21,
      sigma = 0.6,
      at = [12, 8]
    const light = new Float32Array(size * size * 3)
    light[(at[1] * size + at[0]) * 3 + 1] = 1
    const out = new Uint8Array(light.length)
    // The light crosses from one band to the next.
    for (const [y0, y1] of [
      [0, 9],
      [9, size],
    ])
      finishBand(light, size, size, { sigma, noise: null, seed: 0 }, y0, y1, out)
    const moments = [0, 0, 0, 0, 0]
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const [r, g, b] = out.subarray((y * size + x) * 3, (y * size + x) * 3 + 3)
        expect([r, b]).toEqual([0, 0])
        const [dx, dy] = [x - at[0], y - at[1]]
        ;[1, dx, dy, dx * dx, dy * dy].forEach((m, i) => (moments[i] += toLinear[g] * m))
      }
    const [sum, mx, my, vx, vy] = moments
    expect(sum).toBeCloseTo(1, 2)
    expect(Math.hypot(mx, my) / sum).toBeLessThan(0.01)
    for (const v of [vx, vy]) expect(Math.abs(Math.sqrt(v / sum) / sigma - 1)).toBeLessThan(0.03)
  })
})

const tools = (() => {
  try {
    execFileSync('python3', ['-I', '-c', 'from PIL import Image; from osgeo import gdal'], { stdio: 'ignore' })
    execFileSync('exiftool', ['-ver'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!tools)('a whole survey', () => {
  const lens = {
    width: 200,
    height: 150,
    fx: 150,
    fy: 150,
    cx: 97.1,
    cy: 76.3,
    k1: -0.1,
    k2: 0.05,
    k3: 0,
    p1: 0.001,
    p2: -0.001,
  }
  const spec = {
    name: 'box',
    crs: CRS,
    offset: OFFSET,
    lens,
    focalMm: 4,
    supersample: 3,
    sky: [150, 180, 215],
    blurSigma: 0.6,
    noise: { shot: 1e-4, read: 0.002 },
    jpegQuality: 95,
    gpsSigma: 1.5,
    rtkSigma: { h: 0.01, v: 0.02 },
    cell: 0.1,
    rasterMargin: 4,
    flight: {
      centre: { e: OFFSET.e + 212, n: OFFSET.n + 212 },
      lines: 2,
      perLine: 2,
      lineSpacing: 8,
      photoSpacing: 8,
      obliquesPerSide: 1,
      obliqueTilt: 30,
      agl: 20,
      jitter: { horizontal: 0.3, vertical: 0.2, tilt: 1, yaw: 1 },
    },
  }
  // The box turned by 10°, so that its edges cross the cells at every phase, and a white
  // plate on its top, off its centre.
  const turned = plan(BOX).map(([x, y]) => {
    const [dx, dy, s, c] = [x - 210, y - 212, Math.sin(Math.PI / 18), Math.cos(Math.PI / 18)]
    return [210.03 + c * dx - s * dy, 212.04 + s * dx + c * dy]
  })
  const PLATE = { x: 211.3, y: 211.1, z: TOP + 0.01, half: 0.5 }
  const { x, y, z, half } = PLATE
  const plate = { corners: flat(x - half, y - half, x + half, y + half, z), page: 2 }
  const model = () => boxModel(turned, [plate], [texture(8, () => [255, 255, 255])])
  let root, one, eight
  const read = (file) => readFileSync(join(root, '8', file))
  const manifest = (dir) => JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8'))

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'synth-survey-'))
    one = await renderSurvey(spec, model(), join(root, '1'), { workers: 1 })
    eight = await renderSurvey(spec, model(), join(root, '8'), { workers: 8 })
  }, 120_000)
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('writes the same bytes with 1 worker and with 8', () => {
    expect(Object.keys(manifest('8').files).length).toBeGreaterThan(4 * one.cameras.length)
    expect(manifest('8')).toEqual(manifest('1'))
    expect(eight.cameras.length).toBe(8)
  })

  it('writes EXIF from which the app resolves the focal and the position of cameras.json', async () => {
    const truth = JSON.parse(read('truth/cameras.json'))
    for (const [name, { C }] of Object.entries(truth.cameras)) {
      const tags = await exifr.parse(read(`photos/clean/${name}`), { xmp: true })
      const meta = normalizeExifMetadata(tags, { width: lens.width, height: lens.height })
      expect(meta.focalLength35).toBeNull()
      expect(resolveK(meta).fx).toBeCloseTo(lens.fx, 9)
      const pose = exifPoseFromMetadata(meta)
      expect(pose.rtkFix).toBe('fixed')
      const enu = frame.geodeticToEnu(pose.lat, pose.lon, pose.altitude)
      expect(Math.hypot(enu[0] - C[0], enu[1] - C[1], enu[2] - C[2])).toBeLessThan(1e-3)
    }
  })

  it.each([
    ['gps', 1.5, 1.5, null],
    ['rtk', 0.01, 0.02, 50],
  ])('gives the %s variant positions with the error of its receiver', async (variant, h, v, flag) => {
    const { cameras } = JSON.parse(read('truth/cameras.json'))
    const positions = manifest('8')[`${variant}Positions`]
    const across = [],
      up = []
    for (const [name, { C }] of Object.entries(cameras)) {
      const meta = normalizeExifMetadata(await exifr.parse(read(`photos/${variant}/${name}`), { xmp: true }))
      expect(meta.gpsRtkFlag).toBe(flag)
      const enu = frame.geodeticToEnu(meta.gpsLat, meta.gpsLon, meta.gpsAlt)
      const { lat, lon, altitude } = positions[name]
      const told = frame.geodeticToEnu(lat, lon, altitude)
      expect(Math.hypot(...enu.map((c, i) => c - told[i]))).toBeLessThan(1e-3)
      across.push(enu[0] - C[0], enu[1] - C[1])
      up.push(enu[2] - C[2])
    }
    for (const [errors, sigma] of [
      [across, h],
      [up, v],
    ]) {
      const rms = Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length)
      expect(rms / sigma).toBeGreaterThan(0.5)
      expect(rms / sigma).toBeLessThan(1.6)
    }
  })

  it.each(['gps', 'clean'])('writes %s photos with a known point at its projected pixel', (variant) => {
    const truth = JSON.parse(read('truth/cameras.json'))
    const name = 'syn_0001.jpg'
    const p = projectPoint(
      truth.cameras[name],
      truth.lens,
      frame.utmToEnu(OFFSET.e + PLATE.x, OFFSET.n + PLATE.y, PLATE.z),
    )
    const decode =
      'import sys; from PIL import Image; sys.stdout.buffer.write(Image.open(sys.argv[1]).convert("L").tobytes())'
    const grey = execFileSync('python3', ['-I', '-c', decode, join(root, '8/photos', variant, name)])
    expect(grey.length).toBe(lens.width * lens.height)
    // The plate is about 11 px wide, on the even colour of the box.
    const reach = 9
    const [u0, v0] = [Math.round(p.u), Math.round(p.v)]
    const box = grey[(v0 - reach) * lens.width + u0 - reach]
    let sum = 0,
      su = 0,
      sv = 0
    for (let v = v0 - reach; v <= v0 + reach; v++)
      for (let u = u0 - reach; u <= u0 + reach; u++) {
        const w = grey[v * lens.width + u] - box
        sum += w
        su += w * u
        sv += w * v
      }
    expect(sum).toBeGreaterThan(5000)
    expect(Math.hypot(su / sum - p.u, sv / sum - p.v)).toBeLessThan(0.1)
  })

  it.each([
    ['dsm.tif', 0, (height) => Math.abs(height - TOP) < 0.011],
    // Blue: the box has 40, the ground 90. The plate is inside the box.
    ['ortho.tif', 2, (blue) => blue < 65 || blue > 200],
  ])('writes %s with the four edges of the box where they are, within 0.1 cell', async (file, band, inside) => {
    const image = await (await fromFile(join(root, '8/truth', file))).getImage()
    const [west, north] = image.getOrigin()
    const [cell, down] = image.getResolution()
    const width = image.getWidth()
    expect(down).toBe(-cell)
    const { ProjectedCSTypeGeoKey, GTRasterTypeGeoKey } = image.getGeoKeys()
    // 1: the origin is the corner of a cell, not its centre.
    expect([ProjectedCSTypeGeoKey, GTRasterTypeGeoKey]).toEqual([32634, 1])
    const values = (await image.readRasters())[band]
    const isBox = (along, across, vertical) =>
      inside(vertical ? values[along * width + across] : values[across * width + along])

    turned.forEach((a, i) => {
      const b = turned[(i + 1) % 4]
      // In cells from the outer corner: `across` the edge, `along` it.
      const cells = ([x, y]) => [(OFFSET.e + x - west) / cell, (north - OFFSET.n - y) / cell]
      const [p, q] = [cells(a), cells(b)]
      const vertical = Math.abs(q[1] - p[1]) > Math.abs(q[0] - p[0])
      const [along, across] = vertical ? [1, 0] : [0, 1]
      const slope = (q[across] - p[across]) / (q[along] - p[along])
      const offsets = []
      for (let k = Math.ceil(Math.min(p[along], q[along])) + 12; k < Math.max(p[along], q[along]) - 12; k++) {
        const edge = p[across] + slope * (k + 0.5 - p[along])
        // The border between the two cells where the box begins or ends.
        const near = Math.round(edge)
        const step = [-2, -1, 0, 1, 2].filter((d) => isBox(k, near + d - 1, vertical) !== isBox(k, near + d, vertical))
        expect(step.length).toBe(1)
        offsets.push(near + step[0] - edge)
      }
      expect(offsets.length).toBeGreaterThan(30)
      expect(Math.abs(offsets.reduce((s, o) => s + o, 0) / offsets.length)).toBeLessThan(0.1)
    })
  })
})
