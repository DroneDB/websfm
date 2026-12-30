import { test, expect } from './fixtures.js'
import { readFileSync } from 'node:fs'

// The slowest file (about 5 min): each test opens its own context and project, so its
// tests may run on several workers at once.
test.describe.configure({ mode: 'parallel' })

// Every step of a processing dialog open, its advanced settings shown.
async function showEverything(dialog) {
  await dialog.getByRole('checkbox', { name: 'Show advanced settings' }).check()
  const closed = dialog.locator('.step-toggle[aria-expanded="false"]')
  while (await closed.count()) await closed.first().click()
}

// A depth-map run whose tab dies continues where it stopped (core/runJournal.js): the
// page is closed while the run is under way, the project is opened again, Continue is
// clicked, and the maps match an uninterrupted run. The project is the format fixture
// (tests/fixtures/projects/v1002: five photos).
const fixture = readFileSync(new URL('../fixtures/projects/v1002/aukerman-5.websfm', import.meta.url))

async function openFixture(page) {
  await page.goto('/')
  await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)
  await page.evaluate((b64) => {
    const bin = atob(b64)
    const u8 = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
    window.__fixture = new File([u8], 'aukerman-5.websfm')
  }, fixture.toString('base64'))
  await page.evaluate(() => {
    document.querySelector('#app').__vue_app__._instance.setupState.importProjectFile(window.__fixture)
  })
  if (await page.evaluate(() => typeof window.showDirectoryPicker === 'function')) {
    await page
      .getByRole('dialog', { name: 'Open project file' })
      .getByRole('button', { name: 'In this browser' })
      .click()
  }
  await expect(page.locator('.toast', { hasText: 'Project opened' })).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('.loading-overlay')).toHaveCount(0)
  return page.evaluate(
    async () => (await import('/src/stores/useProjectsStore.js')).useProjectsStore().currentProjectId,
  )
}

// The CPU path, one map after another on one worker, at a size where each takes a while.
// `holdAt` (core/runJournal.js holdingWrites) stops the run's journal at that point, as
// a tab killed there would leave it, so the test closes the page where it chose.
const startDepth = (page, method, quality, holdAt = null) =>
  page.evaluate(
    ({ method, quality, holdAt }) => {
      const app = document.querySelector('#app').__vue_app__._instance.setupState
      return import('/src/core/defaults.user.js').then(({ DEPTHMAP_DEFAULTS }) => {
        window.__depthRun = app.runComputeDepthMaps({
          ...DEPTHMAP_DEFAULTS,
          quality,
          method,
          useGpu: false,
          _journalMs: 0, // every saved map in the journal at once, so the test sees each
          keepMaps: false, // a full run each time: the kept maps would leave nothing to kill
          ...(holdAt ? { _holdAt: holdAt } : {}),
        })
      })
    },
    { method, quality, holdAt },
  )

const journal = (page, id) =>
  page.evaluate(async (id) => (await import('/src/utils/opfs.js')).loadRunJournal(id, 'depth'), id)

// What each saved map is: its size and coverage, and a digest of its depth plane.
const savedMaps = (page, id) =>
  page.evaluate(async (id) => {
    const opfs = await import('/src/utils/opfs.js')
    const index = await opfs.loadDepthIndex(id)
    const root = await navigator.storage.getDirectory()
    const dir = await (
      await (await root.getDirectoryHandle('websfm')).getDirectoryHandle('projects')
    )
      .getDirectoryHandle(id)
      .then((d) => d.getDirectoryHandle('depthmaps'))
    const out = {}
    for (const m of index?.maps ?? []) {
      const bytes = new Uint8Array(
        await (await (await dir.getFileHandle(`${m.uuid}.depth.bin`)).getFile()).arrayBuffer(),
      )
      let h = 2166136261
      for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0
      out[m.uuid] = { width: m.width, height: m.height, validPx: m.validPx, depth: h.toString(16) }
    }
    return out
  }, id)

