import { describe, it, expect } from 'vitest'
import { closeSeamSlits } from './meshSeams.js'

// A flat sheet of 60 × 40 cells of one leaf, cut into two tiles at x = 20, with cells left out.
const WIDTH = 60,
  HEIGHT = 40
const grid = { origin: [0, 0, 0], leaf: 1 }
const plan = {
  axes: [0, 1],
  tiles: [
    { core: { a0: -Infinity, a1: 20, b0: -Infinity, b1: Infinity } },
    { core: { a0: 20, a1: Infinity, b0: -Infinity, b1: Infinity } },
  ],
}

function sheet(holes) {
  const pos = new Float32Array(3 * (WIDTH + 1) * (HEIGHT + 1))
  const at = (x, y) => y * (WIDTH + 1) + x
  for (let y = 0; y <= HEIGHT; y++)
    for (let x = 0; x <= WIDTH; x++) pos.set([x, y, 0.1 * Math.sin(x + y)], 3 * at(x, y))
  const idx = []
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      if (holes.some(([x0, y0, w, h]) => x >= x0 && x < x0 + w && y >= y0 && y < y0 + h)) continue
      idx.push(at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y), at(x + 1, y + 1), at(x, y + 1))
    }
  return { pos, idx: Uint32Array.from(idx) }
}

// The boundary edges of a mesh, and whether any edge is run twice the same way.
function edges(idx) {
  const seen = new Set()
  let twice = false
  for (let t = 0; t < idx.length; t += 3)
    for (let e = 0; e < 3; e++) {
      const k = `${idx[t + e]},${idx[t + ((e + 1) % 3)]}`
      twice ||= seen.has(k)
      seen.add(k)
    }
  const boundary = [...seen].filter((k) => !seen.has(k.split(',').reverse().join(',')))
  return { boundary: boundary.length, twice }
}

const RIM = 2 * (WIDTH + HEIGHT)

// The upper strip of this plan is cut at x = 40, the lower one at x = 20.
const strips = {
  axes: [0, 1],
  tiles: [
    [-Infinity, 20, -Infinity, 20],
    [20, Infinity, -Infinity, 20],
    [-Infinity, 40, 20, Infinity],
    [40, Infinity, 20, Infinity],
  ].map(([a0, a1, b0, b1]) => ({ core: { a0, a1, b0, b1 } })),
}

describe('closeSeamSlits', () => {
  // Two tiles that both kept a triangle on one side of an edge: here on a rim of the opening.
  it('gives no edge a third triangle', () => {
    const { pos, idx } = sheet([[19, 5, 2, 1]])
    const at = (x, y) => y * (WIDTH + 1) + x
    // A second triangle below the opening, running its rim the same way, to a raised corner.
    const raised = pos.length / 3
    const doubledIdx = Uint32Array.from([...idx, at(19, 5), at(20, 5), raised])
    const out = closeSeamSlits(Float32Array.from([...pos, 19.5, 4.5, 1]), doubledIdx, plan, grid)
    const uses = new Map()
    for (let t = 0; t < out.idx.length; t += 3)
      for (let e = 0; e < 3; e++) {
        const [a, b] = [out.idx[t + e], out.idx[t + ((e + 1) % 3)]]
        const k = `${Math.min(a, b)},${Math.max(a, b)}`
        uses.set(k, (uses.get(k) ?? 0) + 1)
      }
    expect(Math.max(...uses.values())).toBe(2)
  })

  // In each, two openings of which one is a seam's.
  it.each([
    [
      'at the seams of the strip an opening lies in, not where another strip is cut',
      [
        [39, 30, 2, 1],
        [19, 30, 2, 1],
      ],
      {},
    ],
    [
      'with hole filling off only a slit, not a hole the trim left across a seam',
      [
        [19, 5, 2, 1],
        [17, 10, 6, 6],
      ],
      { fillHoles: false },
    ],
  ])('closes %s', (_name, holes, options) => {
    const { pos, idx } = sheet(holes)
    expect(closeSeamSlits(pos, idx, strips, grid, options)).toMatchObject({ closed: 1, left: 0 })
  })

  it.each([
    ['closes a small opening beside a seam', [[19, 5, 2, 1]], 1, RIM],
    [
      'closes two that touch at a corner, each on its own',
      [
        [19, 5, 1, 1],
        [20, 6, 1, 1],
      ],
      2,
      RIM,
    ],
    ['leaves a hole wider than a slit', [[11, 10, 18, 18]], 0, RIM + 72],
    ['leaves a small opening away from the seam', [[45, 5, 2, 1]], 0, RIM + 6],
  ])('%s', (_name, holes, closed, boundary) => {
    const { pos, idx } = sheet(holes)
    const out = closeSeamSlits(pos, idx, plan, grid)
    expect(out).toMatchObject({ closed, left: 0 })
    expect(out.idx.subarray(0, idx.length)).toEqual(idx)
    expect(edges(out.idx)).toEqual({ boundary, twice: false })
    // Every triangle still faces up.
    for (let t = 0; t < out.idx.length; t += 3) {
      const [a, b, c] = [3 * out.idx[t], 3 * out.idx[t + 1], 3 * out.idx[t + 2]]
      const up = (pos[b] - pos[a]) * (pos[c + 1] - pos[a + 1]) - (pos[b + 1] - pos[a + 1]) * (pos[c] - pos[a])
      expect(up).toBeGreaterThanOrEqual(0)
    }
  })
})
