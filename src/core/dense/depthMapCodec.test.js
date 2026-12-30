import { describe, it, expect } from 'vitest'
import {
  serializeDepthMap,
  decodePlane,
  encodeDepth,
  encodeNormals,
  storedRange,
  buildDepthIndex,
  isDepthIndexStale,
  depthMapBytes,
  depthCoverage,
  FILLED_COST,
} from './depthMapCodec.js'
import { normalAt } from './octNormals.js'

// A 2×3 depth map with distinct values per plane so a mix-up is visible.
function makeMap(overrides = {}) {
  const px = 6
  return {
    uuid: 'img-a',
    width: 2,
    height: 3,
    K: { fx: 100, fy: 101, cx: 1, cy: 1.5 },
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [1, 2, 3],
    depth: Float32Array.from({ length: px }, (_, i) => i + 0.5),
    cost: Float32Array.from({ length: px }, (_, i) => i * 0.1),
    rgb: Uint8Array.from({ length: px * 3 }, (_, i) => i),
    normals: Float32Array.from({ length: px * 3 }, (_, i) => -i),
    displayBlob: new Blob(['png']),
    ...overrides,
  }
}

// A one-row map of these costs.
const planeOf = (cost) => {
  const n = cost.length
  return makeMap({ width: n, height: 1, cost, depth: new Float32Array(n), rgb: new Uint8Array(3 * n), normals: null })
}

// Round-trip through the on-disk shape: serialize → (bytes) → decode.
function roundTrip(m) {
  const { meta, buffers } = serializeDepthMap(m)
  const read = (key) => (buffers[key] ? decodePlane(key, buffers[key]) : null)
  return { meta, buffers, depth: read('depth'), cost: read('cost'), normals: read('nrm'), rgb: read('rgb') }
}

const codesOf = (stored) => new Uint16Array(stored.buffer, stored.byteOffset + 8, (stored.byteLength - 8) / 2)

describe('serializeDepthMap', () => {
  it('stores 9 B a pixel and reads each plane back as the pipeline holds it', () => {
    const m = makeMap()
    const back = roundTrip(m)
    expect(back.meta).toMatchObject({ uuid: 'img-a', width: 2, height: 3, t: [1, 2, 3], hasNormals: true })
    expect(back.meta.K).toEqual({ fx: 100, fy: 101, cx: 1, cy: 1.5 })
    expect(Object.values(back.buffers).map((b) => b.byteLength)).toEqual([8 + 12, 6, 18, 18])
    expect(back.depth).toBeInstanceOf(Float32Array)
    back.depth.forEach((d, i) => expect(Math.abs(d / m.depth[i] - 1)).toBeLessThan(2e-4))
    expect(back.cost).toBeInstanceOf(Float32Array)
    back.cost.forEach((c, i) => expect(Math.abs(c - m.cost[i])).toBeLessThanOrEqual(0.005 + 1e-6))
    expect(Array.from(back.rgb)).toEqual(Array.from(m.rgb))
    expect(back.normals).toBeInstanceOf(Int16Array)
    expect(back.normals.length).toBe(12)
  })

  it('drops the display PNG (the images store owns it)', () => {
    const { meta, buffers } = serializeDepthMap(makeMap())
    expect(meta.displayBlob).toBeUndefined()
    expect(buffers.displayBlob).toBeUndefined()
  })

  it('stores a map without normals', () => {
    const back = roundTrip(makeMap({ normals: null }))
    expect(back.meta.hasNormals).toBe(false)
    expect(back.buffers.nrm).toBeNull()
    expect(back.normals).toBeNull()
  })

  it('refuses a map without its colour plane', () => {
    expect(() => serializeDepthMap(makeMap({ rgb: null }))).toThrow(/colour/)
    expect(() => serializeDepthMap(makeMap({ rgb: new Uint8Array(4) }))).toThrow(/colour/)
  })

  it('writes only its part of a plane that is a view onto a larger buffer', () => {
    // Persisting `ta.buffer` wholesale would write the neighbouring bytes too.
    const backing = Uint8Array.from({ length: 20 }, (_, i) => i)
    const { buffers } = serializeDepthMap(makeMap({ rgb: backing.subarray(2) }))
    expect(Array.from(new Uint8Array(buffers.rgb))).toEqual(Array.from(backing.subarray(2)))
  })

  it('stores a map of one pixel', () => {
    const one = makeMap({
      width: 1,
      height: 1,
      depth: Float32Array.of(12.5),
      cost: Float32Array.of(2),
      rgb: Uint8Array.of(1, 2, 3),
      normals: Float32Array.of(0, 0, -1),
    })
    const back = roundTrip(one)
    expect(Array.from(back.depth)).toEqual([12.5])
    expect(back.cost[0]).toBeCloseTo(2.005, 6)
    expect(Array.from(back.rgb)).toEqual([1, 2, 3])
  })
})