// Each case at a size where every map takes a moment on the CPU. The run is held once two
// maps of the phase are in its journal (the maps after them may still be computed and
// saved, as after a real kill between two journal saves), and the page closed there.
for (const [method, phase, quality] of [
  ['fast', 'pass1', 'high'],
  ['full', 'pass2', 'medium'],
]) {
  test(`a depth-map run (${method}) killed in ${phase} continues where it stopped`, async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'one browser is enough for the run logic')
    test.setTimeout(600_000)
    const context = await browser.newContext()
    let page = await context.newPage()
    // Each page error says which step raised it (one WASM trap was seen once, in a full
    // suite run, and not again in repeats).
    const errors = []
    let step = 'reference run'
    // With the stack's first frames: a trap's frames say which module and function.
    const watch = (p) =>
      p.on('pageerror', (e) =>
        errors.push(`${step}: ${e.message}${e.stack ? `\n${e.stack.split('\n').slice(0, 8).join('\n')}` : ''}`),
      )
    watch(page)
    const id = await openFixture(page)

    // The reference: the same run, uninterrupted.
    await startDepth(page, method, quality)
    await page.evaluate(() => window.__depthRun)
    const reference = await savedMaps(page, id)
    expect(Object.keys(reference)).toHaveLength(5)
    expect(await journal(page, id)).toBeNull() // a finished run leaves no journal

    // The same run again, held once two maps of `phase` are saved, and the tab dies there.
    step = 'run to be killed'
    await startDepth(page, method, quality, { phase, done: 2 })
    await expect
      .poll(
        async () => {
          // One read per poll: a second can land while the journal is being rewritten.
          const j = await journal(page, id)
          return j?.phase === phase ? j.done.length : -1
        },
        { timeout: 240_000, intervals: [100] },
      )
      .toBe(2)
    const stoppedAt = 2
    await page.close()
    step = 'continued run'

    page = await context.newPage()
    watch(page)
    await page.goto('/')
    await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)
    await page.evaluate(
      (id) => document.querySelector('#app').__vue_app__._instance.setupState.handleSwitchProject(id),
      id,
    )
    const ask = page.getByRole('dialog', { name: 'Continue the stopped run?' })
    await expect(ask).toContainText(`Depth maps stopped at ${stoppedAt} of 5`)
    await ask.getByRole('button', { name: 'Continue', exact: true }).click()
    await expect
      .poll(async () => (await journal(page, id)) === null && (await savedMaps(page, id)), { timeout: 120_000 })
      .toEqual(reference)
    const logged = await page.evaluate(async () => {
      const { useLogStore } = await import('/src/stores/useLogStore.js')
      return (await useLogStore().readAll()).map((e) => e.message ?? e.msg ?? String(e))
    })
    expect(logged.some((m) => /^Continuing the stopped run/.test(m))).toBe(true)
    expect(errors).toEqual([])
    await context.close()
  })
}

// A compute worker that crashes mid-run (a WebAssembly trap in the worker or one of its
// rayon threads: rare, never reproduced on demand) costs the maps it was computing, not
// the run: the run continues once on fresh workers from its journal (depthRun.js) and
// ends with the same maps as an uninterrupted run. The crash is an uncaught
// WebAssembly.RuntimeError thrown inside the compute workers, the path a thread's trap
// takes to the pool (computeClient.js isWorkerCrash).
test('a depth-map run whose worker crashes continues by itself', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the run logic')
  test.setTimeout(600_000)
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const id = await openFixture(page)

  await startDepth(page, 'fast', 'high')
  await page.evaluate(() => window.__depthRun)
  const reference = await savedMaps(page, id)
  expect(Object.keys(reference)).toHaveLength(5)

  await startDepth(page, 'fast', 'high')
  await expect
    .poll(
      async () => {
        const j = await journal(page, id)
        return j?.phase === 'pass1' ? j.done.length : -1
      },
      { timeout: 240_000, intervals: [100] },
    )
    .toBeGreaterThanOrEqual(1)
  const computeWorkers = page.workers().filter((w) => w.url().includes('compute.worker'))
  expect(computeWorkers.length).toBeGreaterThan(0)
  for (const w of computeWorkers)
    await w
      .evaluate(() =>
        setTimeout(() => {
          throw new WebAssembly.RuntimeError('memory access out of bounds (test crash)')
        }),
      )
      .catch(() => {}) // a worker the crash already took
  await page.evaluate(() => window.__depthRun)
  expect(await journal(page, id)).toBeNull()
  expect(await savedMaps(page, id)).toEqual(reference)
  const logged = await page.evaluate(async () => {
    const { useLogStore } = await import('/src/stores/useLogStore.js')
    return (await useLogStore().readAll()).map((e) => ({ m: e.message ?? e.msg ?? String(e), l: e.level }))
  })
  expect(logged.some(({ m, l }) => l === 'warn' && /a compute worker crashed/.test(m))).toBe(true)
  expect(logged.some(({ m }) => /^Depth maps failed/.test(m))).toBe(false)
  expect(errors.filter((m) => !/test crash/.test(m))).toEqual([])
  await context.close()
})

