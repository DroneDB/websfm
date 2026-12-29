import { ledger, pageHeld } from '../memory.js'
import { describe, it, expect, vi } from 'vitest'
import { markRaw, nextTick, ref, toRaw } from 'vue'

const editCalls = []
// Classify Points over the pool: each step runs in place; `fail` says what one throws.
const classify = { steps: [], fail: null }
// The cloud edits run in place, where a test asks for the worker's own results.
const worker = { ops: null }
// The survey constraints each bundle adjustment got, and a solve that changes nothing.
const adjustCalls = []
let adjustFailure = null
const solve = (packed, constraints) => {
  if (adjustFailure) throw adjustFailure
  adjustCalls.push(constraints)
  return { ...packed.result, removed: 0, costBefore: 1, costAfter: 1, constraints: {} }
}
// What a step reserves in the ledger.
const reserved = []
vi.mock('../memory.js', async (original) => {
  const memory = await original()
  return { ...memory, reserveFor: (entry) => (reserved.push(entry), memory.reserveFor(entry)) }
})
vi.mock('../../workers/computeClient.js', () => ({
  editCloud: async (input, on) => {
    editCalls.push({ ...input, worker: on?.worker })
    if (worker.ops) return (await worker.ops.editCloud([input], { emit: () => {} })).result
    const src = input.clouds[0]
    return {
      // (a slab's "normals" are its positions, so a test sees where each one went)
      cloud: {
        count: src.count,
        pos: src.pos,
        ...(input.mode === 'part-normals' && { nrm: src.pos }),
        ...(input.mode === 'classify-ground' && {
          attributes: {
            classification: new Uint8Array(src.count).fill(2),
            heightAboveGround: new Float32Array(src.count),
          },
        }),
      },
      extra: {
        rms: 0,
        transform: {
          scale: 1,
          R: [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
          t: [1, 2, 3],
        },
      },
    }
  },
  refineSparse: async (packed, _settings, constraints) => solve({ result: packed }, constraints),
  optimizeSparse: async (packed, settings, constraints) => {
    optimizeSettings.push(settings)
    return { ...solve({ result: packed }, constraints), ...optimizeAnswer }
  },
  anchorSparse: async (packed, constraints) => solve({ result: packed }, constraints),
  classifyStep: async ({ step, input }, on) => {
    classify.steps.push({ step, worker: on.worker, input })
    const err = classify.fail?.(step)
    if (err) throw err
    return CLASSIFY_STEPS[step](input, on)
  },
  POOL_SIZE: 3,
  releaseIdleWorkers: () => true,
  throwIfCancelled: () => {},
  isAbort: (err) => err?.name === 'AbortError',
}))
const optimizeSettings = []
let optimizeAnswer = {}
const { createCloudEdits } = await import('./cloudEdits.js')
const { render } = await import('../../core/i18n/index.js')
const { SparsePoints } = await import('../../core/sfm/sparsePoints.js')
const { CLASSIFY_STEPS } = await import('../../core/products/classifyTiled.js')
const { makeCloudOps } = await import('../../workers/ops/cloud.js')
const { createCloudList } = await import('./cloudList.js')
const { serializeCloud, deserializeCloud } = await import('./cloudSerde.js')
const { createSavedCloudFiles, shareLoadedBuffers } = await import('./savedCloudFiles.js')
const { heldArrays } = await import('../../core/memLedger.js')

describe('replaceDerivedCloud', () => {
  it('keeps the identity but not the octree of the old points', () => {
    const old = {
      id: 'd1',
      name: 'Mine',
      kind: 'dense',
      derived: true,
      createdAt: 1,
      count: 2,
      style: { field: 'elevation' },
      pos: new Float32Array(6),
      attributes: { classification: new Uint8Array(2) },
      lod: { dataFile: 'd1-a.lod', hierarchyFile: 'd1-a.hier', points: 2, cloudCreatedAt: 1 },
    }
    const clouds = ref([old])
    const { replaceDerivedCloud } = createCloudEdits({ clouds, selectedCloudId: ref(null) })
    const flat = { count: 2, pos: new Float32Array(6), attributes: { classification: Uint8Array.from([2, 6]) } }
    const next = replaceDerivedCloud(old, flat)
    expect(next.id).toBe('d1')
    expect(next.style).toEqual({ field: 'elevation' })
    expect('lod' in next).toBe(false)
    expect(next.createdAt).not.toBe(1)
    expect(next.col).toBe(null) // a colourless result (markRaw(null) would throw)
    expect(clouds.value[0]).toStrictEqual(next)
  })
})

describe('Estimate normals of a large cloud', () => {
  // Where two slabs meet is in the result, so the pool (three workers here) must not decide it.
  it('takes as many slabs as the points ask for, on the workers there are', async () => {
    const count = 1_700_000 // five slabs of 400,000 at most
    const pos = Float32Array.from({ length: 3 * count }, (_, i) => (i % 3 ? 0 : (i * 7) % 1000) + i / 1e4)
    const clouds = ref([markRaw({ id: 'd', name: 'Dense', kind: 'dense', count, pos })])
    const { editClouds } = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: vi.fn(),
      makeCloudId: () => 'new',
      save: async () => {},
    })
    editCalls.length = 0
    const cloud = await editClouds({ mode: 'normals', sourceIds: ['d'], settings: {} })
    expect(editCalls.map((c) => c.mode)).toEqual(Array(5).fill('part-normals'))
    expect(new Set(editCalls.map((c) => c.worker))).toEqual(new Set([0, 1, 2]))
    expect(Buffer.compare(Buffer.from(cloud.nrm.buffer), Buffer.from(pos.buffer))).toBe(0)
  })
})

