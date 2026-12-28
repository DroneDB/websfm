import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The page's side and the tab's storage, which a reload keeps.
function start({ flush = async () => {} } = {}) {
  const host = { stepsAfter: () => ['dense'], idle: async () => {}, flush: vi.fn(flush), reload: vi.fn() }
  return host
}
let reload, tab
const journal = () => ({ stage: 'depth' })
const load = async (host) => {
  vi.resetModules() // a page loaded again starts the module anew; the tab's storage stays
  reload = await import('./gpuReload.js')
  reload.registerReloadHost(host)
}

describe('a page loaded again for the GPU', () => {
  beforeEach(() => {
    tab = new Map()
    vi.stubGlobal('sessionStorage', {
      getItem: (k) => tab.get(k) ?? null,
      setItem: (k, v) => tab.set(k, v),
      removeItem: (k) => tab.delete(k),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  // Asked, not awaited: the call never settles where the page goes.
  const ask = async (of, now = 1000) => {
    let answer = 'gone'
    reload
      .reloadForGpu({ projectId: 'p', journal: of, save: async () => {}, log: () => {}, now: () => now })
      .then((said) => (answer = said))
    await new Promise((done) => setImmediate(done))
    return answer
  }

  it('saves first, names the steps that will not run, and tells the loaded page once', async () => {
    const host = start()
    await load(host)
    const run = journal()
    expect(await ask(run)).toBe('gone')
    expect([host.flush.mock.calls.length, host.reload.mock.calls.length, reload.reloadingForGpu()]).toEqual([
      1,
      1,
      true,
    ])
    expect(run.reload.notRun).toEqual(['dense'])
    await load(host)
    expect([reload.reloadedProject(), reload.takeReload('p'), reload.takeReload('p')]).toEqual(['p', 'depth', null])
  })

  it('forgets the run when another project opens first', async () => {
    await load(start())
    await ask(journal())
    expect([reload.takeReload('q'), reload.takeReload('p')]).toEqual([null, null])
  })

  it.each([
    ['a save that fails', { host: { flush: async () => Promise.reject(new Error('full')) } }],
    ['a run already loaded again', { run: { reload: {} } }],
    ['a reload of the tab not long ago', { before: 1000, now: 2000 }],
  ])('is not loaded again after %s', async (_, { host: how, run: had, before, now }) => {
    const host = start(how)
    await load(host)
    if (before) await ask(journal(), before)
    host.reload.mockClear()
    const run = { ...journal(), ...had }
    expect(await ask(run, now)).toBe(false)
    expect(host.reload).not.toHaveBeenCalled()
    expect(run.reload).toEqual(had?.reload)
  })

  it('is loaded again for another run once the gap has passed', async () => {
    const host = start()
    await load(host)
    await ask(journal(), 1000)
    expect(await ask(journal(), 1000 + reload.RELOAD_GAP_MS)).toBe('gone')
    expect(host.reload).toHaveBeenCalledTimes(2)
  })
})
