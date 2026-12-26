import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { orthorectifyTiled } from './ortho.js'
import { resampledGeometry } from './surface.js'
import { packRgb } from './undistort.js'
import { createNeeds } from './orthoCrops.js'
import { countUses, createCutExchange, createPhotoBroker, createPhotoClient, linkWorkers } from './orthoPhotos.js'
import { unionMaps } from './orthoPlan.js'
import { collectGarbage } from './liveBuffers.testutil.js'

// Nine overlapping views of rolling ground with a step, their photos 2.1 times as fine as
// the depth maps, behind a lens, of pixels that share nothing with their neighbours: a
// sample one pixel off, or taken in another order, changes the ortho.
const W = 230,
  H = 170,
  CELL = 0.05,
  PHOTO = 2.1
const random = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647
const ground = (x, y) => 0.25 * x - 0.05 * x * y + (Math.abs(x - 1) < 0.8 && Math.abs(y + 1) < 0.6 ? 1.2 : 0)

function makeScene() {
  const surface = {
    width: W,
    height: H,
    gsd: CELL,
    originX: (-W * CELL) / 2,
    originY: (H * CELL) / 2,
    data: new Float32Array(W * H),
    mask: new Uint8Array(W * H).fill(1),
  }
  for (let r = 0; r < H; r++)
    for (let c = 0; c < W; c++) {
      surface.data[r * W + c] = ground(surface.originX + (c + 0.5) * CELL, surface.originY - (r + 0.5) * CELL)
      if (Math.abs(c - 50) < 9 && Math.abs(r - 40) < 7) surface.mask[r * W + c] = 0
    }
  const rnd = random(5)
  const maps = Array.from({ length: 9 }, (_, k) => {
    const w = 96,
      h = 72,
      f = 80
    const at = [((k % 3) - 1) * 3.5 + rnd() * 0.5, (Math.floor(k / 3) - 1) * 2.6 + rnd() * 0.4, 8 + rnd()]
    // A turn about the vertical by a Pythagorean angle: exact, so the digests hold anywhere.
    const [ca, sa] = [
      [1, 0],
      [0.96, 0.28],
      [0.96, -0.28],
    ][k % 3]
    const R = [
      [ca, sa, 0],
      [sa, -ca, 0],
      [0, 0, -1],
    ]
    const m = {
      uuid: `m${k}`,
      width: w,
      height: h,
      K: { fx: f, fy: f, cx: w / 2 - 0.3, cy: h / 2 + 0.2 },
      R,
      t: [-(ca * at[0] + sa * at[1]), -(sa * at[0] - ca * at[1]), at[2]],
      depth: new Float32Array(w * h),
      cost: new Float32Array(w * h),
      rgb: new Uint8Array(w * h * 3),
    }
    for (let v = 0, i = 0; v < h; v++)
      for (let u = 0; u < w; u++, i++) {
        let d = at[2]
        for (let it = 0; it < 12; it++) {
          const px = ((u - m.K.cx) / f) * d,
            py = ((v - m.K.cy) / f) * d
          d = at[2] - ground(ca * px + sa * py + at[0], sa * px - ca * py + at[1])
        }
        // (small holes, and a little noise)
        m.depth[i] = rnd() < 0.06 ? 0 : d * (1 + (rnd() - 0.5) * 0.01)
        m.cost[i] = rnd() * 0.8
        m.rgb.set([rnd() * 255, rnd() * 255, rnd() * 255], 3 * i)
      }
    return m
  })
  return { surface, maps }
}
const { surface, maps } = makeScene()

