import { describe, it, expect } from 'vitest'
import { flightArea, suggestsArea, SUGGEST_AREA_RATIO } from './flightArea.js'
import { normalizeRegion, regionContains } from './region.js'

// A grid of nadir cameras 10 above level ground over 0…40 × 0…20 (1000 × 800 px at
// focal 1000: a photo sees 8 across its shorter side each way of 4), and sparse ground
// points on a unit grid from -reach to 40 + reach and 20 + reach, each seen by the
// camera nearest to it.
function flight(reach, { up = [0, 0, 1], turn = (p) => p } = {}) {
  const cameras = new Map()
  const centres = []
  for (let x = 0; x <= 40; x += 10)
    for (let y = 0; y <= 20; y += 10) {
      const C = turn([x, y, 10])
      const R = [turn([1, 0, 0]), turn([0, -1, 0]), turn([0, 0, -1])]
      const t = R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]))
      cameras.set(`c${centres.length}`, { R, t, K: { fx: 1000, fy: 1000, cx: 499.5, cy: 399.5 } })
      centres.push([x, y])
    }
  const pos = [],
    vcam = [],
    vstart = [0]
  for (let x = -reach; x <= 40 + reach; x += 0.5)
    for (let y = -reach; y <= 20 + reach; y += 0.5) {
      pos.push(...turn([x, y, 0]))
      let best = 0
      centres.forEach(([cx, cy], i) => {
        if (Math.hypot(cx - x, cy - y) < Math.hypot(centres[best][0] - x, centres[best][1] - y)) best = i
      })
      vcam.push(best)
      vstart.push(vcam.length)
    }
  const points = {
    length: pos.length / 3,
    pos: Float64Array.from(pos),
    vstart: Uint32Array.from(vstart),
    vcam: Uint32Array.from(vcam),
    viewUuids: [...cameras.keys()],
  }
  return { cameras, points, up }
}

describe('the area of a flight', () => {
  it('is the outline of the camera positions widened by half a photo on the ground', () => {
    const area = flightArea(flight(4))
    const r = normalizeRegion({ polygon: area.polygon })
    const inside = (x, y) => regionContains(r, x, y, 0)
    // Half a photo: about 4 (distance ≈ 10.3 × 399.5 / 1000).
    expect([inside(-3.5, 10), inside(43.5, 10), inside(20, 23.5)]).toEqual([true, true, true])
    expect([inside(-5.5, 10), inside(20, 25.5), inside(44, 24)]).toEqual([false, false, false])
    expect(area.seenRatio).toBeLessThan(1.2)
  })

  it('offers itself when the photos see much more ground than that and aim into it', () => {
    const area = flightArea(flight(25))
    expect(area.seenRatio).toBeGreaterThan(SUGGEST_AREA_RATIO)
    expect(suggestsArea(area)).toBe(true)
    expect(suggestsArea(flightArea(flight(4)))).toBe(false)
  })

  // Every camera turned to the side: what the photos aim at lies 17 ahead at 60 degrees, past
  // the outline, and 6 ahead at 30, where the outline cuts away a part of it, however much
  // more ground they see.
  it.each([
    [60, 0, 0.5],
    [30, 0.5, 0.9],
  ])('does not offer an outline that the photos aim past, turned %d degrees', (degrees, least, most) => {
    const f = flight(25)
    const a = (degrees * Math.PI) / 180
    for (const cam of f.cameras.values()) {
      const C = [0, 1, 2].map((k) => -(cam.R[0][k] * cam.t[0] + cam.R[1][k] * cam.t[1] + cam.R[2][k] * cam.t[2]))
      cam.R = [
        [1, 0, 0],
        [0, -Math.cos(a), Math.sin(a)],
        [0, -Math.sin(a), -Math.cos(a)],
      ]
      cam.t = cam.R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]))
    }
    const area = flightArea(f)
    expect(area.seenRatio).toBeGreaterThan(SUGGEST_AREA_RATIO)
    expect(area.aimed).toBeGreaterThanOrEqual(least)
    expect(area.aimed).toBeLessThan(most)
    expect(suggestsArea(area)).toBe(false)
  })

  it('needs no georeference: any up will do', () => {
    const turn = ([x, y, z]) => [x, z, -y]
    const area = flightArea(flight(4, { turn, up: turn([0, 0, 1]) }))
    const r = normalizeRegion({ polygon: area.polygon })
    expect(regionContains(r, ...turn([20, 10, 0]))).toBe(true)
    expect(regionContains(r, ...turn([-6, 10, 0]))).toBe(false)
  })

  it('has no area without two posed photos or without points', () => {
    const f = flight(4)
    expect(flightArea({ ...f, cameras: new Map([[...f.cameras][0]]) })).toBeNull()
    expect(flightArea({ ...f, up: null })).toBeNull()
    expect(flightArea({ ...f, points: { ...f.points, length: 0 } })).toBeNull()
  })
})