describe('Classify Points of a cloud too large for one worker', () => {
  // 40 × 40 m of ground with a roof 6 m up, already classified once.
  function setup() {
    const xyz = []
    for (let x = 0; x <= 40; x += 0.5)
      for (let y = 0; y <= 40; y += 0.5) xyz.push(x, y, x > 14 && x < 26 && y > 14 && y < 26 ? 6 : 0)
    const count = xyz.length / 3
    const source = markRaw({
      id: 'd',
      name: 'Dense',
      kind: 'dense',
      count,
      visible: true,
      pos: Float32Array.from(xyz),
      nrm: new Float32Array(3 * count),
      attributes: { classification: new Uint8Array(count).fill(5), intensity: new Uint16Array(count) },
    })
    const clouds = ref([source])
    const reconStatus = ref('idle')
    const log = vi.fn()
    let made = 0
    const edits = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus,
      log,
      makeCloudId: () => (made++ ? `new${made}` : 'new'),
      save: async () => {},
    })
    const { editClouds } = edits
    // A budget so small that one worker's share of it does not hold these points, though
    // three hold a tile each.
    const settings = { aboveGround: { buildings: true }, extent: 'all', memBudgetBytes: 2_880_000 }
    const run = (more) =>
      editClouds({
        mode: 'classify-ground',
        sourceIds: ['d'],
        settings: { ...settings, ...more },
        style: { field: 'attribute:classification' },
      })
    classify.steps = []
    classify.fail = null
    editCalls.length = 0
    return { source, clouds, reconStatus, log, run, edits }
  }

  it('deletes, undoes, classifies again, saves and removes a cloud that shares arrays with its source', async () => {
    const { source, clouds, run, edits } = setup()
    source.col = new Uint8Array(3 * source.count).fill(7)
    const mine = () => [source.pos, source.col, source.nrm, source.attributes.classification]
    const before = mine().map((a) => a.slice())
    worker.ops = makeCloudOps()
    try {
      const classified = await run({ split: false })
      expect(classified.pos).toBe(source.pos)
      // Delete every second point: the classified cloud gets arrays of its own.
      const mask = Uint8Array.from({ length: source.count }, (_, i) => i % 2)
      const thinned = await edits.editClouds({
        mode: 'mask',
        sourceIds: [classified.id],
        settings: { mask, drawnOn: classified.pos, keepSelected: true },
      })
      expect(thinned.count).toBe(mask.filter(Boolean).length)
      expect(mine()).toEqual(before)
      const restored = await edits.undoCloudEdit()
      expect([restored.count, restored.pos, restored.col]).toEqual([source.count, source.pos, source.col])
      const again = await edits.editClouds({
        mode: 'classify-ground',
        sourceIds: [restored.id],
        settings: { split: false, extent: 'all' },
      })
      expect([again.pos, again.col, again.nrm]).toEqual([source.pos, source.col, source.nrm])
      expect(again.attributes.classification).not.toBe(restored.attributes.classification)
      expect(mine()).toEqual(before)

      // Saved: the second cloud writes no array the first one wrote, and read back the two
      // hold the shared ones once.
      const saved = createSavedCloudFiles()
      const names = { pos: { name: 'd.pos' }, col: { name: 'd.col' }, nrm: { name: 'd.nrm' } }
      saved.remember(source, 'p', names)
      const shared = saved.shared(again, 'p')
      expect(shared).toEqual(names)
      const first = serializeCloud(source)
      const second = serializeCloud(again, { shared })
      expect([second.buffers.pos, second.buffers.col, second.buffers.nrm]).toEqual([null, null, null])
      const read = [first, second].map((doc) => ({ ...doc, savedFiles: names, buffers: { ...doc.buffers } }))
      for (const k of Object.keys(names)) read[1].buffers[k] = first.buffers[k].slice(0)
      shareLoadedBuffers(read)
      const [a, b] = read.map((doc) => deserializeCloud(doc, () => doc.id))
      const points = 3 * source.count * (4 + 1 + 4)
      expect(heldArrays([a, b]).bytes).toBe(points)

      // Removing the source leaves the other cloud whole, and it is written in full.
      const list = createCloudList({
        clouds,
        log: vi.fn(),
        save: vi.fn(),
        selectedCloudId: ref(null),
        mainProductIds: ref({}),
        mainSparseId: ref(null),
      })
      expect(list.removeCloud('d')).toBe(true)
      const left = clouds.value.find((c) => c.id === again.id)
      expect([left.pos, left.col, left.nrm]).toEqual([before[0], before[1], before[2]])
      expect(serializeCloud(left).buffers.pos.byteLength).toBe(before[0].byteLength)
    } finally {
      worker.ops = null
    }
  })

  it.each([
    ['the colours too, for the classes above the ground', { buildings: true }, true],
    ['no colours for the ground alone', null, false],
  ])('sends one worker what it reads: %s', async (_, aboveGround, coloured) => {
    const { source, log, run } = setup()
    source.col = new Uint8Array(3 * source.count)
    reserved.length = 0
    const cloud = await run({ split: false, aboveGround })
    const [{ clouds: sent }] = editCalls
    expect(!!sent[0].col).toBe(coloured)
    expect([sent[0].nrm, sent[0].attributes]).toEqual([null, {}])
    // What one worker holds, its copy as large as what was sent.
    const bytes = sent[0].pos.byteLength + (sent[0].col?.byteLength ?? 0) + (110 - 27) * source.count
    expect(reserved).toEqual([{ step: 'classify', bytes }])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('existing classification'), 'warn', 'Products')
    expect([cloud.pos, cloud.col, cloud.nrm]).toEqual([source.pos, source.col, source.nrm])
    expect(cloud.attributes.intensity).toBe(source.attributes.intensity)
    expect(cloud.attributes.classification.every((c) => c === 2)).toBe(true)
    expect(source.attributes.classification.every((c) => c === 5)).toBe(true)
  })

  it("adds the classes to the source's own points, and leaves the source's classes", async () => {
    const { source, clouds, reconStatus, run } = setup()
    const cloud = await run()
    expect(editCalls).toEqual([])
    expect(new Set(classify.steps.map((s) => s.worker)).size).toBe(3)
    // Every worker reads and writes the same memory: nothing is copied to it.
    for (const { input } of classify.steps) expect(input.cloud.pos.buffer).toBeInstanceOf(SharedArrayBuffer)
    expect(clouds.value).toHaveLength(2)
    expect(cloud).toMatchObject({ id: 'new', derived: true, classifiedBy: { ground: true, buildings: true } })
    expect(cloud.style).toEqual({ field: 'attribute:classification' })
    expect(cloud.pos).toBe(source.pos)
    expect(cloud.nrm).toBe(source.nrm)
    expect(cloud.attributes.intensity).toBe(source.attributes.intensity)
    const classes = cloud.attributes.classification
    expect([classes.filter((c) => c === 6).length, classes.filter((c) => c === 2).length]).toEqual([23 * 23, 6032])
    expect(cloud.attributes.heightAboveGround).toHaveLength(source.count)
    expect(source.attributes.classification.every((c) => c === 5)).toBe(true)
    expect(source.visible).toBe(false)
    expect(reconStatus.value).toBe('done')
  })

  it.each([
    ['a failure', new Error('Array buffer allocation failed'), 'error', 'error'],
    ['a Cancel', Object.assign(new Error('cancelled'), { name: 'AbortError' }), 'idle', 'info'],
  ])('keeps the cloud and its classes as they were after %s', async (_, err, status, level) => {
    const { source, clouds, reconStatus, log, run } = setup()
    classify.fail = (step) => (step === 'classes' ? err : null)
    expect(await run()).toBeNull()
    expect(clouds.value).toHaveLength(1)
    expect(source.attributes.classification.every((c) => c === 5)).toBe(true)
    expect(source.visible).toBe(true)
    expect(reconStatus.value).toBe(status)
    expect(log.mock.calls.at(-1)[1]).toBe(level)
  })

  it('stays with one worker for a cloud that fits it', async () => {
    const { run } = setup()
    await run({ memBudgetBytes: 2 ** 33 })
    expect(classify.steps).toEqual([])
    expect(editCalls).toHaveLength(1)
  })
})