// `lens`: 'jump' moves a strip of 3 depth-map pixels by 90 photo pixels, which a cut made
// from the outlines of its tiles misses.
function photoOf(mi, { lens = null } = {}) {
  const m = maps[mi],
    width = Math.round(m.width * PHOTO) - (mi % 4 === 3 ? 14 : 0), // (one side not covered)
    height = Math.round(m.height * PHOTO)
  const rnd = random(77 * mi + 3)
  const data = Uint8ClampedArray.from({ length: width * height * 4 }, () => rnd() * 255)
  const map = (u, v) => {
    const x = (u - m.K.cx) / m.K.fx,
      y = (v - m.K.cy) / m.K.fy,
      k = 1 - 0.08 * (x * x + y * y)
    const jump = lens === 'jump' && u % 24 > 12 && u % 24 < 15 ? 90 : 0
    return {
      x: (x * k * m.K.fx + m.K.cx + 0.5) * PHOTO - 0.5 + jump,
      y: (y * k * m.K.fy + m.K.cy + 0.5) * PHOTO - 0.5,
    }
  }
  return { data, width, height, map }
}
// The loader of a run, counting each photo's decodes; photo 3 cannot be decoded.
function decoder(photoOpts) {
  const decoded = new Map()
  const load = async (mi) => {
    if (mi === 3) return null
    await new Promise((resolve) => setTimeout(resolve, (mi * 7) % 5))
    decoded.set(mi, (decoded.get(mi) ?? 0) + 1)
    const p = photoOf(mi, photoOpts)
    return mi % 2 ? p : { ...p, data: packRgb(p.data), channels: 3 }
  }
  return Object.assign(load, { decoded, most: () => Math.max(...decoded.values()) })
}
// Files in memory, as utils/opfs/orthoSpill.js has them on disk.
function fakeSpill() {
  const files = new Map()
  return {
    files,
    write: async (mi, bytes) => (files.set(`${mi}`, bytes.slice()), `${mi}`),
    read: async (name) => files.get(name).slice(),
  }
}

const flat = (p) => p
// As a projected CRS with the Earth's curvature restored: no exact affine, and tiles of
// cells whose own affine misses by far less than a cell.
const curved = (p) => [p[0], p[1], p[2] - (p[0] * p[0] + p[1] * p[1]) / 1e5]
const geom = resampledGeometry(surface, 0.03)

function canvas() {
  const rgba = new Uint8ClampedArray(geom.width * geom.height * 4),
    labels = new Uint16Array(geom.width * geom.height)
  return {
    rgba,
    labels,
    onBlock(b) {
      for (let r = 0; r < b.height; r++) {
        const at = (b.row0 + r) * geom.width + b.col0
        rgba.set(b.rgba.subarray(r * b.width * 4, (r + 1) * b.width * 4), at * 4)
        if (b.labels) labels.set(b.labels.subarray(r * b.width, (r + 1) * b.width), at)
      }
    },
  }
}
const digest = ({ rgba, labels }) =>
  createHash('sha256').update(rgba).update(new Uint8Array(labels.buffer)).digest('hex').slice(0, 16)
const build = (frame, opts, hooks, onBlock) =>
  orthorectifyTiled(
    surface,
    geom,
    maps,
    async (i, { rgb = false } = {}) => ({ ...maps[i], rgb: rgb ? maps[i].rgb : null }),
    frame,
    { fillRadius: 2, mapsResident: false, ...opts },
    { ...hooks, onBlock },
  )
async function run(frame, opts, load, hooks = {}) {
  const out = canvas()
  const res = await build(frame, opts, { loadImage: load, loadStatsImage: decoder(), ...hooks }, out.onBlock)
  return { res, digest: digest(out) }
}

// The digests are of the ortho as it was built with whole photos, decoded again for every
// pass and block that wanted them.
const cut = { seamline: 'graphcut', seamCutCells: 3000 }
const variants = [
  ['best', { blend: 'best' }, 'c5a7ab115e0bd164', '99443551200c55fc'],
  ['average', { blend: 'average' }, 'ae5cce2bfc51b7df', '89fa8ae409caee50'],
  ['mosaic, hard seams', { blend: 'mosaic', seamWidth: 0 }, 'af6b20dfaf62f8be', '0c93cfae1c8afefc'],
  [
    'mosaic, feathered, cost gate',
    { blend: 'mosaic', seamWidth: 6, maxCost: 0.6 },
    '4bd586e22085369b',
    '113c18b0819b7f6e',
  ],
  ['mosaic, graph cut, feathered', { blend: 'mosaic', seamWidth: 6, ...cut }, '9c18589eb1620ea9', 'c3c013f23c1f1605'],
  [
    'mosaic, multiband',
    { blend: 'mosaic', seamBlend: 'multiband', blendLevels: 3 },
    '4098dd0494a1385b',
    '6b251838c27cead3',
  ],
  [
    'mosaic, graph cut, multiband, colour balance',
    { blend: 'mosaic', seamBlend: 'multiband', blendLevels: 3, colourBalance: true, ...cut },
    '7681ab0028b2cf07',
    'd7b9f1d8421419e3',
  ],
]
const JUMPING_LENS = '9fc50b56c5dd8ac0' // the last variant in the flat frame, behind the lens that jumps