// Every pair's outcome, as the match store holds it after the run.
const matchOutcomes = (page) =>
  page.evaluate(async () => {
    const { useMatchesStore } = await import('/src/stores/useMatchesStore.js')
    const out = {}
    for (const [id, e] of useMatchesStore().matchStore) {
      out[id] = {
        status: e.status,
        inliers: e.inlierCount ?? 0,
        raw: e.rawCount ?? 0,
        F: e.F ? [e.F].flat(2).map((v) => +Number(v).toFixed(9)) : null,
      }
    }
    return out
  })

test('a matching run killed in the pair loop continues where it stopped', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the run logic')
  test.setTimeout(240_000)
  const context = await browser.newContext()
  // One worker: the pairs finish one after another, so the kill lands between two.
  await context.addInitScript(() => localStorage.setItem('websfm.compute.workerCount', '1'))
  let page = await context.newPage()
  const errors = []
  const watch = (p) => p.on('pageerror', (e) => errors.push(e.message))
  watch(page)
  const id = await openFixture(page)
  const startMatch = (holdAt = null) =>
    page.evaluate((holdAt) => {
      const app = document.querySelector('#app').__vue_app__._instance.setupState
      window.__matchRun = app.runMatch({ _journalMs: 0, ...(holdAt ? { _holdAt: holdAt } : {}) })
    }, holdAt)
  const matchJournal = () =>
    page.evaluate(async (id) => (await import('/src/utils/opfs.js')).loadRunJournal(id, 'match'), id)

  // The fixture leaves out descriptors (only matching reads them): detect again first.
  await page.evaluate(async () => {
    const app = document.querySelector('#app').__vue_app__._instance.setupState
    const { DETECT_DEFAULTS_BY_DETECTOR } = await import('/src/core/defaults.user.js')
    await app.runDetect({ ...DETECT_DEFAULTS_BY_DETECTOR.sift, overwrite: true, maxKeypoints: 1500 })
  })
  await startMatch()
  await page.evaluate(() => window.__matchRun)
  const reference = await matchOutcomes(page)
  expect(Object.values(reference).filter((e) => e.status === 'done' && e.inliers > 0).length).toBeGreaterThan(5)
  expect(Object.keys(reference)).toHaveLength(10)
  expect(await matchJournal()).toBeNull()

  // Held at the first journal that lists a pair, then killed. Later ones may never list some
  // pairs and not all: the others can end while one checkpoint is written.
  await startMatch({ phase: 'pairs', done: 1 })
  let seen = null
  await expect
    .poll(
      async () => {
        seen = await matchJournal()
        return seen?.phase === 'pairs' && seen.done.length >= 1 && seen.done.length < 10
      },
      { timeout: 60_000, intervals: [25] },
    )
    .toBe(true)
  const stoppedAt = seen.done.length
  await page.close()

  page = await context.newPage()
  watch(page)
  await page.goto('/')
  await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)
  await page.evaluate(
    (id) => document.querySelector('#app').__vue_app__._instance.setupState.handleSwitchProject(id),
    id,
  )
  const ask = page.getByRole('dialog', { name: 'Continue the stopped run?' })
  await expect(ask).toContainText(`Matching stopped at ${stoppedAt} of 10`)
  await ask.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect
    .poll(async () => (await matchJournal()) === null && (await matchOutcomes(page)), { timeout: 60_000 })
    .toEqual(reference)
  expect(errors).toEqual([])
  await context.close()
})

