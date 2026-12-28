import { describe, expect, it } from 'vitest'
import { CPU, GPU } from '../computeDecision.js'
import { render } from '../i18n/index.js'
import { loadLanguage } from '../i18n/index.js'
import {
  depthCrops,
  depthMovedNotice,
  depthNotice,
  depthTime,
  depthTimeMoved,
  depthUnitsLeft,
  depthWork,
} from './depthDecision.js'

const map = (uuid, pixels = 100, sources = 4) => ({ uuid, pixels, sources })
const maps = [map('a'), map('b'), map('c')]

describe('depthUnitsLeft', () => {
  it.each([
    // [case, method, how far, the units of the pass under way and of the later one: 400 a map,
    //  the geometric pass 0.3 of a first one]
    ['Fast: one pass over every map', 'fast', {}, [1200, 0]],
    ['Full: and the geometric pass', 'full', {}, [1200, 360]],
    ['Fast, a map done', 'fast', { saved: ['a'] }, [800, 0]],
    ['Full, a map done and one kept', 'full', { saved: ['a', 'b'], kept: ['b'] }, [400, 240]],
    ['Full in the second pass', 'full', { phase: 'pass2', saved: ['a'] }, [240, 0]],
    ['Full past the second pass', 'full', { phase: 'promote' }, [0, 0]],
    ['in the filter', 'full', { phase: 'filter' }, [0, 0]],
  ])('%s', (_, method, how, [now, later]) => {
    const left = depthUnitsLeft(maps, method, how)
    expect(left.now).toBeCloseTo(now)
    expect(left.later).toBeCloseTo(later)
  })
})

describe('depthWork', () => {
  const settings = { maxDim: 2000, window: 3, windowStep: 1, iterations: 5 }
  const work = (method, extra) => depthWork(method, { maps: [map('a', 3e6, 10)], settings, processors: [], ...extra })
  it('costs a unit by the window and the sweeps, offers no split, and hands the word of the GPU plan on', () => {
    expect(work('fast').unitCost).toEqual({ gpu: 245, cpu: 245 })
    expect([work('fast').split, work('fast').equalResults]).toEqual([false, false])
    expect([work('full').gpuTooSmall, work('full', { gpuTooSmall: true }).gpuTooSmall]).toEqual([false, true])
  })
})

// Points on a grid over the middle of a 1000×600 photo.
const view = {
  width: 1000,
  height: 600,
  K: { fx: 500, fy: 500, cx: 500, cy: 300 },
  cam: {
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [0, 0, 0],
  },
}
const pos = new Float64Array(
  Array.from({ length: 400 }, (_, i) => [(i % 20) / 40 - 0.25, Math.floor(i / 20) / 60 - 0.17, 1]).flat(),
)

describe('depthCrops', () => {
  it.each([
    ['many points', pos],
    ['two, far apart', new Float64Array([-0.9, -0.5, 1, 0.9, 0.5, 2])],
  ])('doubles the side up to the whole photo, over the depth range of the photo: %s', (_, points) => {
    const { crops, depthRange } = depthCrops(view, points)
    const sizes = crops.map((r) => [r.x1 - r.x0, r.y1 - r.y0])
    expect(sizes).toEqual([
      [128, 128],
      [256, 256],
      [512, 512],
      [1000, 600],
    ])
    expect(depthRange.depthMax).toBeGreaterThan(depthRange.depthMin)
  })
})

describe('depthTime', () => {
  it.each([
    ['the rate of the processor', { gpu: 100, cpu: 2 }, CPU, { seconds: 50, atLeast: false }],
    [
      'a lower bound where its unit passed the limit',
      { gpu: 100, cpu: null, atMost: { cpu: 4 } },
      CPU,
      { seconds: 25, atLeast: true },
    ],
    ['nothing known', { gpu: 100, cpu: null }, CPU, { seconds: null, atLeast: false }],
    ['nothing measured', null, GPU, { seconds: null, atLeast: false }],
  ])('%s', (_, rates, backend, time) => expect(depthTime(rates, backend, 100)).toEqual(time))
})

// A run that would split over 4 lanes: 200 units left in the pass under way, 80 in the next.
describe('depthTimeMoved', () => {
  const left = { now: 200, later: 80 }
  it.each([
    ['in the pass that left the GPU: one lane, then all', { moved: true, rates: { cpu: 40 } }, 22],
    ['in a pass that began on the CPU: all', { moved: false, rates: { cpu: 40 } }, 7],
    ["by the first map's time, which is of one lane", { moved: true, laneRate: 10, rates: null }, 22],
    ['one lane with every thread', { moved: true, lanes: 1, rates: { cpu: 40 } }, 7],
    ['nothing known', { moved: true, rates: null }, null],
  ])('%s', (_, run, seconds) => expect(depthTimeMoved({ left, lanes: 4, ...run }).seconds).toBe(seconds))
})

describe('depthNotice', () => {
  const run = { method: 'full', backend: GPU, reason: 'gpu-faster', seconds: 1801 }
  it.each([
    ['Full on the GPU past the limit', run, 'long'],
    ['within it', { ...run, seconds: 1800 }, null],
    ['on the GPU, where alone the maps fit', { ...run, reason: 'ram-limit' }, 'onlyGpu'],
    ['Fast, however long', { ...run, method: 'fast' }, null],
    ['on the CPU, however short', { ...run, method: 'fast', backend: CPU, reason: 'no-gpu', seconds: 5 }, 'cpu'],
    ['on the CPU with no time known', { ...run, backend: CPU, reason: 'cpu-faster', seconds: null }, 'cpu'],
  ])('%s', (_, args, which) => {
    expect(depthNotice(args)?.message.key ?? null).toBe(which && `depthMaps.notice.${which}.message`)
  })

  // Every case the messages choose between renders in every language.
  it('words every cause in every language', async () => {
    await loadLanguage('de')
    const reasons = [
      'no-gpu',
      'gpu-too-small',
      'gpu-failed',
      'cpu-faster',
      'equal-rates',
      'only-rate',
      'ram-limit',
      'forced',
    ]
    const causes = ['gpu-errors', 'device-lost', 'gpu-check', 'shader', 'too-small', 'no-adapter']
    for (const lang of ['en', 'de']) {
      const texts = [
        ...[...reasons, 'off', 'no-rate'].map(
          (reason) =>
            depthNotice({ method: 'fast', backend: CPU, reason, gpuOff: reason === 'off', seconds: 90 }).message,
        ),
        ...causes.map((cause) => depthMovedNotice({ cause, method: 'full', seconds: 90 })),
        depthMovedNotice({ cause: 'shader', method: 'fast', seconds: null }),
        depthNotice({ ...run, atLeast: true }).message,
        depthNotice({ ...run, reason: 'ram-limit' }).message,
      ].map((m) => render(m, lang))
      for (const text of texts) expect(text).not.toMatch(/[{}]|depthMaps\./)
      // Each reason has words of its own.
      expect(new Set(texts.slice(0, reasons.length + 2)).size).toBe(reasons.length + 2)
    }
  })
})
