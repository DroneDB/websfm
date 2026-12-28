import { createServer } from 'vite'
import { datasetRoute } from '../../src/utils/dronedb/fakeRegistry.testutil.js'
import { readZipIndex, zipEntryBlob } from '../../src/utils/zip.js'
import { test, expect } from './fixtures.js'

// What a project of a dataset sends while a step runs on it and it is saved, in the Hub
// build against a stand-in for the Registry: nothing to another origin, nothing that the app
// did not ask of the Registry before the step, and nothing of what this computer is known
// by (its graphics adapter, the measured speeds of the machine profile). The Hub build is a
// build-time flag, so this has a dev server of its own.

const AT = { org: 'acme', ds: 'quarry' }
const ADAPTER = { vendor: 'qqvendor', architecture: 'qqarchitecture' }
// Speeds by which the step goes to the processor: without them it would start on the card.
const SPEEDS = { gpu: 4321.125, cpu: 8765.625 }
const KNOWN_BY = [...Object.values(ADAPTER), ...Object.values(SPEEDS).map(String), 'compute.machineProfile']

let server
let origin

test.beforeAll(async () => {
  process.env.VITE_HUB_BUILD = '1'
  server = await createServer({
    // Its own optimized dependencies: the upstream server has other defines and stubs.
    cacheDir: 'node_modules/.vite-hub-requests',
    server: { host: '127.0.0.1', port: Number(process.env.PW_PORT || 4179) + 300 + test.info().workerIndex },
    logLevel: 'error',
  })
  await server.listen()
  origin = new URL(server.resolvedUrls.local[0]).origin
})

test.afterAll(async () => {
  await server?.close()
  delete process.env.VITE_HUB_BUILD
})

const isRegistry = (url) => /^\/(orgs|users)\//.test(url.pathname)

// The text of a project file: its entries, inflated.
async function textOf(file) {
  const blob = new Blob([file])
  const entries = await readZipIndex(blob)
  const texts = await Promise.all(entries.map(async (e) => `${e.name}\n${await (await zipEntryBlob(blob, e)).text()}`))
  return texts.join('\n')
}

