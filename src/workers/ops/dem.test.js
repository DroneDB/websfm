import { describe, it, expect, vi } from 'vitest'
import { fromArrayBuffer } from 'geotiff'
import { makeDemOps } from './dem.js'
import { demBlockBytes, demAreaBytes, rasterizeDem } from '../../core/products/dem.js'
import { sharedArray, isSharedArray } from '../../core/bigArray.js'

// The preview is a canvas encode (OffscreenCanvas), which Node lacks.
vi.mock('../rasterPreview.js', () => ({ rasterToPng: async () => new Blob(['png']) }))

vi.mock('../../core/products/dem.js', async (original) => {
  const dem = await original()
  return { ...dem, rasterizeDem: vi.fn(dem.rasterizeDem) }
})

// Call the ops as compute.worker.js does: it reads `{ result }` from every op's answer.
function workerOps() {
  const ops = makeDemOps()
  return Object.fromEntries(
    Object.entries(ops).map(([name, op]) => [
      name,
      async (...args) => {
        const answer = await op(...args)
        expect(answer, `${name} must answer { result }`).toHaveProperty('result')
        return answer.result
      },
    ]),
  )
}

// A DEM past one plane (more than 4,096 cells a side), so it is built in blocks of 2,048:
// rolling terrain over a long strip, at a chosen cell size.
const n = 60_000
function terrain() {
  let seed = 11
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0
    return seed / 4294967296
  }
  const pos = new Float64Array(3 * n)
  for (let i = 0; i < n; i++) {
    const x = random() * 100,
      y = random() * 6
    pos[3 * i] = x
    pos[3 * i + 1] = y
    pos[3 * i + 2] = 20 + 3 * Math.sin(x / 7) + Math.cos(y) + 0.1 * random()
  }
  return pos
}
const frame = { origin: [0, 0, 0], east: [1, 0, 0], north: [0, 1, 0], up: [0, 0, 1], crs: 'local', unit: 'model' }
const input = (pos, settings) => ({
  points: { pos, count: n },
  cameras: [],
  frame,
  settings: {
    gsd: 0.02,
    extent: 'all',
    aggregate: 'median',
    fillArea: 'off',
    fillRadius: 2,
    memBudgetBytes: 2 ** 31,
    ...settings,
  },
})
const emit = () => {}

describe('a DEM in blocks on several workers', () => {
  it('gives the record and the GeoTIFF one worker gives', async () => {
    const ops = workerOps()
    const one = await ops.generateDem([input(terrain(), { demShares: 1 })], { emit })
    expect(one.split).toBeUndefined()
    expect(one.fullWidth).toBeGreaterThan(4096)
    const tiff = await fromArrayBuffer(await one.cog.arrayBuffer())
    for (let i = 0, levels = await tiff.getImageCount(); i < levels; i++)
      expect(await (await tiff.getImage(i)).getFileDirectory().loadValue('Predictor')).toBe(3)

    // Split: the points in shared memory, the blocks built elsewhere and added back in
    // another order than they were made.
    const pos = sharedArray(Float64Array, 3 * n, { minBytes: 0 })
    expect(isSharedArray(pos)).toBe(true)
    pos.set(terrain())
    const logs = []
    const first = await ops.generateDem([input(pos, { demShares: 2 })], {
      emit: (ev, a) => ev === 'log' && logs.push(a[0]),
    })
    expect(first.split).toMatchObject({ nBlocks: 3, workers: 2 })
    expect(logs).toContain('DEM: 3 blocks of 2048² on 2 workers')
    const { plan, geom, opts, nBlocks } = first.split
    const next = new Int32Array(new SharedArrayBuffer(4))
    const blocks = []
    const took = []
    for (let w = 0; w < 2; w++) {
      const res = await ops.demBlocks([pos, plan, geom, opts, next], {
        emit: (ev, args) => ev === 'block' && blocks.push(args[0]),
      })
      took.push(res.blocks)
    }
    expect(took).toEqual([nBlocks, 0]) // the first took every block before the second asked
    for (const b of blocks.reverse()) await ops.demCogAdd([b])
    const split = await ops.demFinish([], { emit })

    for (const k of ['width', 'height', 'gsd', 'fullWidth', 'fullHeight', 'fullGsd', 'count', 'filled', 'zMin', 'zMax'])
      expect(split[k], k).toBe(one[k])
    expect(split.data).toEqual(one.data)
    expect(split.mask).toEqual(one.mask)
    expect(split.support).toEqual(one.support)
    expect(new Uint8Array(await split.cog.arrayBuffer())).toEqual(new Uint8Array(await one.cog.arrayBuffer()))
  }, 90_000) // ~14 s alone; past 30 s beside the full suite on every core

  it('stays on one worker when its points are not in shared memory', async () => {
    const ops = workerOps()
    const res = await ops.generateDem([input(terrain(), { demShares: 4 })], { emit })
    expect(res.split).toBeUndefined()
    expect(res.cog).toBeInstanceOf(Blob)
  })

  it('takes no more workers than the memory budget holds', async () => {
    const ops = workerOps()
    const pos = sharedArray(Float64Array, 3 * n, { minBytes: 0 })
    pos.set(terrain())
    // Room beside the points for one window's working memory only.
    const res = await ops.generateDem([input(pos, { demShares: 4, memBudgetBytes: 3 * n * 8 + 160 * 2 ** 20 })], {
      emit,
    })
    expect(res.split).toBeUndefined()
    expect(res.cog).toBeInstanceOf(Blob)
  })
})

