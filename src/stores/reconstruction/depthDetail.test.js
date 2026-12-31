// The automatic detail over the facts of a run with photos and budgets of real sizes.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as opfs from '../../utils/opfs.js'
import { CPU, GPU } from '../../core/computeDecision.js'
import { useProjectsStore } from '../useProjectsStore.js'
import { chooseDepthDetail } from './depthDetail.js'

const GiB = 2 ** 30
let quota

beforeEach(() => {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.projects = [{ id: 'p', name: 'p' }]
  projects.currentProjectId = 'p'
  quota = 500 * GiB
  vi.spyOn(opfs, 'getQuota').mockImplementation(async () => ({ quota, usage: 0 }))
})
afterEach(() => vi.restoreAllMocks())

// `n` photos of 12 megapixels, each matched against ten others, on a computer whose GPU does 4
// million pixel-views a second, with a budget of `gb`.
function choose({ n = 77, gb = 16, kept = null, limits = null, speed = {} }) {
  const images = Array.from({ length: n }, (_, i) => ({ uuid: `u${i}`, width: 4000, height: 3000 }))
  const sources = images.map((_, i) => Array.from({ length: 10 }, (_, k) => (i + k + 1) % n))
  const settings = { memBudgetBytes: Math.min(12, gb) * GiB, ramBudgetBytes: gb * GiB }
  return chooseDepthDetail({
    kept,
    images,
    views: new Map(sources.map((of, i) => [i, of.map((j) => images[j].uuid)])),
    uses: sources.map((of, i) => [i, ...of]),
    reach: () => ({ stretch: [1, 1], reach: [0.1, 0.1] }),
    mapped: images.map((_, i) => i),
    settings,
    info: { maxTextureDim: 16384 },
    useGpu: true,
    gpuLimits: () => null,
    persisting: true,
    limits,
    speed: async () => ({ method: 'full', backend: GPU, rates: { gpu: 4e6, cpu: null }, key: 'k', ...speed }),
  })
}

it.each([
  ['High where all of it is there', {}, 'high', 'estimate'],
  ['Medium past the limits of the computer', { limits: { maxGigapixels: 0.2 } }, 'medium', 'limits'],
  ['High within them', { limits: { maxGigapixels: 0.3 } }, 'high', 'estimate'],
  [
    'Medium where the highest detail tried is',
    { limits: { maxGigapixels: 9, maxDetail: 'medium' } },
    'medium',
    'limits',
  ],
  ['Medium with a budget that takes no cloud of High', { gb: 2 }, 'medium', 'memory'],
  ['Medium with too little storage', { free: 2 }, 'medium', 'storage'],
  [
    'Medium where the run goes to a slow processor, whatever the GPU does',
    { speed: { method: 'fast', backend: CPU, rates: { gpu: 1e9, cpu: 1e5 } } },
    'medium',
    'slow',
  ],
  [
    'Medium where only a crop was timed',
    { speed: { rates: { gpu: 5e6, cpu: null, crop: { gpu: true } } } },
    'medium',
    'noEstimate',
  ],
  ['Medium for many more photos', { n: 200 }, 'medium', 'slow'],
  ['the kept one for the same work', { n: 200, gb: 2, kept: 'high' }, 'high', 'kept'],
])('takes %s', async (_, { free, ...facts }, detail, reason) => {
  if (free) quota = free * GiB
  expect(await choose(facts)).toMatchObject({ detail, reason })
})
