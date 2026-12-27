import { datasetRoute } from '../../src/utils/dronedb/fakeRegistry.testutil.js'
import { test, expect } from './fixtures.js'

// Save to DroneDB and Open project against a stand-in Registry. It needs the Hub build:
//   VITE_HUB_BUILD=1 PW_PORT=4192 npx playwright test dronedb-save
test.skip(process.env.VITE_HUB_BUILD !== '1', 'needs the Hub build (VITE_HUB_BUILD=1)')

const AT = { org: 'acme', ds: 'quarry' }
const SAVE_PATH = 'local_processing/Quarry/Quarry.websfm'
const LIMITS = { memBudgetGb: 16, maxPhotos: 100, maxGigapixels: 2, detail: null, meshQuality: 'low' }

// The requests of the page, answered by the stand-in.
async function serve(context, server) {
  await context.route(
    (url) => url.pathname.startsWith('/orgs/') || url.pathname.startsWith('/users/'),
    async (route) => {
      const request = route.request()
      const headers = new Headers(request.headers())
      const sent = request.postDataBuffer()
      const type = headers.get('content-type')
      const body = sent && type?.startsWith('multipart/') ? await new Response(sent, { headers }).formData() : null
      const url = new URL(request.url()).pathname
      const response = await server.route({ url, method: request.method(), headers, body })
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      })
    },
  )
  // The session the Hub would have left in this browser.
  await context.addInitScript(() => {
    const claims = { unique_name: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 }
    localStorage.setItem(`${location.origin}_jwt_token`, `x.${btoa(JSON.stringify(claims))}.x`)
    localStorage.setItem(`${location.origin}_jwt_token_expires`, String(claims.exp))
    localStorage.setItem(`${location.origin}_username`, 'anna')
  })
}

async function start(page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.locator('.loading-overlay')).toHaveCount(0)
  await startSession(page)
}

const startSession = (page) =>
  page.evaluate(async () => {
    const { useDroneDb } = await import('/src/composables/dronedb/useDroneDb.js')
    useDroneDb().start()
  })

async function openSaveDialog(page) {
  await page.getByRole('tab', { name: 'Export', exact: true }).click()
  await page.getByRole('button', { name: 'Save to DroneDB' }).click()
  return page.getByRole('dialog', { name: 'Save to DroneDB' })
}

// As the Hub start-up does after writes, which this page does not run.
const refreshState = (page) =>
  page.evaluate(async () => {
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const { flushPersistence } = await import('/src/utils/persistence.js')
    const projects = useProjectsStore()
    await flushPersistence()
    await projects.refreshRevision(projects.currentProjectId)
  })

// The revision the header compares is worked out by the Hub start-up, which this page
// does not run.
const rename = (page, name) =>
  page.evaluate(async (name) => {
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const projects = useProjectsStore()
    await projects.renameProject(projects.currentProjectId, name)
    await projects.refreshRevision(projects.currentProjectId)
  }, name)

// What the launch of "Open project" does, which this page does not run.
const openFile = (page) =>
  page.evaluate(
    async (record) => {
      const { openDatasetProject } = await import('/src/composables/dronedb/useOpenDatasetProject.js')
      const { useDroneDb } = await import('/src/composables/dronedb/useDroneDb.js')
      // The application's own way of opening a project.
      const provides = document.querySelector('#app').__vue_app__._instance.provides
      const app = Object.getOwnPropertySymbols(provides)
        .map((key) => provides[key])
        .find((value) => value?.handleSwitchProject)
      return openDatasetProject(record, {
        droneDb: useDroneDb(),
        openProject: async (id) => {
          await app.handleSwitchProject(id)
          return true
        },
      })
    },
    { ...AT, project: SAVE_PATH, photos: [], limits: LIMITS },
  )

// The open project as the stores and the storage of this tab have it.
const openProjectOf = (page) =>
  page.evaluate(async () => {
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const opfs = await import('/src/utils/opfs.js')
    const { currentProject } = useProjectsStore()
    return { name: currentProject?.name, stored: (await opfs.readProject(currentProject.id))?.name }
  })