describe('an alignment against a streamed reference', () => {
  it('reads the reference around the source, and aligns to that', async () => {
    const source = { id: 's', name: 'Dense', kind: 'dense', count: 2, pos: Float32Array.from([0, 0, 0, 10, 20, 5]) }
    const survey = { id: 'r', name: 'LiDAR', kind: 'dense', count: 9e7, pos: null, lod: { points: 9e7 } }
    const clouds = ref([source, survey])
    const asked = []
    const extractCloudPoints = async (cloud, opts) => {
      asked.push({ cloud, opts })
      return {
        cloud: { count: 3, pos: Float64Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0]), col: null, attributes: {} },
        plan: { complete: true, spacing: 0.1 },
      }
    }
    const logs = []
    const { editClouds } = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: (m, l) => logs.push([m, l]),
      makeCloudId: () => 'new',
      save: async () => {},
      extractCloudPoints,
    })
    editCalls.length = 0
    await editClouds({ mode: 'icp', sourceIds: ['s', 'r'], settings: { maxDistance: 2 } })
    // The box: the source's extent grown by the search radius.
    expect(asked[0].cloud.id).toBe(survey.id)
    expect(asked[0].opts.box).toEqual({ min: [-2, -2, -2], max: [12, 22, 7] })
    expect(editCalls[0].clouds[1].count).toBe(3)
    expect(logs.some(([m]) => /read 3 points of the streamed reference "LiDAR"/.test(m))).toBe(true)
  })
})