describe('stored depth', () => {
  // Flat ground seen from above (from a power of two, where a Float32 is coarsest), an
  // ordinary photo, a range with a horizon in it, and one from the nearest depth that is
  // searched.
  it.each([
    [64, 64],
    [100, 100],
    [99.99, 100.01],
    [40, 170],
    [1, 1e6],
    [1e-4, 1e4],
  ])('reads every code as its own depth, which encodes to it, range %f to %f', (near, far) => {
    const head = serializeDepthMap(makeMap({ depth: Float32Array.of(near, far, 0, 0, 0, 0) })).buffers.depth
    const range = storedRange(head)
    const all = new Uint8Array(8 + 2 * 65536)
    all.set(new Uint8Array(head, 0, 8))
    codesOf(all).forEach((_, i, codes) => (codes[i] = i))
    const depth = decodePlane('depth', all)
    expect(depth[0]).toBe(0)
    expect(depth[1]).toBe(range[1]) // code 1: the far end
    expect(depth[65535]).toBe(range[0])
    const again = codesOf(encodeDepth(depth, range))
    let changed = 0,
      rising = 0
    for (let c = 0; c < 65536; c++) {
      if (again[c] !== c) changed++
      if (c > 1 && depth[c] > depth[c - 1]) rising++
    }
    expect(changed).toBe(0)
    expect(rising).toBe(0) // a higher code is never farther
  })

  // The scene of a map, and the depth of a few wrong pixels beside it.
  it.each([
    ['an aerial map', 40, 170, 40, 0.002],
    ['a close scene with a few wrong pixels at 2 cm', 5, 15, 0.02, 0.001],
  ])('keeps every depth within half a step of the logarithm: %s', (_, near, far, stray, metres) => {
    const depth = Float32Array.from({ length: 5000 }, (_, i) => (i < 3 ? stray : near + (i * (far - near)) / 4999))
    const back = decodePlane('depth', encodeDepth(depth))
    const step = Math.log(far / stray) / 65534
    let worst = 0,
      worstMetres = 0
    for (let i = 0; i < depth.length; i++) {
      worst = Math.max(worst, Math.abs(Math.log(back[i] / depth[i])))
      worstMetres = Math.max(worstMetres, Math.abs(back[i] - depth[i]))
    }
    expect(worst).toBeLessThan(0.51 * step + 1e-7)
    expect(worstMetres).toBeLessThan(metres)
  })

  it('reads no value where there was none, and a plane without any depth', () => {
    const back = decodePlane('depth', encodeDepth(Float32Array.of(0, -3, NaN, 7)))
    expect(Array.from(back)).toEqual([0, 0, 0, 7])
    const empty = encodeDepth(new Float32Array(4))
    expect(storedRange(empty.buffer)).toEqual([0, 0])
    expect(Array.from(decodePlane('depth', empty))).toEqual([0, 0, 0, 0])
  })

  it('refuses a depth outside the range instead of clipping it', () => {
    expect(() => encodeDepth(Float32Array.of(10, 20, 30), [10, 25])).toThrow(/outside/)
    expect(() => encodeDepth(Float32Array.of(9.999, 20), [10, 25])).toThrow(/outside/)
    expect(() => encodeDepth(Float32Array.of(20, Infinity))).toThrow(RangeError)
    expect(() => encodeDepth(Float32Array.of(10, 25), [10, 25])).not.toThrow()
  })
})