// Each image's keypoint count and a digest of its saved keypoint file.
const keypointFiles = (page, id) =>
  page.evaluate(async (id) => {
    const { useImagesStore } = await import('/src/stores/useImagesStore.js')
    const { featureStem } = await import('/src/core/features/featureFiles.js')
    const root = await navigator.storage.getDirectory()
    const project = await (
      await (await root.getDirectoryHandle('websfm')).getDirectoryHandle('projects')
    ).getDirectoryHandle(id)
    const dir = await project.getDirectoryHandle('keypoints')
    const out = {}
    for (const im of useImagesStore().images) {
      const bytes = new Uint8Array(
        await (await (await dir.getFileHandle(`${featureStem(im)}.bin`)).getFile()).arrayBuffer(),
      )
      let h = 2166136261
      for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0
      out[im.uuid] = { status: im.kpStatus, count: im.kpCount, file: h.toString(16) }
    }
    return out
  }, id)

test('a detection run killed partway continues where it stopped', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the run logic')
  test.setTimeout(240_000)
  const context = await browser.newContext()
  await context.addInitScript(() => localStorage.setItem('websfm.compute.workerCount', '1'))
  let page = await context.newPage()
  const errors = []
  const watch = (p) => p.on('pageerror', (e) => errors.push(e.message))
  watch(page)
  const id = await openFixture(page)
  const startDetect = (holdAt = null) =>
    page.evaluate(async (holdAt) => {
      const app = document.querySelector('#app').__vue_app__._instance.setupState
      const { DETECT_DEFAULTS_BY_DETECTOR } = await import('/src/core/defaults.user.js')
      window.__detectRun = app.runDetect({
        ...DETECT_DEFAULTS_BY_DETECTOR.sift,
        overwrite: true,
        _journalMs: 0,
        ...(holdAt ? { _holdAt: holdAt } : {}),
      })
    }, holdAt)
  const detectJournal = () =>
    page.evaluate(async (id) => (await import('/src/utils/opfs.js')).loadRunJournal(id, 'detect'), id)

  await startDetect()
  await page.evaluate(() => window.__detectRun)
  const reference = await keypointFiles(page, id)
  expect(Object.values(reference).every((r) => r.status === 'done' && r.count > 0)).toBe(true)
  expect(await detectJournal()).toBeNull()

  // Held once its journal lists two images, then killed.
  await startDetect({ phase: 'images', done: 2 })
  await expect.poll(async () => (await detectJournal())?.done.length, { timeout: 60_000, intervals: [25] }).toBe(2)
  const stoppedAt = 2
  await page.close()

  page = await context.newPage()
  watch(page)
  await page.goto('/')
  await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)
  await page.evaluate(
    (id) => document.querySelector('#app').__vue_app__._instance.setupState.handleSwitchProject(id),
    id,
  )
  const ask = page.getByRole('dialog', { name: 'Continue the stopped run?' })
  await expect(ask).toContainText(`Feature detection stopped at ${stoppedAt} of 5`)
  await ask.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect
    .poll(async () => (await detectJournal()) === null && (await keypointFiles(page, id)), { timeout: 60_000 })
    .toEqual(reference)
  const logged = await page.evaluate(async () => {
    const { useLogStore } = await import('/src/stores/useLogStore.js')
    return (await useLogStore().readAll()).map((e) => e.message ?? e.msg ?? String(e))
  })
  expect(logged.some((m) => /^Continuing the stopped run/.test(m))).toBe(true)
  expect(errors).toEqual([])
  await context.close()
})