describe('an alignment of a streamed source', () => {
  it('aligns a sample of it, then moves every point by the streamed Transform', async () => {
    const survey = {
      id: 's',
      name: 'LiDAR',
      kind: 'dense',
      count: 9e7,
      pos: null,
      lod: { points: 9e7, bounds: { min: [0, 0, 0], max: [900, 1000, 50] } },
    }
    const target = { id: 'r', name: 'Dense', kind: 'dense', count: 2, pos: Float32Array.from([0, 0, 0, 10, 20, 5]) }
    const clouds = ref([survey, target])
    const asked = []
    const extractCloudPoints = async (cloud, opts) => {
      asked.push({ cloud, opts })
      return {
        cloud: { count: 3, pos: Float64Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0]), col: null, attributes: {} },
        plan: { complete: false, spacing: 0.5 },
      }
    }
    const streamedEdits = []
    const editStreamedCloud = async (source, { added, ...edit }) => {
      streamedEdits.push({ source, edit })
      added()
      return { id: 'moved', name: edit.name, kind: 'dense', count: source.count, pos: null, lod: {} }
    }
    const logs = []
    const { editClouds } = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: (m, l) => logs.push([m, l]),
      makeCloudId: () => 'new',
      save: async () => {},
      extractCloudPoints,
      editStreamedCloud,
    })
    editCalls.length = 0
    const out = await editClouds({ mode: 'icp', sourceIds: ['s', 'r'], settings: { maxDistance: 0 }, name: 'aligned' })
    expect(asked[0].cloud.id).toBe('s')
    expect(asked[0].opts.maxPoints).toBe(2_000_000)
    // The sample is aligned, with the whole cloud's automatic radius (10× its spacing).
    expect(editCalls[0].clouds[0].count).toBe(3)
    expect(editCalls[0].settings.maxDistance).toBeCloseTo(10 * Math.cbrt((900 * 1000 * 50) / 9e7))
    expect(streamedEdits[0].source.id).toBe('s')
    expect(streamedEdits[0].edit).toEqual({
      mode: 'transform',
      settings: {
        transform: {
          scale: 1,
          R: [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
          t: [1, 2, 3],
        },
      },
      name: 'aligned',
    })
    expect(out.id).toBe('moved')
    expect(clouds.value[0].visible).toBe(false)
  })
})