describe('stored cost', () => {
  it('decides each gate at a multiple of 0.01 as the cost itself does', () => {
    const cost = Float32Array.from({ length: 4001 }, (_, i) => i / 2000)
    const back = decodePlane('cost', serializeDepthMap(planeOf(cost)).buffers.cost)
    for (const gate of [0.1, 0.79, 0.8, 0.9, 1.99]) {
      let other = 0
      // A cost exactly on a gate (0.5, 1, …) is the one value a step cannot keep.
      for (let i = 0; i < cost.length; i++) if (cost[i] !== gate && back[i] > gate !== cost[i] > gate) other++
      expect(other).toBe(0)
    }
  })

  it('saturates past every gate, a cost that is no number too', () => {
    const back = decodePlane('cost', serializeDepthMap(planeOf(Float32Array.of(0, 2.6, 7, NaN))).buffers.cost)
    expect(back[0]).toBeCloseTo(0.005, 6)
    for (const i of [1, 2, 3]) expect(back[i]).toBeCloseTo(2.555, 6)
  })

  it('keeps the mark of a filled pixel apart from every matched cost', () => {
    // Every matched cost, 0 to 2, and the mark.
    const cost = Float32Array.from({ length: 4002 }, (_, i) => (i <= 4000 ? i / 2000 : FILLED_COST))
    cost[1500] += 2 ** -24 // a matched 0.75, as the depth run keeps it apart
    const back = decodePlane('cost', serializeDepthMap(planeOf(cost)).buffers.cost)
    expect(back.indexOf(FILLED_COST)).toBe(4001)
  })
})

describe('stored normals', () => {
  const unit = (v) => v.map((x) => x / Math.hypot(...v))
  const angle = (a, b) => (Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * 180) / Math.PI
  // The poles, the axes and the folds of the octahedron, then directions all over.
  const poles = [
    [0, 0, 1],
    [0, 0, -1],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
  ]
  const dirs = [...poles, unit([1, 1, 0]), unit([1e-4, -1e-4, -1])]
  let s = 7
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32) * 2 - 1
  while (dirs.length < 20000) dirs.push(unit([rnd(), rnd(), rnd()]))

  it('keeps every direction within 0.1° in 3 bytes, the poles and axes exactly', () => {
    const stored = encodeNormals(Float32Array.from(dirs.flat()))
    expect(stored.byteLength).toBe(3 * dirs.length)
    const oct = decodePlane('nrm', stored)
    const out = [0, 0, 0]
    let worst = 0
    dirs.forEach((d, i) => (worst = Math.max(worst, angle(normalAt(oct, i, out), d))))
    expect(worst).toBeLessThan(0.1)
    poles.forEach((d, i) => expect(normalAt(oct, i, out).map((x) => Math.round(x * 1e6) / 1e6)).toEqual(d))
    // Written again from what was read, the bytes are the same.
    expect(Array.from(encodeNormals(oct))).toEqual(Array.from(stored))
  })

  it('reads a pixel without a normal as a unit vector', () => {
    const oct = decodePlane('nrm', encodeNormals(new Float32Array([0, 0, 0, NaN, 0, 0])))
    expect(normalAt(oct, 0, [0, 0, 0])).toEqual([0, 0, 1])
    expect(normalAt(oct, 1, [0, 0, 0]).every(Number.isFinite)).toBe(true)
  })
})

describe('buildDepthIndex', () => {
  it('stamps the sparse cloud identity and lists map metadata', () => {
    const cloud = { id: 'cloud-1', createdAt: 1000 }
    const index = buildDepthIndex([makeMap(), makeMap({ uuid: 'img-b' })], {
      sparseCloud: cloud,
      settings: { quality: 'high' },
    })
    expect(index.version).toBe(3)
    expect(index.sparseCloudId).toBe('cloud-1')
    expect(index.sparseCreatedAt).toBe(1000)
    expect(index.settings).toEqual({ quality: 'high' })
    expect(index.maps.map((m) => m.uuid)).toEqual(['img-a', 'img-b'])
    expect(index.maps[0].hasNormals).toBe(true)
    // coverage fields: all six depths are > 0, spanning 0.5..5.5.
    expect(index.maps[0].validPx).toBe(6)
    expect(index.maps[0].depthMin).toBeCloseTo(0.5, 6)
    expect(index.maps[0].depthMax).toBeCloseTo(5.5, 6)
    // v3 median: sorted [0.5,1.5,2.5,3.5,4.5,5.5], upper-middle = 3.5.
    expect(index.maps[0].depthMedian).toBeCloseTo(3.5, 6)
  })
})

