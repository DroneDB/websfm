import { describe, it, expect, beforeEach, vi } from 'vitest'
import { GPU_UPLOAD_CHUNK_BYTES } from './upload.js'
import { indexPairs } from '../../core/features/descriptorCache.js'

// A fake WebGPU device that models the FIFO queue and BAR1 staging reclamation:
//   • writeBuffer stages `size` bytes into `liveStaging`;
//   • submit([]) while no compute pass is running immediately finishes DMA and frees
//     liveStaging (an idle queue);
//   • submit([cmd]) with a compute pass keeps the pass and any later writeBuffer staging
//     pinned until the caller advances the GPU clock (`stepGpu()`), matching how wgpu
//     holds staging buffers behind an in-flight compute dispatch.
function createFakeDevice() {
  const queueWork = [] // pending compute batches, each with release callbacks
  let liveStaging = 0
  let peakStaging = 0
  let waitCalls = 0
  let destroyed = 0
  const errors = [] // what the next error scopes answer, in order

  const bumpStaging = (n) => {
    liveStaging += n
    if (liveStaging > peakStaging) peakStaging = liveStaging
  }

  const device = {
    limits: {
      maxBufferSize: 2 ** 31 - 4,
      maxStorageBufferBindingSize: 2 ** 31 - 4,
      maxComputeWorkgroupStorageSize: 32768,
      maxComputeWorkgroupsPerDimension: 65535,
    },
    createShaderModule: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
    pushErrorScope: () => {},
    popErrorScope: async () => errors.shift() ?? null,
    report: (...next) => errors.push(...next),
    createBuffer: ({ size }) => {
      const backing = new ArrayBuffer(size)
      return {
        size,
        destroy: () => {
          destroyed++
        },
        mapAsync: () =>
          new Promise((resolve) => {
            if (!queueWork.length) resolve()
            else queueWork[queueWork.length - 1].waiters.push(resolve)
          }),
        getMappedRange: () => backing,
        unmap: () => {},
      }
    },
    createCommandEncoder: () => {
      let hasCompute = false
      return {
        beginComputePass: () => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {
            hasCompute = true
          },
          end: () => {},
        }),
        copyBufferToBuffer: () => {},
        finish: () => ({ hasCompute }),
      }
    },
    queue: {
      writeBuffer: (_buf, _off, data, dataOff = 0, size) => {
        const len = size ?? data.byteLength - dataOff
        bumpStaging(len)
      },
      submit: (cmds) => {
        const hasCompute = cmds.some((c) => c?.hasCompute)
        if (hasCompute) {
          queueWork.push({ waiters: [] })
        } else if (queueWork.length === 0) {
          // Idle queue: DMA finishes before the next upload slice arrives.
          liveStaging = 0
        }
      },
      onSubmittedWorkDone: () => {
        waitCalls++
        if (!queueWork.length) {
          liveStaging = 0
          return Promise.resolve()
        }
        return new Promise((resolve) => {
          queueWork[queueWork.length - 1].waiters.push(resolve)
        })
      },
    },
    // Finish all currently queued GPU work, releasing mapAsync and onSubmittedWorkDone waiters.
    stepGpu: () => {
      const batch = queueWork.splice(0)
      liveStaging = 0
      for (const item of batch) for (const w of item.waiters) w()
    },
    hasPendingGpuWork: () => queueWork.length > 0,
    stats: () => ({ liveStaging, peakStaging, waitCalls, destroyed, inQueue: queueWork.length }),
  }
  return device
}

let fakeDevice
vi.mock('./device.js', () => ({
  ensureDevice: async () => ({ device: fakeDevice, info: { vendor: 'fake' }, isFallback: false }),
  lossDetailSoon: async () => '',
}))

