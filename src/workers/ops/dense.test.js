import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { makeDenseOps } from './dense.js'
import { packSparseForDense } from '../../core/dense/sparseInput.js'
import { depthCodes, serializeDepthMap, decodePlane, FILLED_COST } from '../../core/dense/depthMapCodec.js'
import { applyPackedMask } from '../../core/dense/mvs.js'
import { keptPhotoBytes } from '../../core/dense/memBudget.js'
import { SparsePoints } from '../../core/sfm/sparsePoints.js'

// Which plane reads are asked to go outside the tab's buffer pool (`local`), as they are.
const reads = vi.hoisted(() => [])
vi.mock('../../core/dense/depthFileReader.js', async (importOriginal) => {
  const real = await importOriginal()
  const recorded =
    (name) =>
    (entry, ...rest) => {
      reads.push({ name, local: rest.at(-1)?.local === true })
      return real[name](entry, ...rest)
    }
  const names = ['readDepthOnly', 'readDepthAndCost', 'readDepthPlanes']
  return { ...real, ...Object.fromEntries(names.map((name) => [name, recorded(name)])) }
})

// The preview PNG needs a canvas, which Node lacks: a stand-in that encodes nothing.
beforeAll(async () => {
  const wasm = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
  await initRecon({ module_or_path: await readFile(fileURLToPath(wasm)) })
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(w, h) {
        this.data = new Uint8ClampedArray(4 * w * h)
      }
    },
  )
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { putImageData() {} }
      }
      convertToBlob() {
        return Promise.resolve(new Blob([]))
      }
    },
  )
})
afterAll(() => vi.unstubAllGlobals())

// Four cameras side by side, looking at a textured plane at z = 5.
const W = 64,
  H = 48,
  K = { fx: 60, fy: 60, cx: W / 2, cy: H / 2 }
const R = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
const images = [0, 1, 2, 3].map((i) => ({
  uuid: `u${i}`,
  name: `${i}.jpg`,
  url: `${i}`,
  mask: null,
  R,
  t: [-0.4 * i, 0, 0],
  K,
  width: W,
  height: H,
}))
const shade = (x, y) => {
  const n = Math.sin(Math.floor(x * 12) * 127.1 + Math.floor(y * 12) * 311.7) * 43758.5453
  return Math.floor((n - Math.floor(n)) * 256)
}
async function rasterize(url) {
  const data = new Uint8ClampedArray(4 * W * H)
  for (let v = 0; v < H; v++)
    for (let u = 0; u < W; u++) {
      const x = 0.4 * Number(url) + (5 * (u - K.cx)) / K.fx,
        y = (5 * (v - K.cy)) / K.fy
      data.set([shade(x, y), shade(y, x), shade(x + 1, y), 255], 4 * (v * W + u))
    }
  return { data, width: W, height: H, scale: 1, scaleXY: [1, 1] }
}
const sparse = () =>
  packSparseForDense(
    SparsePoints.fromRecords(
      Array.from({ length: 80 }, (_, k) => ({
        x: -1 + 0.4 * (k % 10),
        y: -1.2 + 0.3 * Math.floor(k / 10),
        z: 5,
        views: new Map(images.map((im) => [im.uuid, k])),
      })),
    ),
  )
const settings = {
  maxDim: W,
  maxSources: 3,
  iterations: 1,
  useGpu: false,
  geomPass: true,
  planarPrior: false,
  cpuDepthThreads: false,
  memBudgetBytes: 1024 ** 3,
}

async function run(ops, extra = {}) {
  const said = { maps: [], reserved: 0, log: [] }
  const emit = (ev, [a]) => {
    if (ev === 'map') said.maps.push(a)
    if (ev === 'reserve') said.reserved = a.bytes
    if (ev === 'log') said.log.push(a)
  }
  await ops.computeDepthMaps([{ images, sparse: sparse(), settings: { ...settings, streamMaps: true }, ...extra }], {
    emit,
  })
  return said
}
const savedFiles = (maps) =>
  maps.map((m) => {
    const { meta, buffers } = serializeDepthMap(m)
    const files = Object.fromEntries(Object.entries(buffers).map(([k, b]) => [k, b && new Blob([b])]))
    return { ...meta, name: m.name, files }
  })
const decoded = (said) => said.log.find((m) => m.startsWith('Depth maps: time')).match(/(\d+) rasters decoded/)[1]