// Every layout of a run gives those digests. A photo that is spilled is read back from its
// file; `normalBlock` is the block side of the digests' run.
const layouts = [
  ['its normal blocks', { blockSize: 128 }],
  [
    'blocks in groups, photos ahead, no map cached',
    { blockSize: 128, groupBlocks: 4, photoPrefetch: 3, cacheBytes: 1 },
  ],
  ['smaller blocks', { blockSize: 64, normalBlock: 128, photoPrefetch: 2 }],
  ['photos in files', { blockSize: 64, normalBlock: 128, groupBlocks: 2, photoBytes: 0, photoExpected: () => 1 }],
]

describe('an orthophoto decodes each photo once', () => {
  describe.each(variants)('%s', (_, v, inFlat, inCurved) => {
    it.each(layouts)('in %s', async (_name, layout) => {
      for (const [frame, want] of [
        [flat, inFlat],
        [curved, inCurved],
      ]) {
        const load = decoder(),
          spill = fakeSpill()
        const { res, digest: got } = await run(frame, { ...v, ...layout }, load, { spill })
        expect(got).toBe(want)
        expect(load.most()).toBe(1)
        expect(res.photoLoads).toBe(load.decoded.size)
        // Photo 3 is missing: its map's own colour, read for it alone.
        expect(res.colourMaps).toHaveLength(load.decoded.size + 1)
        expect(res.rgbLoads).toBeGreaterThan(0)
        expect(res.photos).toMatchObject({ again: 0, spilled: layout.photoBytes === 0 ? load.decoded.size : 0 })
        if (layout.photoBytes === 0) expect(res.photos.peakBytes).toBe(0)
      }
    })
  })

  it('needs the tiles of the normal blocks in a projected CRS: smaller blocks alone differ', async () => {
    const [, v, inFlat, inCurved] = variants[2]
    expect((await run(flat, { ...v, blockSize: 64 }, decoder())).digest).toBe(inFlat)
    expect((await run(curved, { ...v, blockSize: 64 }, decoder())).digest).not.toBe(inCurved)
  })

  it('keeps of a photo what the mosaic reads of it', async () => {
    const all = await run(flat, { blend: 'best', blockSize: 128 }, decoder())
    const mosaic = await run(flat, { ...variants[2][1], blockSize: 128 }, decoder())
    expect(mosaic.res.photos.peakBytes).toBeLessThan(0.6 * all.res.photos.peakBytes)
  })

  it('decodes a photo again, whole, when a lens that jumps moves a cell outside what was kept', async () => {
    const warn = []
    const load = decoder({ lens: 'jump' })
    const { res, digest: got } = await run(flat, { ...variants[6][1], blockSize: 128 }, load, {
      warn: (text) => warn.push(text),
    })
    expect(got).toBe(JUMPING_LENS)
    expect(res.photos.again).toBeGreaterThan(0)
    expect(warn).toHaveLength(res.photos.again)
    expect(res.photoLoads + res.photos.again).toBe([...load.decoded.values()].reduce((a, b) => a + b, 0))
  })
})