describe('matchGpu BAR1 staging discipline', () => {
  let beginGpuMatchRun, endGpuMatchRun, matchDescriptorsGpu

  beforeEach(async () => {
    vi.stubGlobal('GPUBufferUsage', { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4, UNIFORM: 8, MAP_READ: 16 })
    vi.stubGlobal('GPUMapMode', { READ: 1 })
    fakeDevice = createFakeDevice()
    ;({ beginGpuMatchRun, endGpuMatchRun, matchDescriptorsGpu } = await import('./matchGpu.js'))
  })

  async function pumpUntilDone(promise) {
    let settled = false
    const tracked = promise.finally(() => {
      settled = true
    })
    tracked.catch(() => {}) // the caller takes a rejection from the return, after the pumping
    for (let guard = 0; !settled && guard < 200; guard++) {
      await new Promise((r) => setTimeout(r, 0))
      if (fakeDevice.hasPendingGpuWork()) fakeDevice.stepGpu()
    }
    return tracked
  }

  it('caps live BAR1 staging to one 4 MiB slice across concurrent 25k-keypoint uploads', async () => {
    const init = await beginGpuMatchRun({ runId: 'r-burst', cacheBudgetBytes: 512 * 2 ** 20 })
    expect(init.ok).toBe(true)

    const dim = 128
    const kp = 25_000 // ~12.2 MiB widened float32 per image (> 3× GPU_UPLOAD_CHUNK_BYTES)
    const imgs = Array.from({ length: 6 }, (_, i) => ({
      id: `img-${i}`,
      desc: new Uint8Array(kp * dim),
    }))

    // Pair 0 validates first, leaving img-0 and img-1 cached.
    await pumpUntilDone(
      matchDescriptorsGpu({
        runId: 'r-burst',
        idA: imgs[0].id,
        idB: imgs[1].id,
        descA: imgs[0].desc,
        descB: imgs[1].desc,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
    )

    // After validation opens the gate, 5 concurrent pairs arrive at once on Worker 0,
    // including duplicate resends of img-2 before its upload finishes.
    const burst = Promise.all([
      matchDescriptorsGpu({
        runId: 'r-burst',
        idA: imgs[0].id,
        idB: imgs[2].id,
        descA: null,
        descB: imgs[2].desc,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
      matchDescriptorsGpu({
        runId: 'r-burst',
        idA: imgs[0].id,
        idB: imgs[3].id,
        descA: null,
        descB: imgs[3].desc,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
      matchDescriptorsGpu({
        runId: 'r-burst',
        idA: imgs[1].id,
        idB: imgs[2].id,
        descA: null,
        descB: imgs[2].desc,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
      matchDescriptorsGpu({
        runId: 'r-burst',
        idA: imgs[0].id,
        idB: imgs[4].id,
        descA: null,
        descB: imgs[4].desc,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
      matchDescriptorsGpu({
        runId: 'r-burst',
        idA: imgs[0].id,
        idB: imgs[5].id,
        descA: null,
        descB: imgs[5].desc,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
    ])
    await pumpUntilDone(burst)

    const s = fakeDevice.stats()
    // Peak live staging never exceeds one 4 MiB upload chunk plus small per-pair uniforms.
    expect(s.peakStaging).toBeLessThanOrEqual(GPU_UPLOAD_CHUNK_BYTES + 16 * 1024)
    const runStats = endGpuMatchRun({ runId: 'r-burst' })
    // Each of the 6 images was uploaded once, even though two concurrent calls carried img-2.
    expect(runStats.uploads).toBe(6)
  })

  it('pipelines cached pairs onto the GPU queue without waiting on onSubmittedWorkDone', async () => {
    await beginGpuMatchRun({ runId: 'r-pipe', cacheBudgetBytes: 128 * 2 ** 20 })
    const dim = 128
    const small = new Uint8Array(64 * dim)
    await pumpUntilDone(
      matchDescriptorsGpu({
        runId: 'r-pipe',
        idA: 'a',
        idB: 'b',
        descA: small,
        descB: small,
        dim,
        ratioThreshold: 0.8,
        crossCheck: true,
      }),
    )
    const waitsBefore = fakeDevice.stats().waitCalls

    // Three cached calls fired together must all enqueue on the GPU before the GPU ticks.
    const p1 = matchDescriptorsGpu({
      runId: 'r-pipe',
      idA: 'a',
      idB: 'b',
      descA: null,
      descB: null,
      dim,
      ratioThreshold: 0.8,
      crossCheck: true,
    })
    const p2 = matchDescriptorsGpu({
      runId: 'r-pipe',
      idA: 'b',
      idB: 'a',
      descA: null,
      descB: null,
      dim,
      ratioThreshold: 0.8,
      crossCheck: true,
    })
    const p3 = matchDescriptorsGpu({
      runId: 'r-pipe',
      idA: 'a',
      idB: 'b',
      descA: null,
      descB: null,
      dim,
      ratioThreshold: 0.8,
      crossCheck: false,
    })
    expect(fakeDevice.stats().inQueue).toBe(3)
    expect(fakeDevice.stats().waitCalls).toBe(waitsBefore)
    fakeDevice.stepGpu()
    await Promise.all([p1, p2, p3])
    endGpuMatchRun({ runId: 'r-pipe' })
  })

  it('says with an answer when it had it, and how many full matches of bytes were still to answer', async () => {
    await beginGpuMatchRun({ runId: 'r-wait', cacheBudgetBytes: 128 * 2 ** 20 })
    const desc = new Uint8Array(64 * 128)
    const floats = new Float32Array(64 * 128)
    const send = (idA, idB, d = desc) =>
      matchDescriptorsGpu({ runId: 'r-wait', idA, idB, descA: d, descB: d, dim: 128, ratioThreshold: 0.8 })
    await pumpUntilDone(send('a', 'b'))
    // Sent together: three full matches of bytes, one of floats and one of the gate's samples.
    const calls = [send('a', 'b'), send('c', 'd'), send('e', 'f', floats), send('g@gate8', 'h@gate8'), send('i', 'j')]
    const answers = await pumpUntilDone(Promise.all(calls))
    expect(answers.map((a) => a.waiting)).toEqual([2, 1, 1, 1, 0])
    expect(answers.every((a, k) => !k || a.at >= answers[k - 1].at)).toBe(true)
    endGpuMatchRun({ runId: 'r-wait' })
  })

  it('reports a cache miss without uploading the other side prematurely', async () => {
    await beginGpuMatchRun({ runId: 'r-miss', cacheBudgetBytes: 128 * 2 ** 20 })
    const dim = 128
    const descA = new Uint8Array(100 * dim)
    const res = await matchDescriptorsGpu({
      runId: 'r-miss',
      idA: 'new-a',
      idB: 'evicted-b',
      descA,
      descB: null,
      dim,
      ratioThreshold: 0.8,
      crossCheck: true,
    })
    expect(res).toEqual({ needs: ['evicted-b'] })
    const stats = endGpuMatchRun({ runId: 'r-miss' })
    expect(stats.uploads).toBe(0)
    expect(stats.misses).toBe(1)
  })

  const listOf = (uuids) => indexPairs(uuids.map((pair) => pair.map((uuid) => ({ uuid }))))
  const pairOf = (runId, idA, idB, descA, descB, extra = {}) =>
    pumpUntilDone(
      matchDescriptorsGpu({ runId, idA, idB, descA, descB, dim: 128, ratioThreshold: 0.8, crossCheck: true, ...extra }),
    )

  it('keeps stored bytes as bytes on the GPU, and floats as floats', async () => {
    const bytesPerKeypoint = async (make) => {
      await beginGpuMatchRun({ runId: 'r-size', cacheBudgetBytes: 128 * 2 ** 20 })
      await pairOf('r-size', 'a', 'b', make(), make())
      return endGpuMatchRun({ runId: 'r-size' }).peakBytes / 2000
    }
    expect(await bytesPerKeypoint(() => new Uint8Array(1000 * 128))).toBeLessThanOrEqual(140)
    expect(await bytesPerKeypoint(() => new Float32Array(1000 * 128))).toBe(516)
  })

  it('asks for a cached side again when the other side of the pair needs the other form', async () => {
    await beginGpuMatchRun({ runId: 'r-mixed', cacheBudgetBytes: 128 * 2 ** 20 })
    const bytes = new Uint8Array(100 * 128)
    const floats = new Float32Array(100 * 128)
    await pairOf('r-mixed', 'a', 'b', bytes, bytes)
    expect(await pairOf('r-mixed', 'a', 'old', null, floats)).toEqual({ needs: ['a'] })
    await pairOf('r-mixed', 'a', 'old', bytes, floats)
    // `a` is held as floats now, so with `b` alone it asks for floats of `b`; sent with
    // both, the pair goes as bytes again.
    expect(await pairOf('r-mixed', 'a', 'b', null, null)).toEqual({ needs: ['b'] })
    await pairOf('r-mixed', 'a', 'b', bytes, bytes)
    expect((await pairOf('r-mixed', 'a', 'b', null, null)).nA).toBe(100)
    endGpuMatchRun({ runId: 'r-mixed' })
  })

  it('drops what the pair list uses furthest ahead when the cache is full', async () => {
    // Room for three images (40,000 keypoints are 5.3 MB as bytes, the floor is 16 MiB).
    // At (x, c) it holds x, a, b: a is next used at (y, a), b only at (y, b), so b goes,
    // where least recently used would drop a.
    await beginGpuMatchRun({ runId: 'r-order', cacheBudgetBytes: 0 })
    const image = new Uint8Array(40_000 * 128)
    const order = [
      ['x', 'a'],
      ['x', 'b'],
      ['x', 'c'],
      ['y', 'a'],
      ['y', 'b'],
    ]
    await pairOf('r-order', 'x', 'a', image, image, { order: listOf(order) })
    await pairOf('r-order', 'x', 'b', null, image)
    await pairOf('r-order', 'x', 'c', null, image)
    expect(await pairOf('r-order', 'x', 'a', null, null)).not.toHaveProperty('needs')
    expect(await pairOf('r-order', 'x', 'b', null, null)).toEqual({ needs: ['b'] })
    expect(endGpuMatchRun({ runId: 'r-order' }).evictions).toBe(1)
  })

  it('drops samples that no pair needs before a full set that one does', async () => {
    // The floor of 16 MiB holds both 30,000-row samples and one set of 40,000 rows, or
    // three sets. After (x, y) the samples are dead: they go, and (b, c) finds b and c.
    await beginGpuMatchRun({ runId: 'r-dead', cacheBudgetBytes: 0 })
    const sample = new Uint8Array(30_000 * 128)
    const image = new Uint8Array(40_000 * 128)
    const order = [
      ['x', 'y'],
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'c'],
    ]
    await pairOf('r-dead', 'x@gate', 'y@gate', sample, sample, { order: listOf(order) })
    await pairOf('r-dead', 'a', 'b', image, image)
    await pairOf('r-dead', 'a', 'c', null, image)
    expect(await pairOf('r-dead', 'b', 'c', null, null)).not.toHaveProperty('needs')
    endGpuMatchRun({ runId: 'r-dead' })
  })

  it('keeps no sample of an earlier pair list when a new one arrives', async () => {
    await beginGpuMatchRun({ runId: 'r-pass', cacheBudgetBytes: 128 * 2 ** 20 })
    const bytes = new Uint8Array(200 * 128)
    await pairOf('r-pass', 'a@gate', 'b@gate', bytes, bytes, { order: listOf([['a', 'b']]) })
    await pairOf('r-pass', 'a', 'b', bytes, bytes, { order: listOf([['a', 'b']]) })
    expect(await pairOf('r-pass', 'a', 'b', null, null)).not.toHaveProperty('needs')
    expect(await pairOf('r-pass', 'a@gate', 'b@gate', null, null)).toEqual({ needs: ['a@gate', 'b@gate'] })
    endGpuMatchRun({ runId: 'r-pass' })
  })

  it('counts the working buffers against the budget of the cache', async () => {
    // 35 MB less the 18 MB these pairs work in leaves room for three of the images.
    await beginGpuMatchRun({ runId: 'r-budget', cacheBudgetBytes: 35e6 })
    const image = new Uint8Array(40_000 * 128)
    await pairOf('r-budget', 'a', 'b', image, image)
    await pairOf('r-budget', 'c', 'd', image, image)
    const stats = endGpuMatchRun({ runId: 'r-budget' })
    expect(stats.peakBytes + stats.workingBytes).toBeLessThanOrEqual(35e6)
    expect(stats.evictions).toBe(1)
  })

  it('tries a pair once more after a GPU error, on working buffers made again', async () => {
    await beginGpuMatchRun({ runId: 'r-retry', cacheBudgetBytes: 128 * 2 ** 20 })
    const bytes = new Uint8Array(200 * 128)
    const oom = { message: 'Out of memory' }
    fakeDevice.report(oom)
    expect((await pairOf('r-retry', 'a', 'b', bytes, bytes)).nA).toBe(200)
    // Sides the cache already had stay, so the second try needs nothing from the caller.
    fakeDevice.report(oom)
    expect((await pairOf('r-retry', 'a', 'b', null, null)).nA).toBe(200)
    // Both tries fail (each asks its two scopes): the error is the caller's, and the sides go.
    fakeDevice.report(oom, null, oom)
    await expect(pairOf('r-retry', 'a', 'b', null, null)).rejects.toThrow(/Out of memory/)
    expect(await pairOf('r-retry', 'a', 'b', null, null)).toEqual({ needs: ['a', 'b'] })
    expect(endGpuMatchRun({ runId: 'r-retry' }).retries).toBe(3)
  })

  it('counts uses from the lowest pair still in flight, not from the pair at hand', async () => {
    // The floor of 16 MiB holds `a` and `e` (7.3 MB each as bytes), not `b` beside them.
    // (x, y) is unanswered when (b, x) makes room, so (a, x), before it, is still to come:
    // `e` goes, used last, not `a`.
    await beginGpuMatchRun({ runId: 'r-flight', cacheBudgetBytes: 0 })
    const large = new Uint8Array(55_000 * 128)
    const middle = new Uint8Array(20_000 * 128)
    const small = new Uint8Array(100 * 128)
    const order = listOf([
      ['x', 'y'],
      ['a', 'x'],
      ['b', 'x'],
      ['e', 'x'],
    ])
    await pairOf('r-flight', 'a', 'e', large, large, { order })
    const common = { runId: 'r-flight', dim: 128, ratioThreshold: 0.8, crossCheck: true }
    const first = matchDescriptorsGpu({ ...common, idA: 'x', idB: 'y', descA: small, descB: small })
    const later = matchDescriptorsGpu({ ...common, idA: 'b', idB: 'x', descA: middle, descB: null })
    await pumpUntilDone(Promise.all([first, later]))
    expect(await pairOf('r-flight', 'a', 'x', null, null)).not.toHaveProperty('needs')
    endGpuMatchRun({ runId: 'r-flight' })
  })

  it('makes no working buffer for a later pair that fits the ones of the run', async () => {
    await beginGpuMatchRun({ runId: 'r-work', cacheBudgetBytes: 128 * 2 ** 20 })
    const bytes = new Uint8Array(200 * 128)
    await pairOf('r-work', 'a', 'b', bytes, bytes)
    const make = fakeDevice.createBuffer
    const usages = []
    fakeDevice.createBuffer = (d) => (usages.push(d.usage), make(d))
    await Promise.all([pairOf('r-work', 'a', 'b', null, null), pairOf('r-work', 'b', 'a', null, null)])
    expect(usages.filter((u) => u & GPUBufferUsage.STORAGE)).toEqual([])
    // Row results, column results and four row blocks of partials, 16 B a record.
    expect(endGpuMatchRun({ runId: 'r-work' }).workingBytes).toBe((200 + 200 + 4 * 200) * 16)
  })
})
