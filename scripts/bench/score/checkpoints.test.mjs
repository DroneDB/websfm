import { describe, expect, it } from 'vitest'
import { centreToMarkPx } from '../../../src/core/sfm/pixelConvention.js'
import { scoreCheckpoints } from './checkpoints.mjs'
import { photoPixel } from './lib/camera.mjs'
import { enuFrame } from './lib/frames.mjs'
import { mul3, nearestRotation, transpose3 } from './lib/geometry.mjs'
import { camerasFile } from './lib/inputs.mjs'

const origin = { lat: 55.26, lon: -1.88, h: 220 }
const enu = enuFrame(origin)
const lens = {
  width: 4000,
  height: 3000,
  fx: 2800,
  fy: 2800,
  cx: 1999.5,
  cy: 1499.5,
  k1: -0.12,
  k2: 0.05,
  k3: 0,
  p1: 0.001,
  p2: -0.001,
}
const lookDown = [
  [1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
]

// A flight 60 m up over 7 × 7 surveyed points 30 m apart, on ground with some relief.
const CAMERAS = Array.from({ length: 81 }, (_, i) => ({
  name: `p${i}.jpg`,
  C: [(i % 9) * 25 - 100, Math.floor(i / 9) * 25 - 100, 60],
}))
const POINTS = Array.from({ length: 49 }, (_, i) => {
  const e = (i % 7) * 30 - 90,
    n = Math.floor(i / 7) * 30 - 90
  return { label: `P${i}`, enu: [e, n, ((i * 5) % 11) - 5] }
})
const points = POINTS.map(({ label, enu: at }) => ({ label, ...enu.toGeodetic(at) }))
const truth = camerasFile({
  origin,
  lens,
  cameras: Object.fromEntries(CAMERAS.map((c) => [c.name, { R: lookDown, C: c.C }])),
})

// The marks of the true cameras: each point in every photo that shows it.
const MARKS = Object.fromEntries(
  POINTS.map(({ label, enu: at }) => [
    label,
    Object.fromEntries(
      [...truth.cameras].flatMap(([photo, camera]) => {
        const c = camera.R.map((r, i) => r[0] * at[0] + r[1] * at[1] + r[2] * at[2] + camera.t[i])
        const p = photoPixel(lens, c)
        const inside = p && p[0] > 100 && p[0] < lens.width - 100 && p[1] > 100 && p[1] < lens.height - 100
        return inside ? [[photo, p.map(centreToMarkPx)]] : []
      }),
    ),
  ]),
)

/**
 * The score of the true cameras, each moved to `move(centre)` and, on a model bent by
 * `slope(centre)` = [∂z/∂x, ∂z/∂y], tipped with the ground under it, against the true marks.
 */
function score({ move = (C) => C, slope = () => [0, 0], marks = MARKS } = {}) {
  const cameras = new Map(
    [...truth.cameras].map(([photo, camera]) => {
      const C = move(camera.C),
        [gx, gy] = slope(camera.C)
      const tip = nearestRotation([
        [1, 0, -gx],
        [0, 1, -gy],
        [gx, gy, 1],
      ])
      const R = mul3(camera.R, transpose3(tip))
      const t = R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]))
      return [photo, { ...camera, R, C, t }]
    }),
  )
  return scoreCheckpoints({ cameras, estimate: { toGeodetic: enu.toGeodetic }, points, marks })
}

const wrongMark = () => {
  const [photo, [x, y]] = Object.entries(MARKS.P24)[3]
  return { photo, marks: { ...MARKS, P24: { ...MARKS.P24, [photo]: [x + 12, y - 16] } } }
}

describe('surveyed checkpoints', () => {
  const edge = score().bend.edgeRadiusM
  const bendPerM2 = 0.1 / edge ** 2

  it.each([
    // [planted, how the cameras move, the reported figure, its value]
    ['nothing', {}, (s) => s.error.rmsH + s.error.rmsV, 0],
    ['a shift of 5 cm', { move: ([x, y, z]) => [x + 0.03, y - 0.04, z] }, (s) => s.error.rmsH, 0.05],
    ['a height of 3 cm', { move: ([x, y, z]) => [x, y, z + 0.03] }, (s) => s.error.meanHeight, 0.03],
    ['a scale of 0.1 %', { move: (C) => C.map((v) => v * 1.001) }, (s) => s.scalePct, 0.1],
    [
      'a bend of 10 cm',
      {
        move: ([x, y, z]) => [x, y, z + bendPerM2 * (x * x + y * y)],
        slope: ([x, y]) => [2 * bendPerM2 * x, 2 * bendPerM2 * y],
      },
      (s) => s.bend.atEdgeM,
      0.1,
    ],
  ])('reports %s within a tenth, with no alignment', (_, planted, figure, value) => {
    const out = score(planted)
    expect(out.points).toEqual({ of: 49, used: 49, skipped: [] })
    expect(Math.abs(figure(out) - value)).toBeLessThanOrEqual(Math.max(0.1 * value, 1e-4))
  })

  it('names a wrong mark and shows it at its full size', () => {
    const { photo, marks } = wrongMark()
    const out = score({ marks })
    expect([out.marks.worst.point, out.marks.worst.photo]).toEqual(['P24', photo])
    expect(out.marks.worst.leftOutPx).toBeGreaterThan(18)
    expect(out.marks.worst.leftOutPx).toBeLessThan(22)
  })

  it('leaves out and lists a point with too few marks in registered photos', () => {
    const marks = { ...MARKS, P0: {}, P1: Object.fromEntries(Object.entries(MARKS.P1).slice(0, 2)) }
    const out = score({ marks })
    expect(out.points.used).toBe(47)
    expect(out.points.skipped.map((s) => s.label)).toEqual(['P0', 'P1'])
  })

  it('refuses a run with no frame', () => {
    expect(() =>
      scoreCheckpoints({ cameras: truth.cameras, estimate: { reason: 'no georeference' }, points, marks: MARKS }),
    ).toThrow(/no georeference/)
  })
})