describe('an orthophoto split over workers decodes each photo once', () => {
  // As the store and the workers' ops do it: a plan, the labels of every group, then the
  // colour, two workers on opposite ends of the groups with one claim table and one broker.
  async function split(
    frame,
    opts,
    load,
    { slow = [0, 0], spill = fakeSpill(), limitBytes = Infinity, watch = (b) => b } = {},
  ) {
    const stats = decoder()
    const { plan } = structuredClone(
      await build(frame, { ...opts, planOnly: true }, { loadImage: load, loadStatsImage: stats }),
    )
    const shared = { ...opts, survey: plan.survey, heights: plan.heights, groupBlocks: plan.groupBlocks }
    const all = Array.from({ length: plan.groups }, (_, gi) => gi)
    const both = (stage) => {
      const claims = new Int32Array(new SharedArrayBuffer(4 * plan.groups))
      return Promise.all([stage(0, all, claims), stage(1, [...all].reverse(), claims)])
    }
    const labels = [],
      users = [],
      needs = createNeeds(maps)
    if (plan.survey) {
      const parts = await both((_, groupIndices, claims) =>
        build(frame, { ...shared, groupIndices, claims, stage: 'labels' }, { loadImage: load }),
      )
      for (const p of parts) {
        for (const l of p.labels) [labels[l.block], users[l.block]] = [l.runs, l.users]
        needs.merge(structuredClone(p.needs))
      }
    }
    const readers = plan.survey
      ? plan.groupBlockLists.map((g) => unionMaps(g.map((bi) => ({ maps: users[bi] ?? [] }))))
      : plan.groupMaps
    const broker = watch(createPhotoBroker({ uses: countUses(readers), limitBytes, expected: () => 1 }))
    const out = canvas()
    const parts = await both((k, groupIndices, claims) =>
      build(
        frame,
        { ...shared, groupIndices, claims, stage: 'colour', labels, users },
        { photos: createPhotoClient({ broker, decode: load, needs: plan.survey ? needs : null, spill }) },
        async (b) => {
          await new Promise((resolve) => setTimeout(resolve, slow[k]))
          out.onBlock(b)
        },
      ),
    )
    return { parts, digest: digest(out), broker, groups: plan.groups }
  }

  it.each(variants)('%s', async (_, v, inFlat, inCurved) => {
    for (const [frame, want, how] of [
      [flat, inFlat, { slow: [9, 0] }],
      [curved, inCurved, { slow: [0, 9] }],
      [curved, inCurved, { limitBytes: 0 }],
    ]) {
      const load = decoder()
      const got = await split(frame, { ...v, blockSize: 64, normalBlock: 128, photoPrefetch: 2 }, load, how)
      expect(got.digest).toBe(want)
      expect(load.most()).toBe(1)
      expect(got.parts.every((p) => p.groups > 0)).toBe(true)
      expect(got.parts[0].groups + got.parts[1].groups).toBe(got.groups)
      expect(got.broker.held()).toBe(0) // each photo let go with the last group that reads it
    }
  })

  it('leaves no photo in memory once the last group that takes colour from it is done', async () => {
    // The broker lets a photo go: what a worker still had of it would be counted nowhere. Most
    // groups see a photo's depth map after the last that takes colour from the photo.
    const kept = new Map() // photo → a weak hold on its pixels
    const over = []
    let largest = 0
    const watch = (broker) => ({
      ...broker,
      put(mi, value, bytes) {
        if (value) kept.set(mi, new WeakRef(value.data))
        largest = Math.max(largest, bytes)
        broker.put(mi, value, bytes)
      },
      async used(list) {
        broker.used(list)
        await new Promise((resolve) => setTimeout(resolve)) // (a weak hold lasts to the end of its task)
        collectGarbage()
        let live = 0
        for (const ref of kept.values()) live += ref.deref()?.byteLength ?? 0
        over.push(live - broker.held())
      },
    })
    const [, v, digestOf] = variants[2]
    const got = await split(flat, { ...v, blockSize: 64, normalBlock: 128 }, decoder(), { watch })
    expect(got.digest).toBe(digestOf)
    // (the engine may hold on to the photo that each of the two workers read last)
    expect(Math.max(...over)).toBeLessThanOrEqual(2 * largest)
  })
})