test('a project that another tab has is replaced only once it is closed there', async ({ page, context }) => {
  const server = datasetRoute({ storage: { total: 5e9, used: 0 } })
  await serve(context, server)
  await start(page)
  await rename(page, 'Quarry')
  await page.evaluate(async (at) => {
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const projects = useProjectsStore()
    await projects.setDatasetLink(projects.currentProjectId, at)
  }, AT)
  const dialog = await openSaveDialog(page)
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog.getByRole('status')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).last().click()
  await rename(page, 'Quarry local')

  const second = await context.newPage()
  await second.goto('/')
  await expect(second.locator('.project-elsewhere')).toBeVisible()
  await startSession(second)
  const elsewhere = second.getByRole('dialog', { name: 'Project open in another tab' })
  const choice = second.getByRole('dialog', { name: 'A local copy has changes' })
  const cancelled = openFile(second)
  await expect(elsewhere).toContainText('“Quarry local” is open in another tab')
  await elsewhere.getByRole('button', { name: 'Cancel' }).click()
  expect((await cancelled).ok).toBe(false)

  // Still the project of the first tab, which goes on writing it.
  const replaced = openFile(second)
  await elsewhere.getByRole('button', { name: 'Try again' }).click()
  await expect(elsewhere).toBeVisible()
  await rename(page, 'Quarry local 2')
  expect(await openProjectOf(page)).toEqual({ name: 'Quarry local 2', stored: 'Quarry local 2' })

  await page.close()
  // The browser frees what a closed tab held a moment later.
  await expect
    .poll(() => second.evaluate(async () => (await navigator.locks.query()).held.map((l) => l.name)))
    .toEqual([])
  await elsewhere.getByRole('button', { name: 'Try again' }).click()
  await expect(choice).toContainText('"Quarry local 2"')
  await choice.getByRole('button', { name: 'Replace with dataset copy' }).click()
  expect((await replaced).ok).toBe(true)
  expect(await openProjectOf(second)).toEqual({ name: 'Quarry', stored: 'Quarry' })
})

test('a project is saved, not over the work of someone else, and opened in another browser', async ({
  page,
  context,
  browser,
}) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const storage = { total: 5e9, used: 5e9 - 10 }
  const server = datasetRoute({ storage })
  await serve(context, server)
  await start(page)

  // Two photos of the dataset, in a project that belongs to it.
  const photos = await page.evaluate(async () => {
    const out = []
    for (const [name, color] of [
      ['a.png', '#c33'],
      ['b.png', '#36c'],
    ]) {
      const canvas = new OffscreenCanvas(64, 48)
      const g = canvas.getContext('2d')
      g.fillStyle = color
      g.fillRect(0, 0, 64, 48)
      const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())
      out.push({ name, bytes: [...bytes] })
    }
    return out
  })
  const records = []
  for (const { name, bytes } of photos) {
    server.put(`f1/${name}`, Uint8Array.from(bytes))
    records.push({ name, bytes, path: `f1/${name}`, hash: (await server.entry(`f1/${name}`)).hash })
  }
  await page.evaluate(
    async ({ records, at }) => {
      const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
      const { useImagesStore } = await import('/src/stores/useImagesStore.js')
      const projects = useProjectsStore()
      const images = useImagesStore()
      const datasetPhotos = new Map()
      for (const { name, bytes, path, hash } of records)
        datasetPhotos.set(new File([Uint8Array.from(bytes)], name, { type: 'image/png' }), { name, path, hash })
      await images.addImages([...datasetPhotos.keys()], null, { datasetPhotos })
      await images.flushPendingWork()
      await projects.renameProject(projects.currentProjectId, 'Quarry')
      await projects.setDatasetLink(projects.currentProjectId, at)
    },
    { records, at: AT },
  )
  const badge = page.locator('.project-state')
  await expect(badge).toHaveText('Not saved')

  let dialog = await openSaveDialog(page)
  await expect(dialog.getByRole('textbox', { name: 'Folder in the dataset' })).toHaveValue('local_processing/Quarry')
  await expect(dialog.getByRole('textbox', { name: 'File name' })).toHaveValue('Quarry.websfm')
  await expect(dialog.getByRole('checkbox', { name: 'Include the depth maps' })).not.toBeChecked()
  await expect(dialog.locator('[data-test="sizes"]')).toContainText('File with depth maps:')
  await expect(dialog.getByText('You have 10 B of storage left and this file is')).toBeVisible()
  storage.used = 0
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog.getByRole('status')).toHaveText('The project is saved in the dataset.')
  await expect(dialog.getByRole('link', { name: 'Open the folder in DroneDB' })).toHaveAttribute(
    'href',
    '/r/acme/quarry/files/local_processing/Quarry',
  )
  await dialog.getByRole('button', { name: 'Close' }).last().click()
  await expect(badge).toHaveText('Saved')
  expect(server.files.has(SAVE_PATH)).toBe(true)

  // Someone else writes the file, and this project changes: nothing may be replaced.
  const saved = server.files.get(SAVE_PATH)
  server.put(SAVE_PATH, 'the work of someone else')
  await rename(page, 'Quarry north')
  await expect(badge).toHaveText('Changed')
  await page.evaluate(async () => {
    const { useModalsStore } = await import('/src/stores/useModalsStore.js')
    useModalsStore().projectPickerOpen = true
  })
  await expect(page.locator('.project-dataset')).toContainText(/Changes not saved to the dataset, last saved .*\d/)
  await page.keyboard.press('Escape')
  await expect(page.locator('.project-picker')).toHaveCount(0)
  dialog = await openSaveDialog(page)
  server.log.length = 0
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('A different user or tab changed the project file')
  await expect(dialog.getByRole('button', { name: 'Replace' })).toHaveCount(0)
  await expect(badge).toHaveText('Conflict')
  expect(server.log).toEqual([])
  expect(server.text(SAVE_PATH)).toBe('the work of someone else')
  await dialog.getByRole('button', { name: 'New name' }).click()
  await expect(dialog.getByRole('textbox', { name: 'File name' })).toHaveValue('Quarry (2).websfm')
  await expect(dialog.getByText(/storage/i)).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog.getByRole('status')).toBeVisible()
  await expect(badge).toHaveText('Saved')

  // Another browser opens the first file; one photo has left the dataset since.
  server.put(SAVE_PATH, saved)
  server.files.delete('f1/b.png')
  const other = await browser.newContext()
  await serve(other, server)
  const second = await other.newPage()
  second.on('pageerror', (e) => errors.push(e.message))
  await start(second)
  const opened = await openFile(second)
  expect(opened.ok, opened.reason).toBe(true)
  const card = second.getByRole('region', { name: 'Photos from the dataset' })
  await expect(card).toContainText('f1/b.png: no longer in the dataset.')
  await expect(second.locator('.project-state')).toHaveText('Saved')
  const pixels = () =>
    second.evaluate(async () => {
      const { useImagesStore } = await import('/src/stores/useImagesStore.js')
      return useImagesStore().images.map((i) => `${i.name} ${i.sourceMissing ? 'without' : 'with'}`)
    })
  await expect.poll(pixels).toEqual(['a.png with', 'b.png without'])
  // Opening and fetching the photos are no changes of the project.
  await refreshState(second)
  await expect(second.locator('.project-state')).toHaveText('Saved')
  await other.close()
  expect(errors).toEqual([])
})

