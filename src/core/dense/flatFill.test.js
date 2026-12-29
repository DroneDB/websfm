import { describe, it, expect } from 'vitest'
import { findFlatFills, applyFlatFills } from './flatFill.js'
import { FILLED_COST } from './depthMapCodec.js'

const W = 80,
  H = 60
const K = { fx: 100, fy: 100, cx: 40, cy: 30 }
// The plane z = 10 / (1 + 0.1·x): tilted about the camera's y axis, x = (u − cx) / fx.
const planeDepth = (u) => 10 / (1 + (0.1 * (u - K.cx)) / K.fx)
const inSquare = (u, v) => u >= 25 && u < 55 && v >= 15 && v < 45

// A map of the plane with textured colours, its `square` clipped white and without depth.
// `depthOf(u, v)` replaces the depths around the square.
function flatRoof({ square = inSquare, depthOf = planeDepth, white = 255 } = {}) {
  const depth = new Float32Array(W * H),
    rgb = new Uint8Array(3 * W * H)
  for (let v = 0; v < H; v++)
    for (let u = 0; u < W; u++) {
      const i = v * W + u
      if (square(u, v)) rgb.fill(white, 3 * i, 3 * i + 3)
      else {
        depth[i] = depthOf(u, v)
        rgb.fill((u * 37 + v * 91) % 200, 3 * i, 3 * i + 3)
      }
    }
  return { width: W, height: H, K, depth, rgb }
}
const filledPixels = ({ fills }) => fills.flatMap((f) => [...f.pixels])

describe('flat regions without depth', () => {
  it('gives a region inside one plane that plane, facing the camera', () => {
    const map = flatRoof()
    const found = findFlatFills(map)
    expect(found.refused).toBe(0)
    expect(found.fills).toHaveLength(1)
    const { pixels, depths, normal } = found.fills[0]
    // The window's pixels at the square's edge see texture: all the rest is filled.
    expect(pixels.length).toBeGreaterThanOrEqual(24 * 24)
    pixels.forEach((i, k) => expect(depths[k]).toBeCloseTo(planeDepth(i % W), 3))
    // The plane 0.1·X + Z = 10, its normal towards the camera.
    const n = Math.hypot(0.1, 1)
    expect(normal[0]).toBeCloseTo(-0.1 / n, 4)
    expect(normal[1]).toBeCloseTo(0, 4)
    expect(normal[2]).toBeCloseTo(-1 / n, 4)
    const cost = new Float32Array(W * H).fill(0.2)
    const normals = new Float32Array(3 * W * H)
    applyFlatFills({ depth: map.depth, cost, normals }, found.fills)
    expect(map.depth[30 * W + 40]).toBeCloseTo(planeDepth(40), 3)
    expect(cost[30 * W + 40]).toBe(FILLED_COST)
    expect(cost[0]).toBeCloseTo(0.2)
    expect(normals[3 * (30 * W + 40) + 2]).toBeCloseTo(-1 / n, 4)
  })

  it.each([
    // Two roof slopes: the depths around lie on no one plane.
    ['whose edge lies on no one plane', { depthOf: (u) => 10 + 0.15 * Math.abs(u - 40) }],
    // Depth on one side alone.
    ['with too little of its edge measured', { depthOf: (u) => (u >= 55 ? planeDepth(u) : 0) }],
    // Its far side is off the picture, as the unused corner of an undistorted photo is.
    ['that reaches the border of the map', { square: (u, v) => u < 40 && v >= 15 && v < 45 }],
  ])('leaves a region %s empty', (_, roof) => {
    const found = findFlatFills(flatRoof(roof))
    expect(found.fills).toEqual([])
    expect(found.refused).toBe(1)
  })

  it('takes only flat pixels: a textured region without depth stays', () => {
    const map = flatRoof({ square: () => false })
    for (let v = 15; v < 45; v++) for (let u = 25; u < 55; u++) map.depth[v * W + u] = 0
    expect(findFlatFills(map)).toEqual({ fills: [], refused: 0 })
  })

  it('never fills a masked pixel', () => {
    const excluded = new Uint8Array(W * H)
    for (let v = 15; v < 45; v++) for (let u = 25; u < 30; u++) excluded[v * W + u] = 1
    const filled = filledPixels(findFlatFills(flatRoof(), excluded))
    expect(filled.some((i) => excluded[i])).toBe(false)
  })
})