describe('a small raised patch with the ground seen under it', () => {
  // Flat ground, four points a cell, and over two cells of two as many again high up:
  // several returns of a crown tip in a scanner's cloud, a clump of wrong matches in one
  // made from photos.
  const patched = (length) => {
    const xyz = []
    for (let x = 0; x < length; x++)
      for (let y = 0; y < 12; y++)
        for (const [dx, dy] of [
          [0.25, 0.25],
          [0.75, 0.25],
          [0.25, 0.75],
          [0.75, 0.75],
        ]) {
          xyz.push(x + dx, y + dy, 0)
          if ((x === 100 || x === 101) && (y === 4 || y === 5)) xyz.push(x + dx, y + dy, 30)
        }
    const pos = sharedArray(Float64Array, xyz.length, { minBytes: 0 })
    pos.set(xyz)
    return pos
  }

  // One piece, then past one plane: blocks on this worker, and on two.
  it.each([
    ['in one piece', 200, 1],
    ['in blocks', 4200, 1],
    ['in blocks on two workers', 4200, 2],
  ])('stays in an imported cloud and goes from our own, %s', async (_, length, demShares) => {
    const pos = patched(length)
    const heights = []
    for (const imported of [true, false]) {
      const ops = workerOps()
      const settings = { gsd: 1, aggregate: 'surface', demShares }
      const request = { ...input(pos, settings), points: { pos, count: pos.length / 3 }, imported }
      let res = await ops.generateDem([request], { emit })
      if (res.split) {
        const { plan, geom, opts } = res.split
        const next = new Int32Array(new SharedArrayBuffer(4))
        const blocks = []
        await ops.demBlocks([pos, plan, geom, opts, next], { emit: (ev, a) => ev === 'block' && blocks.push(a[0]) })
        for (const b of blocks) await ops.demCogAdd([b])
        res = await ops.demFinish([], { emit })
      }
      const col = Math.floor((100.5 - res.originX) / res.gsd),
        row = Math.floor((res.originY - 4.5) / res.gsd)
      heights.push(res.data[row * res.width + col])
    }
    expect(heights).toEqual([30, 0])
  })
})