describe('computeDepthMaps, a geometric pass after the first one', () => {
  it('decodes no photo again and reserves the photos kept for it, with the same maps', async () => {
    const worker = makeDenseOps({ rasterize })
    const first = await run(worker)
    expect(decoded(first)).toBe('4')
    const geomFrom = savedFiles(first.maps)
    const second = await run(worker, { geomFrom })
    const fresh = await run(makeDenseOps({ rasterize }), { geomFrom })
    expect([decoded(second), decoded(fresh)]).toEqual(['0', '4'])
    expect(second.reserved - fresh.reserved).toBe(4 * keptPhotoBytes(W * H, false))
    for (const [i, map] of second.maps.entries())
      for (const [plane, bytes] of Object.entries(map.stored.buffers))
        expect(new Uint8Array(bytes), plane).toEqual(new Uint8Array(fresh.maps[i].stored.buffers[plane]))
  })
})

// A map says where the range of its tie points ends when it was searched nearer (`tieNear`).
describe('computeDepthMaps by the type of the project', () => {
  it.each([
    ['searches a survey nearer than its tie points', 'aerial', true],
    ['keeps an object capture to the range of its tie points', 'object', false],
  ])('%s, in both passes', async (_, sceneType, nearer) => {
    const typed = { settings: { ...settings, sceneType, streamMaps: true } }
    const worker = makeDenseOps({ rasterize })
    const first = await run(worker, typed)
    const second = await run(worker, { ...typed, geomFrom: savedFiles(first.maps) })
    for (const { maps } of [first, second]) {
      expect(maps).toHaveLength(images.length)
      for (const m of maps) expect(m.stored.meta.tieNear > 0, m.name).toBe(nearer)
    }
  })
})

describe('computeDepthMaps of a run that the page ends early', () => {
  it('starts no further map, and names the ones it left', async () => {
    const ops = makeDenseOps({ rasterize })
    const made = []
    const emit = (ev, [a]) => {
      if (ev !== 'map') return
      made.push(a.uuid)
      ops.depthStop(['t'])
      ops.depthAck(['t'])
    }
    const run = { images, sparse: sparse(), settings: { ...settings, streamMaps: true, ackToken: 't' } }
    const { result } = await ops.computeDepthMaps([run], { emit })
    expect(result.rest.length).toBeGreaterThan(0)
    expect([...made, ...result.rest.map((i) => images[i].uuid)].sort()).toEqual(images.map((im) => im.uuid))
    expect(result.summary.nMaps).toBe(made.length)
    // The token is not stopped for good.
    const again = await ops.computeDepthMaps([{ ...run, refs: result.rest }], { emit: () => ops.depthAck(['t']) })
    expect(again.result.rest).toBeUndefined()
  })
})

describe('filterDepthMaps over saved maps', () => {
  const bytes = (buffer) => new Uint8Array(buffer)

  async function filtered(maps, extra) {
    const written = new Map()
    const { result } = await makeDenseOps({ rasterize }).filterDepthMaps(
      [{ maps, settings: { minConsistent: 3 }, ...extra }],
      { emit: (ev, [a]) => ev === 'filtered' && written.set(a.uuid, bytes(a.depth)) },
    )
    return { result, written }
  }

  it('writes the same bytes whole and split: the codes it takes out are 0, all else stays', async () => {
    // What a helper writes during the run, and what the page writes of the same run held
    // in memory.
    const compute = async (streamMaps) => {
      const said = []
      const { result } = await makeDenseOps({ rasterize }).computeDepthMaps(
        [{ images, sparse: sparse(), settings: { ...settings, streamMaps, geomConsistency: false } }],
        { emit: (ev, [a]) => ev === 'map' && said.push(a) },
      )
      return streamMaps ? said : result.maps
    }
    // The second pass writes each map again.
    const saved = savedFiles([...new Map((await compute(true)).map((m) => [m.uuid, m])).values()])
    const held = savedFiles(await compute(false))
    const depthOf = async (entry) => bytes(await entry.files.depth.arrayBuffer())
    expect(saved.map((m) => m.uuid)).toEqual(held.map((m) => m.uuid))
    for (let i = 0; i < saved.length; i++) expect(await depthOf(saved[i])).toEqual(await depthOf(held[i]))

    const whole = await filtered(saved)
    const masks = []
    for (const refs of [
      [0, 2],
      [1, 3],
    ]) {
      const part = await filtered(saved, { refs, workers: 2 })
      expect(part.written.size).toBe(0)
      refs.forEach((r, k) => (masks[r] = part.result.masks[k]))
    }
    const split = await filtered(saved, { apply: { refs: [0, 1, 2, 3], masks } })

    let out = 0
    for (let i = 0; i < saved.length; i++) {
      const before = await depthOf(saved[i])
      const after = whole.written.get(saved[i].uuid)
      expect(split.written.get(saved[i].uuid)).toEqual(after)
      // The header (the range) and every code outside the mask.
      const expected = before.slice()
      applyPackedMask(depthCodes(expected.buffer), masks[i])
      expect(after).toEqual(expected)
      const zeros = (plane) => depthCodes(plane.slice().buffer).filter((code) => code === 0).length
      out += zeros(after) - zeros(before)
    }
    expect(out).toBeGreaterThan(0)
  })
})