test('a step run on a project and saved sends nothing about this computer, and nowhere new', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))

  // Every request of the page and its workers: where it goes, and what it carries.
  const requests = []
  context.on('request', (request) => {
    const url = new URL(request.url())
    if (url.protocol === 'data:' || url.protocol === 'blob:') return
    const sent = request.postDataBuffer()?.toString('latin1') ?? ''
    requests.push({ url, method: request.method(), text: [request.url(), sent].join('\n') })
  })
  const dataset = datasetRoute({ storage: { total: 5e9, used: 0 } })
  await context.route(
    (url) => url.origin === origin && isRegistry(url),
    async (route) => {
      const request = route.request()
      const headers = new Headers(request.headers())
      const sent = request.postDataBuffer()
      const type = headers.get('content-type')
      const body = sent && type?.startsWith('multipart/') ? await new Response(sent, { headers }).formData() : null
      const url = new URL(request.url()).pathname
      const response = await dataset.route({ url, method: request.method(), headers, body })
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      })
    },
  )
  await context.addInitScript((adapter) => {
    // The session the Hub would have left in this browser.
    const claims = { unique_name: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 }
    localStorage.setItem(`${location.origin}_jwt_token`, `x.${btoa(JSON.stringify(claims))}.x`)
    localStorage.setItem(`${location.origin}_jwt_token_expires`, String(claims.exp))
    localStorage.setItem(`${location.origin}_username`, 'anna')
    // A computer with a graphics card, and its name. The workers, which this script does not
    // reach, find none.
    const found = { info: adapter, features: new Set(), limits: {} }
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => found } })
  }, ADAPTER)

  await page.goto(origin)
  await page.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.locator('.loading-overlay')).toHaveCount(0)
  // Two photos of the dataset, an alignment and a mesh that both of them see.
  await page.evaluate(async (at) => {
    const { useDroneDb } = await import('/src/composables/dronedb/useDroneDb.js')
    useDroneDb().start()
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const { useImagesStore } = await import('/src/stores/useImagesStore.js')
    const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
    const { SparsePoints } = await import('/src/core/sfm/sparsePoints.js')
    const images = useImagesStore()
    const photos = new Map()
    for (const [name, colour] of [
      ['a.png', '#c33'],
      ['b.png', '#36c'],
    ]) {
      const canvas = new OffscreenCanvas(64, 48)
      const g = canvas.getContext('2d')
      g.fillStyle = colour
      g.fillRect(0, 0, 64, 48)
      const file = new File([await canvas.convertToBlob()], name, { type: 'image/png' })
      photos.set(file, { name, path: `f1/${name}`, hash: '0'.repeat(64) })
    }
    await images.addImages([...photos.keys()], null, { datasetPhotos: photos })
    await images.flushPendingWork()
    const projects = useProjectsStore()
    await projects.renameProject(projects.currentProjectId, 'Quarry')
    await projects.setDatasetLink(projects.currentProjectId, at)
    const R = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
    const cameras = images.images.map((im, k) => [im.uuid, { R, t: [-k, 0, 0], K: { fx: 40, fy: 40, cx: 32, cy: 24 } }])
    const store = useReconstructionStore()
    store.clouds.push(
      {
        id: 'sparse-1',
        name: 'Sparse cloud',
        kind: 'sparse',
        createdAt: Date.now(),
        points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5 }]),
        cameras: new Map(cameras),
      },
      {
        id: 'mesh-1',
        name: 'Mesh',
        kind: 'mesh',
        createdAt: Date.now(),
        cameras: new Map(),
        count: 1,
        nVerts: 3,
        pos: new Float64Array([0, 0, 5, 1, 0, 5, 0, 1, 5]),
        idx: Uint32Array.of(0, 1, 2),
        col: null,
      },
    )
    store.setMainSparse?.('sparse-1')
  }, AT)

  // Speeds measured earlier on this computer, kept as the app keeps them: under the key that
  // the page makes of the adapter, the browser and the build of its workers.
  await page.evaluate(
    async ({ adapter, speeds }) => {
      const { depthBackend } = await import('/src/workers/computeClient.js')
      const { keepRates, machineFor } = await import('/src/stores/stepDecision.js')
      const { setTuningOverride } = await import('/src/stores/tuningOverrides.js')
      const { engine } = await depthBackend(0, { gpu: false })
      const { key } = await machineFor(engine, { info: adapter })
      keepRates(key, 'texture', speeds, {}, null)
      // So that a run as small as this one goes by them.
      setTuningOverride('compute', ['measureCostS'], 0)
    },
    { adapter: ADAPTER, speeds: SPEEDS },
  )

  // Saves the project into the dataset. → what it asked of the Registry, each kind once.
  async function save() {
    const from = requests.length
    await page.getByRole('tab', { name: 'Export', exact: true }).click()
    await page.getByRole('button', { name: 'Save to DroneDB' }).click()
    const dialog = page.getByRole('dialog', { name: 'Save to DroneDB' })
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog.getByRole('status')).toBeVisible()
    await dialog.getByRole('button', { name: 'Close' }).last().click()
    const asked = requests.slice(from).filter((r) => isRegistry(r.url))
    const kind = (r) => `${r.method} ${r.url.pathname}`.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, ':id')
    return new Set(asked.map(kind))
  }

  const before = await save()
  expect(before.size).toBeGreaterThan(0)

  const stepFrom = requests.length
  await page.evaluate(async () => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    useModalsStore().toolModal = 'texture-mesh'
  })
  const dialog = page.getByRole('dialog', { name: 'Texture Mesh' })
  await dialog.getByRole('button', { name: 'Texture', exact: true }).click()
  // The log names the adapter and the processor that the speeds chose: the app has both of
  // what must stay here.
  const logged = () =>
    page.evaluate(async () => {
      const { useLog } = await import('/src/composables/useLog.js')
      return useLog()
        .entries.value.map((e) => e.message)
        .join('\n')
    })
  await expect
    .poll(logged, { timeout: 90_000 })
    .toMatch(/Texture: depth pass on the CPU.*adapter qqvendor qqarchitecture.*reason cpu-faster/)
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
          const store = useReconstructionStore()
          return [store.reconStatus, store.clouds.some((c) => c.texture)]
        }),
      { timeout: 90_000 },
    )
    .toEqual(['done', true])
  // The step asks the app's own server for the app's own code, and sends nothing.
  const during = requests.slice(stepFrom)
  expect(during.filter((r) => isRegistry(r.url) || r.method !== 'GET').map((r) => r.url.href)).toEqual([])

  const after = await save()
  expect([...after].filter((kind) => !before.has(kind))).toEqual([])

  expect([...new Set(requests.map((r) => r.url.host))]).toEqual([new URL(origin).host])
  const sent = requests.map((r) => r.text).join('\n')
  const saved = await textOf(dataset.files.get('local_processing/Quarry/Quarry.websfm'))
  // (the saved file holds the project: what was looked through is not empty)
  expect(saved).toContain('project.json')
  for (const known of KNOWN_BY) {
    expect(sent, `${known} in a request`).not.toContain(known)
    expect(saved, `${known} in the saved project`).not.toContain(known)
  }
  expect(errors).toEqual([])
})