// Keep valid depth maps (core/dense/depthReuse.js): a second run with the same settings
// keeps every map and computes nothing; after one camera moves (the model's stamp kept,
// as Add to the model ▸ Fixed keeps it), that camera's map and the maps matched against
// it (their recorded sources) are computed, and only they.
test('a depth run keeps the maps whose camera and settings did not change', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'reads OPFS through the Chromium layout helper')
  test.setTimeout(300_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const id = await openFixture(page)
  const run = () =>
    page.evaluate(async () => {
      const app = document.querySelector('#app').__vue_app__._instance.setupState
      const { DEPTHMAP_DEFAULTS } = await import('/src/core/defaults.user.js')
      // As the dialog sends them (DepthMapsModal runSettings): the key compares these.
      const { filterRelTol, maxDim, bestK, ...rest } = DEPTHMAP_DEFAULTS
      await app.runComputeDepthMaps({
        ...rest,
        filterRelTol: filterRelTol / 100,
        quality: 'low',
        method: 'fast',
        useGpu: false,
      })
    })
  const lastDense = () =>
    page.evaluate(async () => {
      const { useLog } = await import('/src/composables/useLog.js')
      return useLog()
        .entries.value.filter((e) => /depth maps? (of \d+ )?kept|nothing to compute/.test(e.message))
        .map((e) => e.message)
        .at(-1)
    })

  await run() // the fixture's index predates the key: every map is computed once
  const first = await savedMaps(page, id)
  expect(Object.keys(first)).toHaveLength(5)

  await run()
  expect(await lastDense()).toMatch(/^All 5 depth maps kept/)
  expect(await savedMaps(page, id)).toEqual(first)
  // The dialog says so before Run, from the same rule (with the run's own settings).
  await page.evaluate(async () => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    useModalsStore().depthMapsOpen = true
  })
  const dialog = page.getByRole('dialog', { name: 'Build Depth Maps' })
  await showEverything(dialog)
  await dialog.getByText('Low', { exact: true }).first().click()
  await dialog.getByLabel('Method').selectOption('fast')
  await expect(dialog.getByText(/All 5 saved depth maps are kept/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  // One camera moves by a hair; the stamp stays, as after a Fixed extension. The one
  // fewest maps were matched against, so that some maps can be kept.
  const sources = await page.evaluate(async (id) => {
    const opfs = await import('/src/utils/opfs.js')
    return Object.fromEntries(((await opfs.loadDepthIndex(id))?.maps ?? []).map((m) => [m.uuid, m.sources]))
  }, id)
  for (const list of Object.values(sources)) expect(list?.length).toBeGreaterThan(0)
  const uses = (u) => Object.values(sources).filter((list) => list.includes(u)).length
  const moved = Object.keys(sources).sort((a, b) => uses(a) - uses(b))[0]
  await page.evaluate(async (uuid) => {
    const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
    const cloud = useReconstructionStore().mainSparseCloud
    const cam = cloud.cameras.get(uuid)
    cloud.cameras.set(uuid, { ...cam, t: [cam.t[0] + 1e-6, cam.t[1], cam.t[2]] })
  }, moved)
  const kept = Object.keys(sources).filter((u) => u !== moved && !sources[u].includes(moved))
  await run()
  if (kept.length)
    expect(await lastDense()).toMatch(
      new RegExp(`^${kept.length} depth maps? of 5 kept .*computing ${5 - kept.length} map`),
    )
  else expect(await lastDense()).toMatch(/^All 5 depth maps kept/) // the second run's line: none kept now
  const third = await savedMaps(page, id)
  expect(Object.keys(third).sort()).toEqual(Object.keys(first).sort())
  for (const u of kept) expect(third[u]).toEqual(first[u])
  expect(errors).toEqual([])
})