describe('undo and redo of point edits', () => {
  const labels = (h) => ({ undo: h.undo && render(h.undo), redo: h.redo && render(h.redo) })
  const setup = (cloud) => {
    const clouds = ref([cloud])
    const logs = []
    let saves = 0
    const edits = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: (m, l, s, o) => logs.push([m, l, o?.command ?? null]),
      makeCloudId: () => 'copy',
      save: async () => void saves++,
    })
    return { clouds, logs, edits, saves: () => saves }
  }
  // Every point selected, as drawn on the cloud's own arrays.
  const mask = (cloud) => ({ mask: new Uint8Array(cloud.count).fill(1), drawnOn: cloud.pos, keepSelected: false })

  it('puts a working copy’s points back, and the edit again', async () => {
    const pos = Float32Array.from([0, 0, 0, 1, 1, 1])
    const { clouds, logs, edits } = setup({ id: 'd', name: 'Mine', kind: 'dense', derived: true, count: 2, pos })
    await edits.editClouds({ mode: 'mask', sourceIds: ['d'], settings: mask(clouds.value[0]) })
    const edited = clouds.value[0].pos
    expect(edited).not.toBe(pos)
    expect(labels(edits.cloudHistory.value)).toEqual({ undo: 'delete the selected points', redo: null })

    await edits.undoCloudEdit()
    expect(clouds.value).toHaveLength(1)
    expect(clouds.value[0].pos).toBe(pos)
    expect(labels(edits.cloudHistory.value)).toEqual({ undo: null, redo: 'delete the selected points' })
    // What only the history holds counts as the project's: the edited points now, and
    // nothing twice when the cloud and a step share an array.
    pageHeld()
    expect(ledger.get('page:history').bytes).toBe(edited.byteLength)
    clouds.value = [...clouds.value, { id: 'e', kind: 'dense', count: 0, pos: edited }]
    pageHeld()
    expect(ledger.get('page:history').bytes).toBe(0)
    clouds.value = clouds.value.slice(0, 1)
    expect(logs.at(-1)).toEqual([expect.stringMatching(/^Undid: delete the selected points/), 'info', 'cloud undo'])

    await edits.redoCloudEdit()
    expect(clouds.value[0].pos).toBe(edited)
    expect(labels(edits.cloudHistory.value)).toEqual({ undo: 'delete the selected points', redo: null })
  })

  it('removes the copy a first edit made and shows the source, and brings the copy back', async () => {
    const source = { id: 'c', name: 'Dense', kind: 'dense', count: 2, pos: new Float32Array(6), visible: true }
    const { clouds, edits } = setup(source)
    await edits.editClouds({ mode: 'mask', sourceIds: ['c'], settings: mask(source) })
    expect(clouds.value.map((c) => [c.id, c.visible !== false])).toEqual([
      ['c', false],
      ['copy', true],
    ])
    await edits.undoCloudEdit()
    expect(clouds.value.map((c) => [c.id, c.visible !== false])).toEqual([['c', true]])
    await edits.redoCloudEdit()
    expect(clouds.value.map((c) => [c.id, c.visible !== false])).toEqual([
      ['c', false],
      ['copy', true],
    ])
  })

  it('waits with undo while an edit runs, which would write over what it put back', async () => {
    const pos = Float32Array.from([0, 0, 0, 1, 1, 1, 2, 2, 2])
    const { clouds, edits } = setup({ id: 'd', name: 'Mine', kind: 'dense', derived: true, count: 3, pos })
    await edits.editClouds({
      mode: 'mask',
      sourceIds: ['d'],
      settings: { mask: Uint8Array.of(1, 0, 0), drawnOn: pos, keepSelected: false },
    })
    const afterA = clouds.value[0].pos
    const running = edits.editClouds({
      mode: 'mask',
      sourceIds: ['d'],
      settings: mask(clouds.value[0]),
    })
    expect(edits.cloudEditsRunning.value).toBe(1)
    const refused = edits.undoCloudEdit()
    expect(clouds.value[0].pos).toBe(afterA)
    expect(labels(edits.cloudHistory.value).undo).toBe('delete the selected points')
    await running
    expect(await refused).toBeNull()
    expect(edits.cloudEditsRunning.value).toBe(0)
    const afterB = clouds.value[0].pos
    expect(afterB).not.toBe(afterA)
    await edits.undoCloudEdit()
    expect(clouds.value[0].pos).toBe(afterA)
  })

  it('has nothing to undo once the cloud is removed', async () => {
    const { clouds, edits } = setup({
      id: 'd',
      name: 'Mine',
      kind: 'dense',
      derived: true,
      count: 2,
      pos: new Float32Array(6),
    })
    await edits.editClouds({ mode: 'mask', sourceIds: ['d'], settings: mask(clouds.value[0]) })
    clouds.value = []
    await Promise.resolve()
    await new Promise((r) => setTimeout(r))
    expect(edits.cloudHistory.value).toEqual({ undo: null, redo: null })
    expect(await edits.undoCloudEdit()).toBeNull()
  })
})

// As cloudLod.js editStreamedCloud: the points go into an octree of their own, of the cloud
// itself where the edit refines it, else of a new derived cloud.
function octreeEdits(clouds, lod) {
  let n = 0
  return async (source, { name, refines, added }) => {
    const id = `e${++n}`
    const points = { createdAt: n, count: 5, pos: null, lod: lod(id) }
    let replaced
    if (refines) {
      const at = clouds.value.findIndex((c) => c.id === source.id)
      replaced = clouds.value[at]
      clouds.value.splice(at, 1, { ...toRaw(replaced), ...points })
    } else clouds.value.push({ id, name, kind: 'dense', derived: true, keptInOctree: true, ...points })
    const cloud = refines ? clouds.value.find((c) => c.id === source.id) : clouds.value.at(-1)
    added?.(cloud, replaced)
    return cloud
  }
}