describe('the photo broker', () => {
  it('gives a photo to the first that asks, and hands it on when that one has no memory for it', async () => {
    const broker = createPhotoBroker({ uses: new Map([[7, 2]]), limitBytes: 100, expected: () => 80 })
    expect(await broker.ask(7)).toEqual({ own: true, spill: false, bytes: 80 })
    // A second photo beside the first is past the limit.
    expect(await broker.ask(8)).toEqual({ own: true, spill: true, bytes: 0 })
    const second = broker.ask(7),
      third = broker.ask(7)
    broker.giveUp(7)
    expect(await second).toEqual({ own: true, spill: false, bytes: 80 })
    broker.put(7, 'photo', 60)
    expect(await third).toEqual({ value: 'photo' })
    expect(broker.held()).toBe(60)
    broker.used([7])
    expect(await broker.ask(7)).toEqual({ value: 'photo' })
    broker.used([7])
    expect(broker.held()).toBe(0)
    expect(broker.peakBytes()).toBe(80)
  })

  it('counts what a photo really takes, or sends it to a file', () => {
    const broker = createPhotoBroker({ uses: new Map(), limitBytes: 100, expected: () => 40 })
    broker.ask(1)
    broker.ask(2)
    expect(broker.fits(1, 60)).toBe(true)
    expect(broker.held()).toBe(100)
    expect(broker.fits(2, 41)).toBe(false)
    expect(broker.held()).toBe(60)
  })

  const full = {
    write: async () => {
      throw new Error('disk full')
    },
  }
  const shared = (n) => new Uint8Array(new SharedArrayBuffer(n))

  it('passes a failed decode on, and keeps a photo in shared memory, counted, when its file cannot be written', async () => {
    // (it is expected to take more than there is: to a file)
    const broker = createPhotoBroker({ uses: new Map([[0, 1]]), limitBytes: 1e6, expected: () => 1e9 })
    const warn = []
    let refuse = true,
      noRoom = true
    const client = createPhotoClient({
      broker,
      decode: async (mi) => {
        if (refuse) throw new Error('no memory')
        return photoOf(mi)
      },
      alloc: (n) => {
        if (noRoom) throw new RangeError('Array buffer allocation failed')
        return shared(n)
      },
      spill: full,
      warn: (text) => warn.push(text),
    })
    await expect(client.get(0, maps[0])).rejects.toThrow('no memory')
    refuse = false
    await expect(client.get(0, maps[0], 1, { rethrowOutOfMemory: true })).rejects.toMatchObject({ outOfMemory: true })
    expect(broker.held()).toBe(0)
    noRoom = false
    warn.length = 0
    const p = await client.get(0, maps[0])
    expect(p.data.length).toBeGreaterThanOrEqual(3 * p.width * p.height)
    expect(p.data.buffer).toBeInstanceOf(SharedArrayBuffer)
    expect(broker.held()).toBe(p.data.byteLength)
    expect(warn[0]).toMatch(/disk full/)
    // Every other reader has the same memory, not a copy.
    const other = createPhotoClient({ broker, decode: null, spill: full })
    expect((await other.get(0, maps[0])).data).toBe(p.data)
    expect(client.counts).toMatchObject({ decoded: 2, spilled: 0, fellBack: 0 })
  })

  it('hands a photo in shared memory from worker to worker, also to one that asks before it is there', async () => {
    const ports = linkWorkers(2)
    const [mine, theirs] = ports.map(createCutExchange)
    const data = shared(8),
      early = theirs.get(4)
    mine.put(4, data)
    expect(await mine.get(4)).toBe(data)
    expect((await early).buffer).toBeInstanceOf(SharedArrayBuffer)
    data[3] = 7
    expect((await early)[3]).toBe(7) // the same memory
    // Once dropped it is at neither: a later one of that number is waited for.
    mine.drop(4)
    mine.put(5, shared(1))
    await theirs.get(5) // (what was sent before it is there too)
    let there = false
    for (const side of [mine, theirs]) side.get(4).then(() => (there = true))
    await new Promise((resolve) => setTimeout(resolve))
    expect(there).toBe(false)
    for (const port of ports.flat()) port.close()
  })

  it('fails those who wait for a photo that cannot be read from another worker', async () => {
    const port = { postMessage: () => {} }
    const cuts = createCutExchange([port])
    const waits = cuts.get(1)
    port.onmessageerror()
    await expect(waits).rejects.toThrow(/could not be read/)
    await expect(cuts.get(2)).rejects.toThrow(/could not be read/)
  })

  it('stops with what the files need when a photo fits neither in memory nor in a file', async () => {
    const broker = createPhotoBroker({ uses: new Map([[0, 1]]), limitBytes: 1000, expected: () => 1e6 })
    const client = createPhotoClient({
      broker,
      decode: async (mi) => photoOf(mi),
      alloc: shared,
      spill: full,
      filesBytes: 3 * 2 ** 30,
    })
    await expect(client.get(0, maps[0])).rejects.toThrow(/need about 3\.0 GB of browser storage.*full.*disk full/)
    expect(broker.held()).toBe(0)
  })

  // The memory for a photo's cut refused `times` times, in a run of one worker.
  const refusing = async (times) => {
    const [, v, digestOf] = variants[0]
    const load = decoder(),
      warn = []
    const groups = Array.from({ length: 9 }, (_, mi) => mi)
    const photos = createPhotoClient({
      broker: createPhotoBroker({ uses: new Map(groups.map((mi) => [mi, 99])) }),
      decode: load,
      alloc: (n) => {
        if (times-- > 0) throw new RangeError('Array buffer allocation failed')
        return new Uint8Array(n)
      },
      warn: (text) => warn.push(text),
    })
    const { res, digest: got } = await run(flat, { ...v, blockSize: 128 }, null, { photos })
    return { res, same: got === digestOf, warn, load }
  }

  it('makes room and tries again when the browser refuses the memory for what is kept of a photo', async () => {
    const { res, same, warn } = await refusing(1)
    expect(same).toBe(true)
    expect(res.cacheShrinks).toBe(1)
    expect(warn).toEqual([])
  })

  it('takes the colour of the depth map when it refuses twice, as for a photo that cannot be decoded', async () => {
    const { res, same, warn } = await refusing(2)
    expect(same).toBe(false)
    expect(res.photos.fellBack).toBe(1)
    expect(warn[0]).toMatch(/no memory for photo 1 .*depth-map colour/)
  })
})
