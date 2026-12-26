// What a workflow block gives its run, over the real stores.
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('a block asks for the GPU although the page found no adapter when it opened', async () => {
  vi.useFakeTimers()
  vi.resetModules() // the settings and the probe are kept per page
  const answers = [null, null, null]
  const requestAdapter = vi.fn(async () => (answers.length ? answers.shift() : { info: { vendor: 'nvidia' } }))
  vi.stubGlobal('navigator', { hardwareConcurrency: 4, userAgent: 'Chrome/140', gpu: { requestAdapter } })
  const pinia = await import('pinia')
  pinia.setActivePinia(pinia.createPinia())
  const { useImagesStore } = await import('../stores/useImagesStore.js')
  const { usePipelineHost } = await import('./usePipelineHost.js')
  const { createWorkflow } = await import('../core/workflow.js')
  const images = useImagesStore()
  images.images = [{ id: 1, uuid: 'u', name: 'a.jpg', meta: {}, kpStatus: null, kpCount: 0 }]
  const detectAll = vi.spyOn(images, 'detectAll').mockResolvedValue()
  const { workflow } = usePipelineHost()
  await vi.advanceTimersByTimeAsync(3_000)
  expect(requestAdapter).toHaveBeenCalledTimes(3)

  const recipe = createWorkflow('Detect', ['detect-features'])
  recipe.defaults.warningPolicy = 'continue'
  void workflow.workflowRunner.start(recipe)
  await vi.waitFor(() => expect(detectAll).toHaveBeenCalled())
  expect(detectAll.mock.calls[0][0].useGpu).toBe(true)
})