// The image list's Detect features… / Match features… on one image: only it is detected
// again, and only its pairs are matched.
test('detect and match features on a selection touch only those images', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the run logic')
  test.setTimeout(240_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await openFixture(page)
  const state = () =>
    page.evaluate(async () => {
      const { useImagesStore } = await import('/src/stores/useImagesStore.js')
      const { useMatchesStore } = await import('/src/stores/useMatchesStore.js')
      return {
        images: useImagesStore().images.map((im) => ({ id: im.id, uuid: im.uuid, rev: im.kpRev ?? 0 })),
        pairs: [...useMatchesStore().matchStore.keys()].sort(),
      }
    })
  // The fixture keeps no descriptors: detect every image once, as matching needs them.
  await page.evaluate(async () => {
    const app = document.querySelector('#app').__vue_app__._instance.setupState
    const { DETECT_DEFAULTS_BY_DETECTOR } = await import('/src/core/defaults.user.js')
    await app.runDetect({ ...DETECT_DEFAULTS_BY_DETECTOR.sift, detector: 'sift', overwrite: true, maxKeypoints: 1500 })
    const { MATCH_DEFAULTS } = await import('/src/core/defaults.user.js')
    await app.runMatch({ ...MATCH_DEFAULTS, strategy: 'exhaustive', matcher: 'bruteforce', onlyNewPairs: false })
  })
  const before = await state()
  const one = before.images[0]

  await page.evaluate(async (id) => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    useModalsStore().detectOnlyIds = [id]
    useModalsStore().detectFeaturesOpen = true
  }, one.id)
  const detect = page.getByRole('dialog', { name: 'Detect Features' })
  await detect.getByRole('button', { name: 'Run on 1 Selected Image' }).click()
  await expect.poll(async () => (await state()).images.find((im) => im.id === one.id).rev).toBeGreaterThan(one.rev)
  const afterDetect = await state()
  for (const im of afterDetect.images.slice(1)) expect(im.rev).toBe(before.images.find((b) => b.id === im.id).rev)
  // Its pairs went with its old keypoints; the others stay.
  expect(afterDetect.pairs.filter((p) => p.includes(one.uuid))).toEqual([])
  // The keypoints are in before the step has ended, and a second run would be refused.
  await expect(page.locator('#progress-title')).toHaveCount(0, { timeout: 60_000 })

  await page.evaluate(async (id) => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    useModalsStore().matchOnlyIds = [id]
    useModalsStore().matchFeaturesOpen = true
  }, one.id)
  const match = page.getByRole('dialog', { name: 'Match Features' })
  await expect(match.getByText('Only pairs with one of the 1 selected image')).toBeVisible()
  await match.getByText('Exhaustive', { exact: true }).click()
  await match.getByRole('button', { name: 'Run Matching' }).click()
  await expect.poll(async () => (await state()).pairs, { timeout: 120_000 }).toEqual(before.pairs)
  expect(errors).toEqual([])
})

// Quality Report ▸ Images added ▸ Try again… opens Sparse Reconstruction with looser gates.
test('Sparse Reconstruction opens with the settings it is handed', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the dialog logic')
  await openFixture(page)
  await page.evaluate(async () => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    const { EXTEND_DEFAULTS } = await import('/src/core/defaults.user.js')
    useModalsStore().reconstructPrefill = { addToModel: true, ...EXTEND_DEFAULTS.retryGates }
    useModalsStore().reconstructOpen = true
  })
  const dialog = page.getByRole('dialog', { name: 'Sparse Reconstruction' })
  await showEverything(dialog)
  await expect(dialog.locator('#minMatches')).toHaveValue('12')
  await expect(dialog.locator('#reprj')).toHaveValue('6')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  // Closed, it forgets them: the next opening starts from the defaults.
  await page.evaluate(async () => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    useModalsStore().reconstructOpen = true
  })
  await showEverything(dialog)
  await expect(dialog.locator('#minMatches')).toHaveValue('20')
})