// Two cameras side by side, 1 apart, looking straight at a wall 10 away: textured but for a
// square of it clipped white, which has no depth.
describe('the fill of a clipped surface over saved maps', () => {
  const W = 80,
    H = 60,
    centre = 30 * W + 40
  // The pixels of the camera at x that see the wall's square |X|, |Y| < 1.5.
  const inSquare = (x, i) => {
    const u = (i % W) + 10 * x,
      v = Math.floor(i / W)
    return u >= 25 && u < 55 && v >= 15 && v < 45
  }
  const wall = (x, { clipped = true } = {}) => ({
    uuid: `x${x}`,
    name: `x${x}.jpg`,
    width: W,
    height: H,
    K: { fx: 100, fy: 100, cx: 40, cy: 30 },
    R,
    t: [-x, 0, 0],
    depth: Float32Array.from({ length: W * H }, (_, i) => (clipped && inSquare(x, i) ? 0 : i % 3 ? 10 : 9.99)),
    cost: new Float32Array(W * H).fill(0.2),
    rgb: Uint8Array.from({ length: 3 * W * H }, (_, k) =>
      clipped && inSquare(x, (k / 3) | 0) ? 255 : ((k / 3) * 37) % 200 < 100 ? 240 : 252 - (((k / 3) * 37) % 9),
    ),
    normals: Float32Array.from({ length: 3 * W * H }, (_, i) => (i % 3 === 2 ? -1 : 0)),
  })
  const planesOf = (entry) =>
    Promise.all(
      ['depth', 'cost', 'nrm'].map(async (key) => decodePlane(key, await entry.files[key].arrayBuffer())),
    ).then(([depth, cost, nrm]) => ({ depth, cost, nrm }))

  // The three calls of a fill, each over the maps one by one (`apart`) or all at once, and the
  // saved maps as the run leaves them. → { entries, written: uuid → event }
  async function fill(maps, { settings = {}, apart = false, ops = makeDenseOps({ rasterize }), ...rest } = {}) {
    const entries = savedFiles(maps)
    const refs = entries.map((_, i) => i)
    const calls = apart ? refs.map((i) => [i]) : [refs]
    const written = new Map()
    const peaks = []
    const emit = (ev, [a]) => ev === 'filled' && written.set(a.uuid, a)
    const each = async (key, extra, out) => {
      for (const own of calls) {
        const { result } = await ops.fillDepthMaps([{ maps: entries, settings, refs: own, ...rest, ...extra }], {
          emit,
        })
        if (result.peakPlaneBytes != null) peaks.push(result.peakPlaneBytes)
        // The write call answers with a count; the others list their maps.
        for (const m of out ? result[key] : []) out[m.index] = { ...out[m.index], ...m }
      }
      return out
    }
    const found = await each('found', {}, [])
    // As the run sends it: which maps hold pixels an earlier run filled.
    const judged = await each('judged', { found, filled: found.map((m) => (m.filled ? 1 : 0)) }, [])
    for (const [i, m] of judged.entries()) if (m) m.filled = found[i].filled
    await each('written', { judged }, null)
    for (const entry of entries) {
      const event = written.get(entry.uuid)
      for (const key of ['depth', 'cost', 'nrm']) if (event?.[key]) entry.files[key] = new Blob([event[key]])
    }
    return { entries, written, found, peaks }
  }

  it('gives it the plane around it, marked as not matched, however the maps are split', async () => {
    const maps = [wall(0), wall(1)]
    const whole = await fill(maps)
    const [a] = await Promise.all(whole.entries.map(planesOf))
    expect(a.depth[centre]).toBeCloseTo(10, 2)
    expect(a.cost[centre]).toBe(FILLED_COST)
    expect(a.cost[0]).not.toBe(FILLED_COST)
    expect(a.nrm).toHaveLength(2 * W * H)
    expect(whole.written.get('x0').coverage.validPx).toBeGreaterThan(W * H - 30 * 30 + 500)
    const split = await fill(maps, { apart: true })
    for (const [i, entry] of split.entries.entries())
      expect(await planesOf(entry)).toEqual(await planesOf(whole.entries[i]))
  })

  it.each([
    ['in an object capture', { sceneType: 'object' }],
    ['where it is switched off', { flatFill: false }],
  ])('takes it out again %s', async (_, settings) => {
    const maps = [wall(0), wall(1)]
    const filled = await fill(maps)
    const saved = await Promise.all(filled.entries.map(planesOf))
    const off = await fill(
      maps.map((m, i) => ({ ...m, ...saved[i], normals: saved[i].nrm })),
      { settings },
    )
    for (const [i, entry] of off.entries.entries()) {
      const { depth } = await planesOf(entry)
      expect([...depth].map((d) => d > 0)).toEqual([...maps[i].depth].map((d) => d > 0))
    }
  })

  it('judges against measured depths alone: an earlier fill of a neighbour counts for nothing', async () => {
    // The other photo shows the square textured and holds a fill there from an earlier run.
    const other = wall(1, { clipped: false })
    other.cost = other.cost.map((c, i) => (inSquare(1, i) ? FILLED_COST : c))
    const { entries, found } = await fill([wall(0), other])
    expect(found.map((m) => m.filled > 0)).toEqual([false, true])
    for (const [i, entry] of entries.entries())
      expect((await planesOf(entry)).depth.filter((d, k) => d > 0 && inSquare(i, k)).length).toBeLessThan(200)
  })

  it.each([
    ['none, where the maps are too large for it: one plane at a time', 0, 1],
    ['as many as the bytes it is given take', 2 * 4 * W * H, 2],
  ])('keeps of the other maps %s', async (_, cacheBytes, planes) => {
    reads.length = 0
    const maps = [wall(0), wall(0.5), wall(1), wall(1.5)]
    const { peaks } = await fill(maps, { cacheBytes })
    expect(peaks).toEqual([planes * 4 * W * H])
    expect(reads.length).toBeGreaterThan(4)
    expect(reads.filter((r) => !r.local)).toEqual([])
  })

  it('leaves the masked pixels of a photo empty, at the size its map was made at', async () => {
    const asked = []
    const ops = makeDenseOps({
      rasterize: async (url, maxDim) => {
        asked.push(maxDim)
        // Without a size, the whole photo.
        const [w, h] = maxDim ? [W, H] : [2 * W, 2 * H]
        return { data: new Uint8ClampedArray(4 * w * h).fill(128), width: w, height: h, scale: 1, scaleXY: [1, 1] }
      },
    })
    // A mask over the columns left of 30, which takes two columns of the square's.
    vi.stubGlobal('createImageBitmap', async () => ({ close() {} }))
    const Canvas = globalThis.OffscreenCanvas
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(w, h) {
          this.size = [w, h]
        }
        getContext() {
          const [w, h] = this.size
          return {
            drawImage() {},
            putImageData() {},
            getImageData: () => ({
              data: Uint8ClampedArray.from({ length: 4 * w * h }, (_, k) => ((k >> 2) % w < 30 ? 255 : 0)),
            }),
          }
        }
      },
    )
    try {
      const { entries } = await fill([wall(0), wall(1)], {
        ops,
        images: [{ uuid: 'x0', url: '0', mask: new Blob(['mask']) }],
      })
      const { depth } = await planesOf(entries[0])
      expect(depth[centre - 11]).toBe(0)
      expect(depth[centre]).toBeCloseTo(10, 2)
      expect(asked).toEqual([W])
    } finally {
      vi.stubGlobal('OffscreenCanvas', Canvas)
      vi.unstubAllGlobals()
    }
  })
})