test('a project of another format starts again, and the photos not here come from the dataset', async ({
  page,
  context,
}) => {
  const server = datasetRoute({ storage: { total: 5e9, used: 0 } })
  await serve(context, server)
  await start(page)
  const canvas = async () =>
    page.evaluate(async () => {
      const c = new OffscreenCanvas(64, 48)
      c.getContext('2d').fillRect(8, 8, 20, 20)
      return [...new Uint8Array(await (await c.convertToBlob()).arrayBuffer())]
    })
  server.put('f1/b.png', Uint8Array.from(await canvas()))
  const hash = (await server.entry('f1/b.png')).hash
  // A project of format 5 of the dataset: one photo is here, one was never downloaded.
  const old = await page.evaluate(
    async ({ bytes, hash, at }) => {
      const opfs = await import('/src/utils/opfs.js')
      const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
      const projects = useProjectsStore()
      const current = projects.currentProjectId
      const id = await projects.createProject('Old block', 'aerial', 'EPSG:32617')
      projects.endSwitch()
      await opfs.saveImage(id, 'photo-1', new Blob([Uint8Array.from(bytes)], { type: 'image/png' }))
      const data = await opfs.readProject(id)
      await opfs.updateProject(id, () => ({
        ...data,
        formatVersion: 5,
        images: [
          { id: 'a', uuid: 'photo-1', name: 'a.png' },
          { id: 'b', uuid: 'photo-2', name: 'b.png', datasetPath: 'f1/b.png', hash },
        ],
      }))
      await projects.setDatasetLink(id, at)
      // Back to the first project, so that the old one is opened from the list.
      await projects.switchProject(current)
      projects.endSwitch()
      return id
    },
    { bytes: await canvas(), hash, at: AT },
  )
  await page.evaluate(
    (id) => document.querySelector('#app').__vue_app__._instance.setupState.handleSwitchProject(id),
    old,
  )
  await page
    .getByRole('dialog', { name: 'Project from another version' })
    .getByRole('button', { name: 'Start again from the photos' })
    .click()
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { useImagesStore } = await import('/src/stores/useImagesStore.js')
        return useImagesStore().images.map((im) => [im.name, im.sourceMissing, !!im.url])
      }),
    )
    .toEqual([
      ['a.png', false, true],
      ['b.png', false, true],
    ])
})