describe('undo of a streamed cloud’s point edits', () => {
  const lod = (name) => ({ dataFile: `${name}.lod`, hierarchyFile: `${name}.hier`, points: 10 })
  const setup = (first) => {
    const clouds = ref([first])
    const edits = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: () => {},
      save: async () => {},
      editStreamedCloud: octreeEdits(clouds, lod),
    })
    return { clouds, edits }
  }
  const selection = { selection: [{ kind: 'rect' }], keepSelected: false }

  it('puts the replaced cloud back, octree and all, and holds its files meanwhile', async () => {
    const working = { id: 'w', name: 'Mine', kind: 'dense', derived: true, count: 10, pos: null, lod: lod('w') }
    const { clouds, edits } = setup(working)
    await edits.editClouds({ mode: 'mask', sourceIds: ['w'], settings: selection })
    const shown = () => clouds.value.map((c) => [c.id, c.count, c.lod.dataFile])
    expect(shown()).toEqual([['w', 5, 'e1.lod']])
    // The replaced points' files are held for their undo.
    expect(edits.heldLodFiles()).toEqual(['w.lod', 'w.hier'])

    await edits.undoCloudEdit()
    expect(clouds.value).toEqual([working])
    expect(edits.heldLodFiles()).toEqual(['e1.lod', 'e1.hier'])

    await edits.redoCloudEdit()
    expect(shown()).toEqual([['w', 5, 'e1.lod']])
    expect(edits.heldLodFiles()).toEqual(['w.lod', 'w.hier'])
  })

  it.each([
    ['the cloud that is shown', 'e1'],
    ['the source the copy was made from', 'b'],
  ])('has no step left that acts on nothing once %s is removed', async (_, removed) => {
    const big = { id: 'b', name: 'Survey', kind: 'dense', count: 10, pos: null, lod: lod('b'), visible: true }
    const { clouds, edits } = setup(big)
    await edits.editClouds({ mode: 'mask', sourceIds: ['b'], settings: selection })
    await edits.editClouds({ mode: 'mask', sourceIds: ['e1'], settings: selection })
    clouds.value = clouds.value.filter((c) => c.id !== removed)
    await nextTick()
    const before = clouds.value.map((c) => c.id)
    await edits.undoCloudEdit()
    // With the source gone the refinement can still be undone, not the copy itself.
    expect(clouds.value.map((c) => c.id)).toEqual(before)
    await edits.undoCloudEdit()
    expect(clouds.value.map((c) => c.id)).toEqual(before)
    expect(edits.heldLodFiles()).toEqual(removed === 'b' ? ['e2.lod', 'e2.hier'] : [])
  })

  it('removes the copy a first edit made and keeps its octree for redo', async () => {
    const big = { id: 'b', name: 'Survey', kind: 'dense', count: 10, pos: null, lod: lod('b'), visible: true }
    const { clouds, edits } = setup(big)
    await edits.editClouds({ mode: 'mask', sourceIds: ['b'], settings: selection })
    expect(clouds.value.map((c) => [c.id, c.visible !== false])).toEqual([
      ['b', false],
      ['e1', true],
    ])
    await edits.undoCloudEdit()
    expect(clouds.value.map((c) => [c.id, c.visible !== false])).toEqual([['b', true]])
    expect(edits.heldLodFiles()).toEqual(['e1.lod', 'e1.hier'])
    await edits.redoCloudEdit()
    expect(clouds.value.find((c) => c.id === 'e1').lod).toEqual(lod('e1'))
  })
})

// A step holds a cloud as it was when it left the list. A cloud WebSfM made lets its arrays
// go into its octree at any moment (cloudLod.js release), between an edit and its undo too.
describe('undo and redo of clouds that let their arrays go into their octrees', () => {
  const lod = (name) => ({ dataFile: `${name}.lod`, hierarchyFile: `${name}.hier`, points: 2 })
  // What cloudLod.js release leaves of the cloud in the list.
  const letGo = (clouds, id, name) => {
    const cloud = clouds.value.find((c) => c.id === id)
    Object.assign(cloud, { pos: null, col: null, lod: lod(name), keptInOctree: true })
  }
  const setup = () => {
    const first = Float32Array.from([0, 0, 0, 1, 1, 1])
    const clouds = ref([{ id: 'd', name: 'Mine', kind: 'dense', derived: true, count: 2, pos: first }])
    const edits = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: () => {},
      save: async () => {},
      editStreamedCloud: octreeEdits(clouds, lod),
    })
    // What the list shows and what the history holds on disk.
    const now = () => {
      const [{ id, pos, lod }] = clouds.value
      expect(clouds.value).toHaveLength(1)
      return { id, has: pos ?? lod.dataFile, held: edits.heldLodFiles().filter((f) => f.endsWith('.lod')) }
    }
    const mask = () => {
      const [cloud] = clouds.value
      return edits.editClouds({
        mode: 'mask',
        sourceIds: ['d'],
        settings: { mask: new Uint8Array(cloud.count).fill(1), drawnOn: cloud.pos, keepSelected: false },
      })
    }
    const selection = () =>
      edits.editClouds({
        mode: 'mask',
        sourceIds: [clouds.value[0].id],
        settings: { selection: [{ kind: 'rect' }], keepSelected: false },
      })
    return { clouds, edits, first, now, mask, selection }
  }

  it('goes back and forth over edits of its arrays and of its octree', async () => {
    const { clouds, edits, first, now, mask, selection } = setup()
    await mask()
    const second = clouds.value[0].pos
    await mask()
    letGo(clouds, 'd', 'third')
    await selection()
    expect(now()).toEqual({ id: 'd', has: 'e1.lod', held: ['third.lod'] })

    await edits.undoCloudEdit()
    expect(now()).toEqual({ id: 'd', has: 'third.lod', held: ['e1.lod'] })
    await edits.undoCloudEdit()
    expect(now()).toEqual({ id: 'd', has: second, held: ['e1.lod', 'third.lod'] })
    expect(clouds.value[0].keptInOctree).toBeUndefined()
    await edits.undoCloudEdit()
    expect(now()).toEqual({ id: 'd', has: first, held: ['e1.lod', 'third.lod'] })

    await edits.redoCloudEdit()
    expect(now().has).toBe(second)
    await edits.redoCloudEdit()
    expect(now()).toEqual({ id: 'd', has: 'third.lod', held: ['e1.lod'] })
    expect(clouds.value[0].keptInOctree).toBe(true)
    await edits.redoCloudEdit()
    expect(now()).toEqual({ id: 'd', has: 'e1.lod', held: ['third.lod'] })

    // And once more, with what each step now holds.
    await edits.undoCloudEdit()
    await edits.undoCloudEdit()
    expect(now().has).toBe(second)
    await edits.redoCloudEdit()
    expect(now().has).toBe('third.lod')
  })
})

