import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeVram } from './vramProbe.js'
import { UPLOAD_DEVICE_BYTES, UPLOAD_MARKS } from '../../core/vramPlan.js'

const MiB = 2 ** 20
const GiB = 2 ** 30

// A GPU on a clock of its own: copies at `bps` while what is held fits `cardBytes`, a
// tenth of it past that. A wait for the queue takes `waitMs`. `idleRounds`: the first
// copies run at a fiftieth, as the clocks of an idle GPU do.
function fakeGpu({ cardBytes, bps, waitMs = 0.2, refuses = false, idleRounds = 0, step = 0 }) {
  const fake = { held: 0, most: 0, refused: false }
  let clock = 0,
    queued = 0,
    rounds = 0
  // A coarse clock reads the last of its steps.
  vi.spyOn(performance, 'now').mockImplementation(() => (step ? Math.floor(clock / step) * step : clock))
  const run = (bytes) => {
    const idle = rounds++ < idleRounds
    const speed = fake.held > cardBytes ? bps / 10 : idle ? bps / 50 : bps
    queued += (bytes / speed) * 1000
  }
  const drain = async () => {
    clock += queued + waitMs
    queued = 0
  }
  fake.device = {
    limits: { maxBufferSize: 4 * GiB },
    pushErrorScope: () => (fake.refused = false),
    popErrorScope: async () => (fake.refused ? { message: 'out of memory' } : null),
    createBuffer: ({ size }) => {
      let live = !refuses || fake.held + size <= cardBytes
      if (live) fake.held += size
      else fake.refused = true
      fake.most = Math.max(fake.most, fake.held)
      return {
        destroy() {
          if (live) fake.held -= size
          live = false
        },
        mapAsync: drain,
      }
    },
    createCommandEncoder: () => {
      let bytes = 0
      return {
        clearBuffer() {},
        copyBufferToBuffer: (_from, _at, _to, _on, size) => (bytes += size),
        finish: () => bytes,
      }
    },
    queue: {
      submit: ([bytes]) => bytes && run(bytes),
      writeBuffer: (_b, _o, data, _from, size) => run(size ?? data.byteLength),
      onSubmittedWorkDone: drain,
    },
  }
  return fake
}

const measure = async (gpu, ceilingBytes = 8 * GiB) => {
  const fake = fakeGpu(gpu)
  const measured = await probeVram(fake.device, { ceilingBytes, limitMs: 10_000 })
  expect(fake.held).toBeLessThanOrEqual(4 * UPLOAD_MARKS) // the step finds the card empty, but for the marks
  return { ...measured, most: fake.most }
}

describe('probeVram', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUBufferUsage', {})
    vi.stubGlobal('GPUMapMode', {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const card = { cardBytes: 4 * GiB, bps: 400e9 }
  it.each([
    ['a card whose memory goes on elsewhere', card, 4 * GiB - 256 * MiB, false],
    ['a card that refuses what it has not', { ...card, refuses: true }, 4 * GiB - 256 * MiB, false],
    ['a card larger than what is asked', { ...card, cardBytes: 96 * GiB }, 8 * GiB, true],
    // A round of the first size takes 0.3 ms here, a third of the clock's step.
    ['a fast card on a coarse clock', { ...card, bps: 1700e9, step: 1 }, 4 * GiB - 256 * MiB, false],
    ['a card whose clocks were idle', { ...card, idleRounds: 3 }, 4 * GiB - 256 * MiB, false],
  ])('measures %s', async (_, gpu, usable, atLeast) => {
    const measured = await measure(gpu)
    expect([measured.usableVramBytes, measured.atLeast]).toEqual([usable, atLeast])
    expect(measured.uploadBps).toBeGreaterThan(0)
  })

  it('takes no more than the ceiling', async () => {
    // The pieces, the target of the copies and the buffer read back.
    expect((await measure({ ...card, cardBytes: 96 * GiB }, 2 * GiB)).most).toBeLessThanOrEqual(
      2 * GiB + 80 * MiB + UPLOAD_DEVICE_BYTES,
    )
  })

  it('takes nothing where the queue answers late', async () => {
    expect(await measure({ ...card, waitMs: 100 })).toMatchObject({ usableVramBytes: null, most: 0 })
  })
})