describe('isDepthIndexStale', () => {
  const cloud = { id: 'cloud-1', createdAt: 1000 }
  const index = buildDepthIndex([makeMap()], { sparseCloud: cloud })

  it('accepts maps matching the current sparse cloud', () => {
    expect(isDepthIndexStale(index, { id: 'cloud-1', createdAt: 1000 })).toBe(false)
  })

  it('rejects maps from a re-run that kept the cloud id', () => {
    // upsertSparseCloud carries the previous id forward but refreshes createdAt,
    // so createdAt is the part that actually detects a rebuild.
    expect(isDepthIndexStale(index, { id: 'cloud-1', createdAt: 2000 })).toBe(true)
  })

  it('rejects maps from a different cloud, or with no cloud at all', () => {
    expect(isDepthIndexStale(index, { id: 'cloud-2', createdAt: 1000 })).toBe(true)
    expect(isDepthIndexStale(index, null)).toBe(true)
  })

  it('rejects an unstamped index rather than trusting it', () => {
    expect(isDepthIndexStale({ maps: [makeMap()] }, cloud)).toBe(true)
  })

  it('treats an empty/absent index as not stale (nothing to discard)', () => {
    expect(isDepthIndexStale(null, cloud)).toBe(false)
    expect(isDepthIndexStale({ maps: [] }, cloud)).toBe(false)
  })
})

describe('depthMapBytes', () => {
  // 6 px: depth 8 + 12, cost 6, colour 18, and normals 18 where the run made them.
  it.each([
    [{}, 62],
    [{ normals: null }, 44],
  ])('sums the stored planes from metadata alone: %j', (overrides, bytes) => {
    const index = buildDepthIndex([makeMap(overrides)], { sparseCloud: { id: 'c', createdAt: 1 } })
    expect(depthMapBytes(index.maps)).toBe(bytes)
  })
})

describe('depthCoverage', () => {
  it('gives the count, span and median the boxed sort gave', () => {
    let st = 6
    const r = () => (st = (Math.imul(st, 1103515245) + 12345) >>> 0) / 2 ** 32
    for (const n of [1, 2, 7, 1000, 4097]) {
      const depth = Float32Array.from({ length: n }, (_, i) => (i % 5 === 0 ? 0 : i % 11 === 0 ? NaN : 1 + r() * 9))
      const vals = [...depth].filter((d) => d > 0).sort((a, b) => a - b)
      expect(depthCoverage(depth)).toEqual(
        vals.length
          ? { validPx: vals.length, depthMin: vals[0], depthMax: vals.at(-1), depthMedian: vals[vals.length >> 1] }
          : { validPx: 0, depthMin: null, depthMax: null, depthMedian: null },
      )
    }
  })

  // The median is selected from the float's bits in two histograms: depths that share
  // the high half of their bits, ties, other signs and an offset or shared view must all
  // give the sorted array's (n >> 1)-th value.
  it('selects the exact median wherever the depths fall in the histograms', () => {
    let st = 11
    const r = () => (st = (Math.imul(st, 1103515245) + 12345) >>> 0) / 2 ** 32
    const median = (a) => [...a].filter((d) => d > 0).sort((x, y) => x - y)[[...a].filter((d) => d > 0).length >> 1]
    const sets = [
      Float32Array.from({ length: 5000 }, () => 2.18 + r() * 0.03), // one high bin
      Float32Array.from({ length: 5000 }, (_, i) => [3, 3, 3, 5][i % 4]), // ties
      Float32Array.from({ length: 5000 }, () => (r() < 0.3 ? -r() : 10 ** (r() * 12 - 6))), // negatives, every scale
      Float32Array.from({ length: 6 }, (_, i) => [0, -1, 7, Infinity, 2, 2][i]),
    ]
    for (const depth of sets) expect(depthCoverage(depth).depthMedian).toBe(median(depth))
    const backing = Float32Array.from({ length: 4001 }, () => 1 + r())
    const view = backing.subarray(7, 3000)
    expect(depthCoverage(view).depthMedian).toBe(median(view))
    const shared = new Float32Array(new SharedArrayBuffer(view.byteLength))
    shared.set(view)
    expect(depthCoverage(shared)).toEqual(depthCoverage(view))
  })
})