describe('a DSM over its surveyed area', () => {
  // The terrain with a hole in it, under nadir cameras.
  const holed = () => {
    const pos = terrain()
    for (let i = 0; i < n; i++)
      if (pos[3 * i] > 45 && pos[3 * i] < 55 && pos[3 * i + 1] > 1 && pos[3 * i + 1] < 5) pos[3 * i] -= 30
    return pos
  }
  const R = [
    [1, 0, 0],
    [0, -1, 0],
    [0, 0, -1],
  ]
  const K = { fx: 500, fy: 500, cx: 500, cy: 400 }
  const cameras = Array.from({ length: 11 }, (_, i) => {
    const C = [10 * i, 3, 100]
    return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K }
  })
  const run = async (settings, more = {}, said = []) => {
    const res = await workerOps().generateDem(
      [{ ...input(holed(), { fillArea: 'on', aggregate: 'surface', ...settings }), cameras, ...more }],
      {
        emit: (ev, [a, level]) => {
          if (ev === 'notice' || ev === 'reserve') said.push({ ev, ...a })
          if (ev === 'log') said.push({ ev, text: a, level })
        },
      },
    )
    const col = Math.floor((50 - res.originX) / res.gsd),
      row = Math.floor((res.originY - 3) / res.gsd)
    const i = row * res.width + col
    return { res, z: res.data[i], support: res.support?.[i] }
  }

  it('fills the gap the photos see, in one piece and in blocks, and marks it filled', async () => {
    for (const gsd of [0.5, 0.02]) {
      const { res, z, support } = await run({ gsd })
      expect(res.areaFilled, `gsd ${gsd}`).toBeGreaterThan(0)
      expect([Number.isFinite(z), support], `gsd ${gsd}`).toEqual([true, 0])
    }
  }, 120_000)

  it('keeps every gap where gaps are to be kept', async () => {
    const { res, z } = await run({ gsd: 0.5, fillMethod: 'none' })
    expect([res.areaFilled ?? 0, res.holesFilled ?? 0, Number.isNaN(z)]).toEqual([0, 0, true])
  })

  // A budget a byte short of what the run reserves with its fill: the fill nobody asked
  // for gives way, with its notice, and the surface stays.
  it.each([
    ['the surveyed area', {}],
    ['the enclosed gaps of an imported cloud', { imported: true }],
  ])(
    'drops the fill of %s where it does not fit, and says so',
    async (_, more) => {
      // In blocks for the area, whose survey alone would hide a small grid's plan.
      const settings = { gsd: more.imported ? 0.1 : 0.02, demShares: 1 }
      const said = []
      const full = await run(settings, more, said)
      expect(Number.isFinite(full.z)).toBe(true)
      const reserved = said.find((s) => s.ev === 'reserve').bytes
      const short = []
      const less = await run({ ...settings, memBudgetBytes: reserved - 1 }, more, short)
      expect(short.filter((s) => s.ev === 'notice').map((s) => s.change.key)).toEqual(['memory.change.demArea'])
      expect([Number.isNaN(less.z), less.res.count]).toEqual([true, full.res.count])
    },
    120_000,
  )

  it('is the same bits on two workers and at the tightest budget that holds its fill', async () => {
    const said = []
    const one = (await run({ gsd: 0.02, demShares: 1 }, {}, said)).res
    // Beside the blocks, the plan holds the whole plane and the fill of the cells no point
    // fell in, over four in five here.
    const unfilled = []
    await run({ gsd: 0.02, demShares: 1, fillArea: 'off' }, {}, unfilled)
    const cells = one.fullWidth * one.fullHeight
    const planned = [said, unfilled].map((list) => list.find((s) => s.ev === 'reserve').bytes)
    expect(planned[0] - planned[1]).toBeGreaterThan(demAreaBytes(cells, 0.8 * cells))
    const tight = (await run({ gsd: 0.02, demShares: 1, memBudgetBytes: said.find((s) => s.ev === 'reserve').bytes }))
      .res
    const ops = workerOps()
    const pos = sharedArray(Float64Array, 3 * n, { minBytes: 0 })
    pos.set(holed())
    const settings = { gsd: 0.02, fillArea: 'on', aggregate: 'surface', demShares: 2 }
    const first = await ops.generateDem([{ ...input(pos, settings), cameras }], { emit })
    const { plan, geom, opts, nBlocks, workers } = first.split
    expect(workers).toBe(2)
    const next = new Int32Array(new SharedArrayBuffer(4))
    const blocks = []
    await ops.demBlocks([pos, plan, geom, opts, next], { emit: (ev, args) => ev === 'block' && blocks.push(args[0]) })
    expect(blocks).toHaveLength(nBlocks)
    for (const b of blocks.reverse()) await ops.demCogAdd([b])
    const split = await ops.demFinish([], { emit })
    for (const other of [tight, split]) {
      expect([other.areaFilled, other.count, other.filled]).toEqual([one.areaFilled, one.count, one.filled])
      expect(other.support).toEqual(one.support)
      expect(new Uint8Array(await other.cog.arrayBuffer())).toEqual(new Uint8Array(await one.cog.arrayBuffer()))
    }
  }, 180_000)

  // The strip with a few points far off both ends, too few to be of its dense core: the
  // surveyed area reaches them, and its box is twice the core's.
  const spread = () => {
    const pos = new Float64Array(3 * (n + 40))
    pos.set(holed())
    for (let k = 0; k < 40; k++) pos.set([k % 2 ? 145 : -45, (k % 20) / 4, 20], 3 * (n + k))
    return pos
  }

  it("plans the grid again on the dense core's box where the area's fill does not fit", async () => {
    const said = []
    // Room for the survey and for the core's grid, not for the area's and its fill.
    const res = await workerOps().generateDem(
      [
        {
          points: { pos: spread(), count: n + 40 },
          cameras,
          frame,
          settings: { gsd: 0.025, extent: 'core', fillArea: 'on', aggregate: 'surface', memBudgetBytes: 160 * 2 ** 20 },
        },
      ],
      { emit: (ev, [a]) => ev === 'notice' && said.push(a.change.key) },
    )
    expect(said).toContain('memory.change.demArea')
    expect((res.fullWidth ?? res.width) * (res.fullGsd ?? res.gsd)).toBeLessThan(120)
  })

  it('says how many points a grid over the area leaves out', async () => {
    const pos = new Float64Array(3 * (n + 10_000))
    pos.set(holed())
    // A sparse line of points far past what any photo sees.
    for (let k = 0; k < 10_000; k++) pos.set([600 + (k % 100) * 4, 300 + Math.floor(k / 100) * 4, 20], 3 * (n + k))
    const said = []
    await workerOps().generateDem(
      [
        {
          points: { pos, count: n + 10_000 },
          cameras,
          frame,
          settings: { gsd: 0.5, extent: 'core', fillArea: 'on', aggregate: 'surface', memBudgetBytes: 2 ** 31 },
        },
      ],
      { emit: (ev, args) => ev === 'log' && said.push(args) },
    )
    const left = said.filter(([text]) => text.includes('10,000 of 70,000 points'))
    expect(left.map(([, level]) => level)).toEqual(['warn'])
  })

  it('keeps every photo for the frame and only the enabled ones for the area', async () => {
    // Narrower photos, the eastern half of them tilted a little and disabled: the frame's
    // up is that of all of them, and nothing sees the eastern gap.
    const tilt = 0.05
    const narrow = cameras.map(({ t: _t, ...c }, i) => {
      const C = [10 * i, 3, 100]
      const Rx =
        i > 5
          ? [
              [1, 0, 0],
              [0, -Math.cos(tilt), Math.sin(tilt)],
              [0, -Math.sin(tilt), -Math.cos(tilt)],
            ]
          : R
      return {
        ...c,
        uuid: `n${i}`,
        R: Rx,
        t: Rx.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])),
        K: { fx: 2000, fy: 2000, cx: 500, cy: 400 },
      }
    })
    const pos = () => {
      const p = terrain()
      for (let i = 0; i < n; i++)
        if (p[3 * i] > 85 && p[3 * i] < 92 && p[3 * i + 1] > 1 && p[3 * i + 1] < 5) p[3 * i] -= 40
      return p
    }
    const dem = (list) =>
      workerOps().generateDem(
        [
          {
            points: { pos: pos(), count: n },
            cameras: list,
            frame: { kind: 'local' },
            settings: { gsd: 0.5, extent: 'core', fillArea: 'on', aggregate: 'surface', memBudgetBytes: 2 ** 31 },
          },
        ],
        { emit },
      )
    const all = await dem(narrow)
    const half = await dem(narrow.map((c, i) => ({ ...c, surveys: i <= 5 })))
    expect(half.frame).toEqual(all.frame)
    expect(half.areaFilled).toBeLessThan(all.areaFilled)
  })

  it('says that every photo is disabled, not that none looks down', async () => {
    const said = []
    await run({ gsd: 0.5 }, { cameras: cameras.map((c) => ({ ...c, surveys: false })) }, said)
    expect(said.filter((s) => s.ev === 'log' && s.text.includes('disabled'))).toHaveLength(1)
  })

  it('still fills the enclosed gaps where the survey does not fit, and says which it dropped', async () => {
    const said = []
    const { res, z } = await run({ gsd: 0.5, memBudgetBytes: 3 * n * 8 + 60 * 2 ** 20 }, {}, said)
    expect(said.filter((s) => s.ev === 'notice').map((s) => s.change.key)).toEqual(['memory.change.demSurvey'])
    expect([res.areaFilled ?? 0, Number.isFinite(z)]).toEqual([0, true])
  })

  it('takes the median and fills no area for an object capture left at Auto', async () => {
    const { res, z } = await run({ gsd: 0.5, aggregate: 'auto', fillArea: 'auto', sceneType: 'object' })
    expect([res.aggregate, res.areaFilled ?? 0, res.holesFilled ?? 0, Number.isNaN(z)]).toEqual(['median', 0, 0, true])
  })

  it('fills only the enclosed gaps of an imported cloud, which no photo surveys', async () => {
    const { res, z } = await run({ gsd: 0.5 }, { imported: true })
    expect([res.areaFilled ?? 0, Number.isFinite(z)]).toEqual([0, true])
    expect(res.holesFilled).toBeGreaterThan(0)
  })

  it('leaves a grid of one class as its points give it', async () => {
    const { res, z } = await run({ gsd: 0.5, points: 'ground' })
    expect([res.areaFilled ?? 0, Number.isNaN(z)]).toEqual([0, true])
  })
})