describe('an edit of a cloud kept in its octree', () => {
  const kept = () => ({ id: 'k', name: 'Dense', kind: 'dense', count: 4, pos: null, keptInOctree: true, lod: {} })
  it.each([
    ['of the points selected on the octree edits the octree', 'mask', { selection: [{ kind: 'rect' }] }, false],
    ['of any other kind reads its arrays, and keeps the cloud as it was', 'normals', {}, true],
  ])('%s', async (_, mode, settings, reads) => {
    const clouds = ref([kept()])
    const read = []
    const editStreamedCloud = vi.fn(async () => null)
    const { editClouds } = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: vi.fn(),
      makeCloudId: () => 'new',
      save: async () => {},
      editStreamedCloud,
      withCloudPoints: (list, use) => {
        read.push(...list.map((c) => c.id))
        return use((c) => (list.includes(c) ? { ...c, pos: new Float32Array(12) } : c))
      },
    })
    editCalls.length = 0
    await editClouds({ mode, sourceIds: ['k'], settings })
    expect(read).toEqual(reads ? ['k'] : [])
    expect(editStreamedCloud).toHaveBeenCalledTimes(reads ? 0 : 1)
    expect(editCalls.map((c) => c.clouds[0].pos.length)).toEqual(reads ? [12] : [])
    expect(clouds.value[0].pos).toBeNull()
  })
})

