import { expect, it, vi } from 'vitest'
import { FIND_GCPS_TUNING } from '../../core/tuning.js'
import { makeReferenceGcpOps } from './referenceGcps.js'

const calls = vi.hoisted(() => [])
vi.mock('../../core/features/learnedDetect.js', () => ({
  // Finds nothing, so a search ends after its first looks.
  detectLearned: async (spec, pixels, w, h, { runId, runBackend }) => {
    calls.push({ runId, runBackend })
    return { keypoints: [], descriptors: new Float32Array(0), runBackend: 'wasm' }
  },
}))
// Every window: more than one tile of the learned detector wide, all of it valid.
const width = FIND_GCPS_TUNING.learnedTile + 200
vi.mock('./io.js', () => ({
  readWindowFromFile: async (file, { bands }) => ({
    width,
    height: 40,
    channels: bands.map(() => new Float32Array(width * 40).fill(9)),
    scaleX: 1,
    scaleY: 1,
    window: [0, 0, width, 40],
  }),
}))

it('each search is a run of its own, and stays on the backend its first tile ran on', async () => {
  const { findReferenceMatches } = makeReferenceGcpOps({})
  const search = async () => {
    calls.length = 0
    const request = {
      local: { cog: 'ortho', width, height: 40 },
      reference: { file: 'reference', width, height: 40, band: 0 },
      matcher: 'aliked',
    }
    await expect(findReferenceMatches([request], {})).rejects.toThrow(/No reliable ortho alignment/)
    return [...calls]
  }
  const [first, second] = [await search(), await search()]
  expect(first.length).toBeGreaterThan(1)
  expect(first.map((c) => c.runBackend)).toEqual([undefined, ...first.slice(1).map(() => 'wasm')])
  expect(new Set(first.map((c) => c.runId)).size).toBe(1)
  expect(second[0].runId).not.toBe(first[0].runId)
  expect(second[0].runBackend).toBeUndefined()
})
