import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { orthorectifyTiled } from './ortho.js'
import { resampledGeometry } from './surface.js'
import { packRgb } from './undistort.js'
import { createNeeds } from './orthoCrops.js'
import { countUses, createChunkStore, createPhotoBroker, createPhotoClient, linkWorkers } from './orthoPhotos.js'
import { CHUNK_BYTES } from './orthoWindow.js'
import { unionMaps } from './orthoPlan.js'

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
// pass and block that wanted them; with colour balance, since the exposure level
// (exposureLevel.js), of the run in its normal blocks.
const cut = { seamline: 'graphcut', seamCutCells: 3000 }
const variants = [
  ['best', { blend: 'best' }, '0b3cbbd0c6f94095', '0be68abc980608f5'],
  ['average', { blend: 'average' }, '6e6cd0dddebe3e2a', '0f66c75c92ae5c8a'],
  ['mosaic, hard seams', { blend: 'mosaic', seamWidth: 0 }, 'fff016ad8b81920e', 'a651c50e81c36298'],
  [
    'mosaic, feathered, cost gate',
    { blend: 'mosaic', seamWidth: 6, maxCost: 0.6 },
    '4f60e40eb92a551a',
    '7bdd86a2a125739a',
  ],
  ['mosaic, graph cut, feathered', { blend: 'mosaic', seamWidth: 6, ...cut }, '45c1b1b3e1d2a9d1', '3d2db98218edea30'],
  [
    'mosaic, multiband',
    { blend: 'mosaic', seamBlend: 'multiband', blendLevels: 3 },
    '2ade85de09796ed7',
    'b8bec9e64cd4f950',
  ],
  [
    'mosaic, graph cut, multiband, colour balance',
    { blend: 'mosaic', seamBlend: 'multiband', blendLevels: 3, colourBalance: true, ...cut },
    '9dae9efc67ea7874',
    '5e7a46067724ba54',
  ],
  ['mosaic, graph cut, hard seams', { blend: 'mosaic', seamWidth: 0, ...cut }, '150e0acf53e7f92e', 'a663037b726f19d7'],
]
const JUMPING_LENS = 'ac5be51bb27ad3af' // the last variant in the flat frame, behind the lens that jumps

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

  // The statistics read one cell past a block, and that cell one further, to see whether it is at
  // a step. (Blocks of 28 end beside the raised part of the ground.)
  it('gives the same colours and statistics in small blocks that only the steps widen', async () => {
    const v = { blend: 'mosaic', seamWidth: 0, ...cut, fillRadius: 0 }
    const whole = await run(flat, { ...v, blockSize: 512 }, decoder())
    const small = await run(flat, { ...v, blockSize: 28 }, decoder())
    expect(small.digest).toBe(whole.digest)
    expect(small.res.stats).toEqual(whole.res.stats)
  })

  it('keeps of a photo what the mosaic reads of it', async () => {
    const files = { blockSize: 128, photoBytes: 0, photoExpected: () => 1 }
    const all = await run(flat, { blend: 'best', ...files }, decoder(), { spill: fakeSpill() })
    const mosaic = await run(flat, { ...variants[2][1], ...files }, decoder(), { spill: fakeSpill() })
    expect(mosaic.res.photos.spilledBytes).toBeLessThan(0.6 * all.res.photos.spilledBytes)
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

const inShared = (n) => new Uint8Array(new SharedArrayBuffer(n))

// As the store and the workers' ops do it: a plan, the labels of every group, then the
// colour, two workers on opposite ends of the groups (or taking them in turn) with one claim table
// and one broker. `last`: this worker gives its first block back only when the other one has
// done all the other groups, however fast the two are.
async function split(
  frame,
  opts,
  load,
  {
    slow = [0, 0],
    last = null,
    spill = fakeSpill(),
    limitBytes = Infinity,
    channel = () => (fn) => fn(),
    sameEnd = false,
  } = {},
) {
  const stats = decoder()
  const { plan } = structuredClone(
    await build(frame, { ...opts, planOnly: true }, { loadImage: load, loadStatsImage: stats }),
  )
  const shared = { ...opts, survey: plan.survey, heights: plan.heights, groupBlocks: plan.groupBlocks }
  const all = Array.from({ length: plan.groups }, (_, gi) => gi)
  const both = (stage) => {
    const claims = new Int32Array(new SharedArrayBuffer(4 * plan.groups))
    return Promise.all([stage(0, all, claims), stage(1, sameEnd ? all : [...all].reverse(), claims)])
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
  const broker = createPhotoBroker({ uses: countUses(readers), limitBytes, expected: () => 1 })
  const links = linkWorkers(2)
  let made = 0,
    written = 0
  const alloc = (n) => {
    made += n
    return inShared(n)
  }
  // The broker at one worker, as messages to the page and back.
  const brokerAt = () => {
    const there = channel(),
      back = channel()
    const ask =
      (op) =>
      (...args) =>
        new Promise((resolve) =>
          there(() => Promise.resolve(broker[op](...args)).then((answer) => back(() => resolve(answer)))),
        )
    const tell =
      (op) =>
      (...args) =>
        there(() => broker[op](...args))
    const put = (mi, value, placed) => {
      if (placed) written += CHUNK_BYTES
      there(() => broker.put(mi, value, placed))
    }
    return { ask: ask('ask'), place: ask('place'), put, giveUp: tell('giveUp'), used: tell('used') }
  }
  const photosOf = (k) =>
    createPhotoClient({
      broker: brokerAt(),
      decode: load,
      needs: plan.survey ? needs : null,
      store: createChunkStore({ ports: links[k], alloc }),
      spill,
    })
  const out = canvas()
  let otherDone
  const other = new Promise((resolve) => (otherDone = resolve))
  const parts = await both((k, groupIndices, claims) =>
    build(
      frame,
      { ...shared, groupIndices, claims, stage: 'colour', labels, users },
      { photos: photosOf(k) },
      async (b) => {
        if (k === last) await other
        await new Promise((resolve) => setTimeout(resolve, slow[k]))
        out.onBlock(b)
      },
    ).finally(() => k !== last && otherDone()),
  )
  for (const port of links.flat()) port.close()
  return { parts, digest: digest(out), broker, made, written, groups: plan.groups }
}

describe('an orthophoto split over workers decodes each photo once', () => {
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

  it('makes no more memory for the photos than was held at once, also with one worker done early', async () => {
    const [, v, digestOf] = variants[2]
    const got = await split(flat, { ...v, blockSize: 64, normalBlock: 128 }, decoder(), { last: 0 })
    expect(got.digest).toBe(digestOf)
    expect(got.parts.map((p) => p.groups)).toEqual([1, got.groups - 1])
    expect(got.made).toBe(got.broker.madeBytes())
    expect(got.made).toBeLessThanOrEqual(got.broker.peakBytes())
    expect(got.made).toBeLessThan(got.written) // later photos went where earlier ones were
  })
})

describe('the memory of photos that are done, in any order of the messages', () => {
  // Each channel keeps its order and takes a random time over each message.
  const channels = (rnd) => () => {
    const queue = []
    const next = () => {
      let ticks = Math.floor(rnd() * 12)
      const tick = () => {
        if (ticks-- > 0) return void setImmediate(tick)
        queue.shift()()
        if (queue.length) next()
      }
      setImmediate(tick)
    }
    return (fn) => {
      if (queue.push(fn) === 1) next()
    }
  }

  it.each([
    ['a flat frame', flat, 2],
    ['a projected CRS', curved, 3],
  ])(
    'is written again only when no worker reads it: %s',
    async (_, frame, at) => {
      // (hard seams: a photo is done long before the last one is begun)
      const { [1]: v, [at]: digestOf } = variants[2]
      let reused = 0
      for (let seed = 1; seed <= 24; seed++) {
        const rnd = random(seed * 7919)
        const chunks = [2, 4, 6, Infinity][seed % 4]
        const layout = { blockSize: 64, normalBlock: 128, photoPrefetch: 1 + (seed % 3) }
        const got = await split(frame, { ...v, ...layout }, decoder(), {
          slow: [rnd() * 4, rnd() * 4],
          limitBytes: chunks * CHUNK_BYTES,
          channel: channels(rnd),
          sameEnd: true,
        })
        expect([seed, got.digest]).toEqual([seed, digestOf])
        expect(got.made).toBeLessThanOrEqual(got.broker.peakBytes())
        expect(got.broker.peakBytes()).toBeLessThanOrEqual(chunks * CHUNK_BYTES)
        reused += got.made < got.written
      }
      expect(reused).toBeGreaterThan(8)
    },
    60_000,
  )
})

describe('the photo broker', () => {
  const C = CHUNK_BYTES

  it('gives a photo to the first that asks, and hands it on when that one has no memory for it', async () => {
    const broker = createPhotoBroker({ uses: new Map([[7, 2]]), limitBytes: 5 * C, expected: () => 4 * C })
    expect(await broker.ask(7, 1)).toEqual({ own: true, spill: false })
    // A second photo beside the first is past the limit.
    expect(await broker.ask(8, 1)).toEqual({ own: true, spill: true })
    const second = broker.ask(7, 2),
      third = broker.ask(7, 3)
    expect(broker.place(7, 4 * C)).toHaveLength(4)
    broker.giveUp(7)
    expect(broker.madeBytes()).toBe(0)
    expect(await second).toEqual({ own: true, spill: false })
    // What the first was refused is to make again.
    expect(broker.place(7, 3 * C - 1).map((c) => c.from)).toEqual([null, null, null])
    broker.put(7, { scale: 1 }, true)
    const { value } = await third
    expect(value.scale).toBe(1)
    expect(value.chunks.map((c) => c.from)).toEqual([2, 2, 2])
    expect(broker.held()).toBe(3 * C)
    broker.used([7])
    expect((await broker.ask(7)).value).toBe(value)
    broker.used([7])
    expect([broker.held(), broker.peakBytes(), broker.madeBytes()]).toEqual([0, 4 * C, 3 * C])
  })

  it('counts what a photo really takes, or sends it to a file', () => {
    const broker = createPhotoBroker({ uses: new Map(), limitBytes: 5 * C, expected: () => 2 * C })
    broker.ask(1)
    broker.ask(2)
    expect(broker.place(1, 3 * C)).toHaveLength(3)
    expect(broker.held()).toBe(5 * C)
    expect(broker.place(2, 2 * C + 1)).toBe(null)
    expect(broker.held()).toBe(3 * C)
  })

  it('writes photos of any size where earlier ones were, and makes only what is missing', () => {
    const sizes = [6, 2, 3, 5, 1, 7, 8]
    const broker = createPhotoBroker({ uses: new Map(sizes.map((_, mi) => [mi, 1])), limitBytes: 8 * C })
    const made = sizes.map((n, mi) => {
      broker.ask(mi, 1 + (mi % 3))
      const places = broker.place(mi, n * C)
      expect(new Set(places.map((c) => c.id)).size).toBe(n)
      broker.put(mi, {}, true)
      broker.used([mi])
      return places.filter((c) => c.from == null).length
    })
    expect(made).toEqual([6, 0, 0, 0, 0, 1, 1])
    expect(broker.madeBytes()).toBe(8 * C)
  })

  const full = {
    write: async () => {
      throw new Error('disk full')
    },
  }
  it('passes a failed decode on, and keeps a photo in memory, counted, when its file cannot be written', async () => {
    // (it is expected to take more than there is: to a file)
    const broker = createPhotoBroker({ uses: new Map([[0, 1]]), limitBytes: 1e6, expected: () => 1e9 })
    const links = linkWorkers(2)
    const warn = []
    let refuse = true,
      noRoom = true
    const client = createPhotoClient({
      broker,
      decode: async (mi) => {
        if (refuse) throw new Error('no memory')
        return photoOf(mi)
      },
      store: createChunkStore({
        ports: links[0],
        alloc: (n) => {
          if (noRoom) throw new RangeError('Array buffer allocation failed')
          return inShared(n)
        },
      }),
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
    expect(p.chunks[0].buffer).toBeInstanceOf(SharedArrayBuffer)
    expect(broker.held()).toBe(p.chunks.length * C)
    expect(broker.madeBytes()).toBe(broker.held())
    expect(warn[0]).toMatch(/disk full/)
    // Every other reader has the same memory, not a copy.
    const other = createPhotoClient({ broker, decode: null, store: createChunkStore({ ports: links[1] }) })
    const q = await other.get(0, maps[0])
    p.chunks[0][5] ^= 255
    expect(q.chunks[0][5]).toBe(p.chunks[0][5])
    for (const port of links.flat()) port.close()
    expect(client.counts).toMatchObject({ decoded: 2, spilled: 0, fellBack: 0 })
  })

  it('waits for memory that is still on its way from the worker that made it, and says so meanwhile', async () => {
    const [mine, theirs] = linkWorkers(2)
    const waited = []
    const waits = (...what) => (waited.push(what.slice(0, 2)), what[2]())
    const maker = createChunkStore({ ports: mine, alloc: inShared }),
      reader = createChunkStore({ ports: theirs, waits })
    const early = reader.take([{ id: 4, from: 1 }], 9)
    const [chunk] = await maker.take([{ id: 4, from: null }], 9)
    chunk[3] = 7
    expect((await early)[0][3]).toBe(7)
    expect(waited).toEqual([[9, 1]])
    // Once there it is had at once.
    await reader.take([{ id: 4, from: 1 }], 2)
    expect(waited).toHaveLength(1)
    // A worker that is done lets go of it all, and nobody waits for ever.
    const late = reader.take([{ id: 5, from: 1 }], 2)
    reader.close()
    await expect(late).rejects.toThrow(/let go/)
    await expect(reader.take([{ id: 4, from: 1 }], 2)).rejects.toThrow(/let go/)
    maker.close()
  })

  it('fails those who wait for memory that cannot be read from another worker', async () => {
    const port = { postMessage: () => {} }
    const store = createChunkStore({ ports: [port] })
    const waits = store.take([{ id: 1, from: 2 }], 0)
    port.onmessageerror()
    await expect(waits).rejects.toThrow(/could not be read/)
    await expect(store.take([{ id: 2, from: 2 }], 0)).rejects.toThrow(/could not be read/)
  })

  it('stops with what the files need when a photo fits neither in memory nor in a file', async () => {
    const broker = createPhotoBroker({ uses: new Map([[0, 1]]), limitBytes: 1000, expected: () => 1e6 })
    const client = createPhotoClient({
      broker,
      decode: async (mi) => photoOf(mi),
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
      store: createChunkStore({
        alloc: (n) => {
          if (times-- > 0) throw new RangeError('Array buffer allocation failed')
          return new Uint8Array(n)
        },
      }),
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