describe('what an adjustment of the sparse model takes from its run', () => {
  const R = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  // Two captures of a two-band camera, detected at half the photo's size.
  const bandPhotos = [0, 1].flatMap((capture) =>
    [1, 2].map((index) => ({
      uuid: `c${capture}b${index}`,
      detectScale: 0.5,
      meta: {
        make: 'MicaSense',
        model: 'RedEdge',
        band: { captureId: `c${capture}`, index, name: `B${index}`, rigRef: 1 },
      },
    })),
  )
  const sameRig = {
    captureOf: { c0b1: 0, c0b2: 0, c1b1: 1, c1b2: 1 },
    offsets: expect.any(Object),
  }
  const setup = ({ summary, imported = false, calibration = null, images = bandPhotos }) => {
    const model = {
      id: 'm',
      kind: 'sparse',
      name: 'Sparse',
      createdAt: 1,
      imported,
      ...(calibration ? { calibration } : {}),
      cameras: new Map(bandPhotos.map((p) => [p.uuid, { R, t: [0, 0, 0], K: { fx: 1, fy: 1, cx: 0, cy: 0 } }])),
      points: SparsePoints.empty(),
    }
    const mainSparseCloud = ref(model)
    const summaryRef = ref(summary)
    const logs = []
    const make = () =>
      createCloudEdits({
        clouds: ref([]),
        selectedCloudId: ref(null),
        reconStatus: ref('done'),
        summary: summaryRef,
        sensors: ref([]),
        healthDirty: ref(0),
        imagesStore: { images },
        projects: { currentProjectId: 'p' },
        mainSparseCloud,
        surveyConstraintInput: async () => ({ gcps: [], cameraPriors: [] }),
        invalidateSparseDependents: async () => {},
        upsertSparseCloud: (cameras, points, extra = {}) =>
          (mainSparseCloud.value = { ...mainSparseCloud.value, ...extra, cameras, points }),
        save: async () => true,
        log: (m, l) => logs.push([m, l]),
      })
    let edits = make()
    return {
      summary: summaryRef,
      model: mainSparseCloud,
      logs,
      // What a save writes of the summary, read back into a new store.
      reopen: () => {
        summaryRef.value = JSON.parse(JSON.stringify(summaryRef.value))
        edits = make()
      },
      adjust: async (mode, settings) => {
        adjustCalls.length = 0
        await edits.editClouds({ mode, sourceIds: ['m'], settings: { createdAt: 1, ...settings } })
        return adjustCalls[0]
      },
    }
  }
  const run = { nCameras: 4, gates: { detectScaleFactor: 2.5 }, rig: { bands: [], placed: 0 } }
  const adjustments = [
    ['gradual selection', 'sparse', { metric: 'error', threshold: 2 }],
    ['Optimize cameras', 'optimize', { refine: 'f' }],
    ['the solve over merged pieces', 'anchor', {}],
  ]

  it.each(adjustments)('%s keeps the weight and the rig through edits and a reopen', async (_n, mode, settings) => {
    const store = setup({ summary: structuredClone(run) })
    const expected = { detectScaleFactor: 2.5, rig: sameRig }
    expect(await store.adjust(mode, settings)).toMatchObject(expected)
    // Optimize cameras after a first edit reads what that edit left of the summary.
    expect(await store.adjust('optimize', { refine: 'f' })).toMatchObject(expected)
    expect(await store.adjust(mode, settings)).toMatchObject(expected)
    store.reopen()
    expect(await store.adjust(mode, settings)).toMatchObject(expected)
  })

  it.each(adjustments)(
    '%s takes them again from the photos of a project saved without them',
    async (_n, mode, settings) => {
      // What an edit left of the summary in the versions before.
      const store = setup({ summary: { selfCalDistortion: [], fiducialTransforms: [], refraction: [] } })
      const expected = { detectScaleFactor: 2, rig: sameRig }
      expect(await store.adjust(mode, settings)).toMatchObject(expected)
      expect(store.logs.some(([m]) => m.includes('×2.00'))).toBe(true)
      store.reopen()
      expect(await store.adjust('optimize', { refine: 'f' })).toMatchObject(expected)
    },
  )

  // The model's camera groups: one whose focal is held, one of photos without a sensor held
  // alike, one solved without any metadata, one its photos fix.
  const held = { held: true, from: 'format', fx: 1000 }
  const open = { held: false, from: 'none', fx: 900 }
  it.each([
    ['stay unfixed without control that fixes them', {}, [held, held, { ...open, fx: 1 }, undefined]],
    ['are settled by control that does', { focalFixed: true }, [undefined, undefined, undefined, undefined]],
  ])('the focals the photos do not fix %s in Optimize cameras', async (_n, answer, records) => {
    const sensorIds = ['held', null, 'open', 'fixed']
    const images = bandPhotos.map((p, i) => ({ ...p, sensorId: sensorIds[i] }))
    const groupOf = [{ sensorId: 'held' }, { imageUuid: images[1].uuid }, { sensorId: 'open' }, { sensorId: 'fixed' }]
    const store = setup({
      summary: structuredClone(run),
      images,
      calibration: {
        groups: groupOf.map((g, i) => ({
          ...g,
          ...([held, held, open][i] && { focalUnfixed: [held, held, open][i] }),
        })),
      },
    })
    optimizeSettings.length = 0
    optimizeAnswer = answer
    try {
      await store.adjust('optimize', { refine: 'f' })
    } finally {
      optimizeAnswer = {}
    }
    const uuids = images.map((p) => p.uuid)
    expect(optimizeSettings[0]).toMatchObject({ unfixedFocal: uuids.slice(0, 3), heldFocal: uuids.slice(0, 2) })
    expect(store.model.value.calibration.groups.map((g) => g.focalUnfixed)).toEqual(records)
  })

  it('takes nothing from the photos for an imported model', async () => {
    const store = setup({ summary: null, imported: true })
    const got = await store.adjust('optimize', { refine: 'f' })
    expect(got.detectScaleFactor).toBe(null)
    expect(got.rig).toBeUndefined()
  })

  it.each([
    ['fails', new Error('out of memory')],
    ['is cancelled', Object.assign(new Error('cancelled'), { name: 'AbortError' })],
  ])('an adjustment that %s leaves the model and its summary as they were', async (_n, failure) => {
    const store = setup({ summary: structuredClone(run) })
    const before = store.model.value
    adjustFailure = failure
    try {
      await store.adjust('sparse', { metric: 'error', threshold: 2 })
    } finally {
      adjustFailure = null
    }
    expect(store.model.value).toBe(before)
    expect(store.summary.value).toEqual(run)
  })
})