describe('the memory plan of a DEM', () => {
  // The points (24 B each), and beside them the grid's planes: 101 × 7 cells of 24 B.
  const points = 3 * n * 8
  const run = async (settings) => {
    const said = []
    rasterizeDem.mockClear()
    const emit = (ev, [a]) =>
      (ev === 'notice' || ev === 'reserve') && said.push({ ev, ...a, gridded: rasterizeDem.mock.calls.length > 0 })
    const res = await workerOps().generateDem([input(terrain(), settings)], { emit })
    return { res, said }
  }

  it('says before it grids that the median gives way to the mean, and what it reserves', async () => {
    // Room for the grid's planes, not for the median's figure per point.
    const { said } = await run({ gsd: 1, memBudgetBytes: points + 40_000 })
    expect(said).toMatchObject([
      { ev: 'notice', step: 'dem', change: { key: 'memory.change.demMean' }, gridded: false },
      { ev: 'reserve', step: 'dem', gridded: false },
    ])
    expect(said[1].bytes).toBeGreaterThan(points)
    expect(said[1].bytes).toBeLessThanOrEqual(points + 40_000)
  })

  it('counts the block lists of a grid in blocks, gives way to the mean, and refuses past them', async () => {
    const oneBlock = demBlockBytes({ blockSize: 2048, halo: 2, aggregate: 'mean' })
    const least = points + n * 8 + oneBlock
    const mean = await run({ demShares: 1, memBudgetBytes: least + 500_000 })
    expect(mean.said).toMatchObject([
      { ev: 'notice', change: { key: 'memory.change.demMean' } },
      { ev: 'reserve', step: 'dem' },
    ])
    expect(mean.said[1].bytes).toBeGreaterThanOrEqual(least)
    expect(mean.res.fullWidth).toBeGreaterThan(4096)
    await expect(run({ demShares: 1, memBudgetBytes: least - 1 })).rejects.toThrow(/DEM did not start/)
  }, 60_000)
})