// The intermediate files (core/intermediates.js) deleted by the command, the project opened
// again: the depth maps and a new alignment, whose descriptors are detected again first,
// are the same as before.
test('deleted intermediate files are made again as they were', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'reads OPFS through the Chromium layout helper')
  test.setTimeout(480_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const id = await openFixture(page)
  const app = (name, settings) =>
    page.evaluate(
      async ({ name, settings }) => {
        const defaults = await import('/src/core/defaults.user.js')
        const base = {
          runDetect: { ...defaults.DETECT_DEFAULTS_BY_DETECTOR.sift, overwrite: true, maxKeypoints: 1500 },
          runMatch: { ...defaults.MATCH_DEFAULTS, strategy: 'exhaustive', matcher: 'bruteforce' },
          runReconstruct: { ...defaults.RECONSTRUCT_DEFAULTS, guidedTrackExtension: true },
          runComputeDepthMaps: { ...defaults.DEPTHMAP_DEFAULTS, quality: 'low', method: 'fast' },
        }[name]
        const { setupState } = document.querySelector('#app').__vue_app__._instance
        return setupState[name]({ ...base, useGpu: false, ...settings })
      },
      { name, settings },
    )
  // Every camera and point of the main model, as text to compare.
  const model = () =>
    page.evaluate(async () => {
      const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
      const { cameras, points } = useReconstructionStore().mainSparseCloud
      const digest = await crypto.subtle.digest('SHA-256', new Float64Array(points.pos))
      return {
        cameras: [...cameras].map(([uuid, c]) => JSON.stringify([uuid, c.R, c.t, c.K])).sort(),
        points: [...new Uint8Array(digest)].join(),
      }
    })
  const intermediates = () =>
    page.evaluate(async (id) => {
      const { walkProjectFiles } = await import('/src/utils/opfs.js')
      const out = []
      for await (const { relPath } of walkProjectFiles(id))
        if (/^(descriptors\/|depthmaps\/.*\.(bin|json)$)/.test(relPath)) out.push(relPath)
      return out.length
    }, id)

  await app('runDetect')
  await app('runMatch')
  await app('runReconstruct')
  const before = await model()
  await app('runComputeDepthMaps')
  const maps = await savedMaps(page, id)
  expect(Object.keys(maps)).toHaveLength(5)
  expect(await intermediates()).toBeGreaterThan(5)

  await page.evaluate(() =>
    document.querySelector('#app').__vue_app__._instance.setupState.handleCommand('delete-intermediate-files'),
  )
  const ask = page.getByRole('dialog', { name: 'Delete intermediate files?' })
  await expect(ask).toContainText('Depth maps of 5 photos')
  // No run starts over the question.
  expect(await app('runComputeDepthMaps')).toMatchObject({ ok: false, reason: 'Another run is in progress' })
  await ask.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.locator('.toast', { hasText: 'intermediate files deleted' })).toBeVisible()
  expect(await intermediates()).toBe(0)

  await page.goto('/')
  await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)
  await page.evaluate(
    (id) => document.querySelector('#app').__vue_app__._instance.setupState.handleSwitchProject(id),
    id,
  )
  await expect.poll(async () => (await model().catch(() => null))?.points, { timeout: 60_000 }).toBe(before.points)

  await app('runComputeDepthMaps')
  expect(await savedMaps(page, id)).toEqual(maps)
  await app('runReconstruct')
  expect(await model()).toEqual(before)

  // After a workflow that made a cloud from the maps: by the setting, which its caller
  // waits for, then by a yes to the offer. The maps are made again in between.
  const workflow = (deleteThem) =>
    page.evaluate(async (deleteThem) => {
      const { useUiSettings } = await import('/src/composables/useUiSettings.js')
      const { createWorkflow } = await import('/src/core/workflow.js')
      useUiSettings().setDeleteIntermediates(deleteThem)
      const recipe = createWorkflow('Cloud', ['compute-depth', 'dense'])
      Object.assign(recipe.defaults, { warningPolicy: 'continue', reusePolicy: 'rerun' })
      Object.assign(recipe.blocks[0].settings, { quality: 'low', method: 'fast' })
      return document.querySelector('#app').__vue_app__._instance.setupState.workflowRunner.start(recipe)
    }, deleteThem)
  expect(await workflow(true)).toBe(true)
  expect(await intermediates()).toBe(0)
  await expect(ask).toHaveCount(0)
  expect(await workflow(false)).toBe(true)
  await expect(ask).toContainText('Depth maps of 5 photos')
  expect(await intermediates()).toBeGreaterThan(5)
  await ask.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(intermediates).toBe(0)
  expect(errors).toEqual([])
})
