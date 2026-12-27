import { describe, it, expect } from 'vitest'
import { warpLattice, windowCameraRows, orthoGpuWorkerBytes, orthoGpuWorkers } from './orthoWarp.js'
import { cellToSfm, winTiles } from './orthoWindow.js'
import { gridProjection } from './orthoColour.js'
import { makeSampleMap } from '../sfm/displayFrame.js'

describe('warpLattice', () => {
  // The lattice read bilinearly, as the GPU pass reads it.
  const read = ({ data, cols, step }, u, v) => {
    const gx = u / step + 1,
      gy = v / step + 1
    const ix = Math.floor(gx),
      iy = Math.floor(gy)
    const node = (i, j, k) => data[2 * ((iy + j) * cols + ix + i) + k]
    return [0, 1].map((k) => {
      const left = node(0, 0, k) + (node(0, 1, k) - node(0, 0, k)) * (gy - iy)
      const right = node(1, 0, k) + (node(1, 1, k) - node(1, 0, k)) * (gy - iy)
      return left + (right - left) * (gx - ix)
    })
  }

  it('follows a lens warp to a few hundredths of a photo pixel over the whole map', () => {
    const map = makeSampleMap({
      K: { fx: 2800, fy: 2800, cx: 2000, cy: 1500 },
      dist: { k1: -0.12, k2: 0.05, k3: 0, p1: 1e-3, p2: -5e-4 },
      outScale: 0.3,
    })
    const warp = warpLattice(map, 1200, 900)
    let worst = 0
    for (let v = -0.5; v < 900; v += 7.3)
      for (let u = -0.5; u < 1200; u += 9.1) {
        const want = map(u, v),
          got = read(warp, u, v)
        worst = Math.max(worst, Math.abs(got[0] - want.x), Math.abs(got[1] - want.y))
      }
    expect(worst).toBeLessThan(0.05)
  })

  it('is the identity without a warp, and nothing where the warp has no value', () => {
    expect(read(warpLattice(null, 64, 48), 33.5, 7)).toEqual([33.5, 7])
    expect(warpLattice((u) => ({ x: u > 30 ? NaN : u, y: 0 }), 64, 48)).toBeNull()
  })
})

describe('windowCameraRows', () => {
  const grid = { width: 200, height: 150, gsd: 0.1, originX: 500, originY: 900 }
  const m = {
    R: [
      [0.36, 0.48, -0.8],
      [-0.8, 0.6, 0],
      [0.48, 0.64, 0.6],
    ],
    t: [3, -2, 50],
  }
  const window_ = () => {
    const w = 150,
      h = 100,
      data = Float32Array.from({ length: w * h }, (_, i) => 20 + (i % 37) / 10)
    return { x0: 30, y0: 40, w, h, data, mask: new Uint8Array(w * h).fill(1) }
  }
  // Every cell of the window through the rows against the frame the CPU takes it through.
  const worstMiss = (toSfm) => {
    const win = window_()
    const gp = gridProjection(grid, toSfm, 20, 24, 22)
    winTiles(win, grid, gp)
    const rows = windowCameraRows(win, grid, gp, 20, m)
    const P = [0, 0, 0]
    let worst = 0
    for (let r = 0; r < win.h; r += 7)
      for (let c = 0; c < win.w; c += 7) {
        const z = win.data[r * win.w + c]
        cellToSfm(grid, gp.affine, toSfm, win.x0 + c, win.y0 + r, z, P)
        const tile = Math.floor(r / 64) * win.tiles.nx + Math.floor(c / 64)
        for (let i = 0; i < 3; i++) {
          const want = m.R[i][0] * P[0] + m.R[i][1] * P[1] + m.R[i][2] * P[2] + m.t[i]
          const k = 12 * tile + 4 * i
          const got = rows[k] * c + rows[k + 1] * r + rows[k + 2] * (z - 20) + rows[k + 3]
          worst = Math.max(worst, Math.abs(got - want))
        }
      }
    return worst
  }

  it('takes a window cell into the camera, in an affine frame and by tile in a curved one', () => {
    expect(worstMiss((p) => [p[0] - 505, p[1] - 890, p[2]])).toBeLessThan(1e-4)
    const curved = (p) => [p[0] - 505, p[1] - 890, p[2] - ((p[0] - 505) ** 2 + (p[1] - 890) ** 2) / 4e5]
    expect(worstMiss(curved)).toBeLessThan(1e-3)
  })

  it('says so where a tile takes the exact frame', () => {
    const win = window_()
    // bent too far for any tile's affine to stand for its cells
    const bent = (p) => [p[0], p[1], p[2] + Math.sin(p[0] * 2)]
    const gp = gridProjection(grid, bent, 20, 24, 22)
    winTiles(win, grid, gp)
    expect(windowCameraRows(win, grid, gp, 20, m)).toBeNull()
  })
})

describe('the GPU workers of a run', () => {
  it('are fewer for larger blocks, and at least one', () => {
    const at = (block) => orthoGpuWorkers(orthoGpuWorkerBytes(block, 200, 32))
    expect(at(1024)).toBeGreaterThan(at(2048))
    expect(at(1 << 15)).toBe(1)
  })
})