describe('a DEM in a local frame of an oblique capture', () => {
  // One flight line looking 60° off nadir: the cameras' look says nothing about the
  // vertical, and the frame takes it from the ground plane of the cloud.
  const tilt = (60 * Math.PI) / 180
  const R = [
    [1, 0, 0],
    [0, -Math.cos(tilt), -Math.sin(tilt)],
    [0, Math.sin(tilt), -Math.cos(tilt)],
  ]
  const cameras = Array.from({ length: 8 }, (_, i) => {
    const C = [i * 12, -35, 20]
    return { uuid: `c${i}`, R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K: {} }
  })
  // A square of ground with relief: clearly a plane, which the narrow strip above is not.
  const sheet = () => {
    const pos = terrain()
    for (let i = 0; i < n; i++) pos[3 * i + 1] *= 16
    return pos
  }
  const reversed = (pos) => {
    const out = new Float64Array(pos.length)
    for (let i = 0, j = pos.length - 3; i < pos.length; i += 3, j -= 3) out.set(pos.subarray(i, i + 3), j)
    return out
  }

  it('does not depend on the order of the points', async () => {
    const ops = workerOps()
    const dem = (pos) =>
      ops.generateDem(
        [
          {
            points: { pos, count: n },
            cameras,
            frame: { kind: 'local' },
            settings: { gsd: 0.5, extent: 'all', memBudgetBytes: 2 ** 31 },
          },
        ],
        { emit },
      )
    const one = await dem(sheet())
    const other = await dem(reversed(sheet()))
    expect(one.frame.source).toBe('ground-plane')
    expect([other.width, other.height, other.gsd]).toEqual([one.width, one.height, one.gsd])
    expect(other.data).toEqual(one.data)
  })
})
