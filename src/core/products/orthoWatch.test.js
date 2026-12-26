import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPhotoBroker } from './orthoPhotos.js'
import { createOpenWork, createOrthoWatch } from './orthoWatch.js'

const now = () => Date.now()
const never = () => new Promise(() => {})
const S = 1000

// A run of two workers and a writer over a real broker, whose jobs do not end by themselves.
function makeRun({ mute = [] } = {}) {
  const work = [0, 1, 2].map(() => createOpenWork({ now }))
  const lines = []
  const ask = vi.fn(async (k) => (mute.includes(k) ? never() : work[k].list()))
  const broker = createPhotoBroker({ uses: new Map([[3, 2]]), expected: () => 2 ** 20, now })
  const watch = createOrthoWatch({ ask, log: (text) => lines.push(text), now })
  watch.start()
  watch.follow(() => ({ photos: broker.state(), blocks: { sent: 5, written: 3, of: 9 } }))
  watch.job(1, never())
  watch.job(2, never())
  return { work, lines, ask, broker, watch }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('the watch of an orthophoto on several workers', () => {
  it('names the open operation of each worker and since when, at most every five minutes', async () => {
    const { work, lines, broker, watch } = makeRun()
    const cog = watch.job(0, never())
    expect(cog).toBeInstanceOf(Promise)
    for (const block of [6, 7]) work[0].during({ kind: 'writeBlock', block }, never)
    broker.ask(3, 1)
    work[1].during({ kind: 'decode', photo: 3 }, never)
    await vi.advanceTimersByTimeAsync(5 * S)
    broker.ask(3, 2)
    work[2].during({ kind: 'photo', photo: 3 }, never)
    work[2].during({ kind: 'writer', blocks: () => [5, 3] }, never)
    watch.moved(2)
    await vi.advanceTimersByTimeAsync(59 * S)
    expect(lines).toEqual([])
    await vi.advanceTimersByTimeAsync(10 * S)
    expect(lines).toEqual([
      'Orthophoto: nothing has moved for 65 s; the longest operation still running is the writer compressing block 7 for the file (70 s). ' +
        'The run goes on; if it stays like this, cancel it and send this line with Report a problem. Now: ' +
        'the writer: compressing block 7 for the file (70 s), compressing block 8 for the file (70 s); worker 1: decoding photo 4 (70 s); ' +
        'worker 2: waiting for the page about photo 4, which worker 1 has (65 s), waiting for the writer (blocks: 5 sent, 3 written) (65 s); ' +
        'photos: asked for 2 times, 1 being decoded, 0 kept, 1.1 MB of them in memory; ' +
        'blocks: 5 of 9 finished, 3 written',
    ])
    await vi.advanceTimersByTimeAsync(290 * S)
    expect(lines).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10 * S)
    expect(lines).toHaveLength(2)
    watch.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('tells a wait for a photo that is there, and what a worker that does not answer decodes', async () => {
    const { work, lines, broker } = makeRun({ mute: [1] })
    await broker.ask(3, 1)
    broker.put(3, {}, broker.place(3, 2 ** 20) != null)
    broker.ask(8, 1)
    work[2].during({ kind: 'photo', photo: 3 }, never)
    await vi.advanceTimersByTimeAsync(60 * S)
    expect(lines[0]).toMatch(/; a worker that does not answer is still computing, or has stopped\./)
    expect(lines[0]).toMatch(
      /worker 1: no answer, last heard 60 s ago; worker 2: waiting for the page about photo 4, which is there/,
    )
    expect(lines[0]).toMatch(/1 being decoded \(not named above: photo 9 by worker 1, 60 s\), 1 kept/)
  })

  it.each([
    ['reads the DEM', { kind: 'readSurface' }, 'reading the DEM from its file (60 s)'],
    ['reads a depth map', { kind: 'readMap', photo: 3 }, 'reading the depth map of photo 4 (60 s)'],
    ['writes a photo', { kind: 'writeCut', photo: 3 }, 'writing the temporary file of photo 4 (60 s)'],
    ['reads a photo', { kind: 'readCut', photo: 3 }, 'reading the temporary file of photo 4 (60 s)'],
    ['asks for the storage', { kind: 'storage' }, 'asking the browser for its free storage (60 s)'],
    ['ends the file', { kind: 'finish' }, 'compressing the coarse levels of the file (60 s)'],
    ['makes the preview', { kind: 'preview' }, 'making the preview image (60 s)'],
    ['asks the page', { kind: 'room', photo: 3 }, 'waiting for the page about the memory for photo 4 (60 s)'],
    [
      'waits for a worker',
      { kind: 'cut', photo: 3, from: 1 },
      'waiting for the memory of photo 4 from worker 1 (60 s)',
    ],
  ])('names what is open when a worker %s', async (_, what, text) => {
    const { work, lines } = makeRun()
    work[2].during(what, never)
    await vi.advanceTimersByTimeAsync(60 * S)
    expect(lines[0]).toContain(`; worker 2: ${text}; photos: `)
  })

  it('names what the page itself waits for', async () => {
    const { lines, watch } = makeRun({ mute: [1, 2] })
    watch.during({ kind: 'storage' }, never)
    await vi.advanceTimersByTimeAsync(60 * S)
    expect(lines[0]).toMatch(/still running is the page asking the browser for its free storage \(60 s\)/)
  })

  it('gives workers that all compute, and so do not answer, five minutes', async () => {
    const { lines } = makeRun({ mute: [1, 2] })
    await vi.advanceTimersByTimeAsync(290 * S)
    expect(lines).toEqual([])
    await vi.advanceTimersByTimeAsync(10 * S)
    expect(lines).toHaveLength(1)
  })

  it('writes nothing, and asks nothing, while the run moves', async () => {
    const { lines, ask, watch } = makeRun()
    for (let t = 0; t < 1200; t += 45) {
      await vi.advanceTimersByTimeAsync(45 * S)
      watch.moved(1 + (t % 2))
    }
    expect([lines, ask.mock.calls]).toEqual([[], []])
  })

  it('takes a computer that slept for no standstill: what waited arrives before the line', async () => {
    const { lines, ask, watch } = makeRun()
    vi.setSystemTime(Date.now() + 3600 * S)
    await vi.advanceTimersByTimeAsync(10 * S)
    expect(ask).toHaveBeenCalled()
    watch.moved(1)
    await vi.advanceTimersByTimeAsync(40 * S)
    expect(lines).toEqual([])
  })
})
