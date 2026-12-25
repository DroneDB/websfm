import { test, expect } from './fixtures.js'
import { createServer } from 'vite'

// The start from DroneDB in the Hub build: the launch record, the download of the photos,
// the session. The Registry is a stand-in (page.route). The Hub build is a build-time
// flag, so these tests have a dev server of their own.

const USER = 'user-1'
const LAUNCH = '0b8a6c1e-4f2d-4a57-9d55-2f1c7a3b9e10'
const PHOTOS = [
  'flight/DJI_0001.JPG',
  'flight/DJI_0002.JPG',
  'flight/DJI_0003.JPG',
  'other/DJI_0001.JPG',
  'flight/x.jpg',
]

let server
let origin

// Playwright reads the fixtures a hook uses from its first parameter: none here.
// eslint-disable-next-line no-empty-pattern
test.beforeAll(async ({}, info) => {
  process.env.VITE_HUB_BUILD = '1'
  process.env.VITE_BASE_PATH = '/websfm/'
  server = await createServer({
    // Its own optimized dependencies: the upstream server has other defines and stubs.
    cacheDir: 'node_modules/.vite-hub',
    server: { host: '127.0.0.1', port: Number(process.env.PW_PORT || 4179) + 100 + info.workerIndex },
    logLevel: 'error',
  })
  await server.listen()
  origin = new URL(server.resolvedUrls.local[0]).origin
})

test.afterAll(async () => {
  await server?.close()
  delete process.env.VITE_HUB_BUILD
  delete process.env.VITE_BASE_PATH
})

const tokenFor = (userId) => {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'HS256' })}.${part({ unique_name: userId, exp: Math.floor(Date.now() / 1000) + 86_400 })}.sig`
}

/** Small real JPEGs, one per path, drawn by the browser. */
async function makePhotos(page) {
  const urls = await page.evaluate((n) => {
    return Array.from({ length: n }, (_, i) => {
      const canvas = document.createElement('canvas')
      canvas.width = 64 + i
      canvas.height = 48
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = `hsl(${i * 67} 60% 50%)`
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/jpeg')
    })
  }, PHOTOS.length)
  return new Map(PHOTOS.map((path, i) => [path, Buffer.from(urls[i].split(',')[1], 'base64')]))
}

/**
 * A signed-in browser with a launch record and a Registry that serves its photos.
 * `answer(path, nth, route)` may take a download over; it returns true when it did.
 * `size`: what the record says of every photo.
 */
async function launch(
  page,
  { answer, gcpFile = null, createdAt = new Date().toISOString(), record = true, size = null } = {},
) {
  const files = await makePhotos(page)
  if (gcpFile) files.set(gcpFile, Buffer.from('EPSG:32632\n500000 5000000 10 10 12 x.jpg P1\n'))
  const requests = []
  await page.context().route(
    (url) => url.origin === origin && /^\/(orgs|users)\//.test(url.pathname),
    async (route) => {
      const path = decodeURIComponent(new URL(route.request().url()).pathname.split('/download/')[1] ?? '')
      if (!path) return route.fulfill({ status: 404 })
      requests.push(path)
      const nth = requests.filter((p) => p === path).length
      if (await answer?.(path, nth, route)) return
      await route.fulfill({ status: 200, body: files.get(path), contentType: 'application/octet-stream' })
    },
  )
  const launchRecord = {
    version: 1,
    createdAt,
    userId: USER,
    org: 'acme',
    ds: 'quarry',
    folder: 'flight',
    photos: PHOTOS.map((path, i) => ({
      path,
      hash: `h${i}`,
      size: size ?? files.get(path).length,
      width: 64 + i,
      height: 48,
    })),
    gcpFile,
    project: null,
    limits: { memBudgetGb: 2, maxPhotos: 77, maxGigapixels: 1, detail: 'medium', meshQuality: 'low' },
  }
  await page.addInitScript(
    ({ token, id, stored }) => {
      localStorage.setItem('consoleOpen', 'false')
      // Once: what a test changes later survives its reloads.
      if (sessionStorage.getItem('seeded')) return
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem(`${location.origin}_jwt_token`, token)
      localStorage.setItem(`${location.origin}_username`, 'someone')
      if (stored) localStorage.setItem(`websfm.launch.${id}`, stored)
    },
    { token: tokenFor(USER), id: LAUNCH, stored: record ? JSON.stringify(launchRecord) : null },
  )
  await page.goto(`${origin}/websfm/index.html?launch=${LAUNCH}`)
  return { files, requests }
}

const photosOf = (page) =>
  page.evaluate(async () => {
    const { useImagesStore } = await import('/websfm/src/stores/useImagesStore.js')
    return useImagesStore().images.map((i) => ({
      name: i.name,
      path: i.datasetPath,
      hash: i.hash,
      missing: i.sourceMissing ?? false,
    }))
  })

const waitForPhotos = async (page) => {
  // The stores exist once the application is mounted.
  await page.waitForFunction(() => !!document.querySelector('#app')?.__vue_app__)
  await expect.poll(async () => (await photosOf(page)).length).toBe(PHOTOS.length)
  await expect(page.locator('.photo-download')).toHaveCount(0)
  await expect(page.locator('.loading-overlay')).toHaveCount(0)
}

/** Whether closing the tab now would ask first. */
const asksBeforeClosing = (page) =>
  page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })

const launchStored = (page) => page.evaluate((id) => localStorage.getItem(`websfm.launch.${id}`), LAUNCH)

test('a launch makes a project with the photos, which a reload opens again', async ({ page }) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const { requests } = await launch(page, { gcpFile: 'flight/gcp_list.txt' })

  // The GCP list comes after the photos, through the import dialog.
  const gcpDialog = page.getByRole('dialog', { name: /GCP|Control/ })
  await expect(gcpDialog).toBeVisible()
  expect(requests.at(-1)).toBe('flight/gcp_list.txt')
  await page.keyboard.press('Escape')
  await expect(gcpDialog).toHaveCount(0)
  await waitForPhotos(page)

  const photos = await photosOf(page)
  expect(photos.map((p) => p.path)).toEqual(PHOTOS)
  expect(new Set(photos.map((p) => p.name)).size).toBe(PHOTOS.length)
  expect(photos[0].name).toBe('flight_DJI_0001.JPG')
  expect(photos.map((p) => p.hash)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4'])
  await expect(page).toHaveURL(/\?project=[0-9a-f-]+$/)
  expect(await launchStored(page)).toBeNull()

  // As the photos left it, there is nothing the dataset lacks; an edit is.
  await expect.poll(() => asksBeforeClosing(page)).toBe(false)

  const downloads = requests.length
  await page.reload()
  await waitForPhotos(page)
  expect((await photosOf(page)).every((p) => !p.missing)).toBe(true)
  expect(requests.length).toBe(downloads)
  await expect.poll(() => asksBeforeClosing(page)).toBe(false)

  await page.evaluate(async () => {
    const { useGcpsStore } = await import('/websfm/src/stores/useGcpsStore.js')
    useGcpsStore().addPoint({ name: 'mine' })
  })
  await expect.poll(() => asksBeforeClosing(page)).toBe(true)

  // The list says where the project belongs, and warns before the local copy goes.
  await page.evaluate(async () => {
    const { useModalsStore } = await import('/websfm/src/stores/useModalsStore.js')
    useModalsStore().projectPickerOpen = true
  })
  await expect(page.locator('.project-dataset')).toContainText('acme/quarry')
  await page.locator('.project-item .icon-btn').click()
  await page.locator('.menu-item.danger').click()
  await expect(page.locator('.confirm-overlay')).toContainText('work that is not in the dataset')
  expect(errors).toEqual([])
})

test('a reload continues the download with the photos that are missing', async ({ page }) => {
  let held = true
  const { requests } = await launch(page, { answer: (path) => held && path === PHOTOS[3] })

  await expect(page.locator('.photo-download')).toContainText('4 of 5 photos')
  held = false
  await page.reload()
  await waitForPhotos(page)

  expect((await photosOf(page)).every((p) => !p.missing)).toBe(true)
  for (const [i, path] of PHOTOS.entries()) expect(requests.filter((p) => p === path)).toHaveLength(i === 3 ? 2 : 1)
})

test('waits out a 429 and lists a failed file for Retry', async ({ page }) => {
  const { requests } = await launch(page, {
    async answer(path, nth, route) {
      if (nth > 1) return false
      if (path === PHOTOS[1]) await route.fulfill({ status: 429, headers: { 'Retry-After': '2' } })
      else if (path === PHOTOS[2]) await route.abort()
      else return false
      return true
    },
  })

  const panel = page.locator('.photo-download')
  await expect(panel).toContainText('The server asks to wait')
  await expect(panel).toContainText('1 file failed')
  await expect(panel).toContainText(PHOTOS[2])
  expect((await photosOf(page)).length).toBe(0)

  await panel.getByRole('button', { name: 'Retry' }).click()
  await waitForPhotos(page)
  expect(requests.filter((p) => p === PHOTOS[1])).toHaveLength(2)
  expect(requests.filter((p) => p === PHOTOS[0])).toHaveLength(1)
})

test('a launch is opened by one tab, also while it waits for an answer', async ({ page, context }) => {
  await launch(page, { size: 2 ** 30 }) // 5 GiB: large enough to ask for a folder
  const question = page.getByRole('dialog', { name: 'Keep the project in a folder?' })
  await expect(question).toBeVisible()
  await page.reload() // the page that goes gives the launch back to the one that comes
  await expect(question).toBeVisible()

  const duplicate = await context.newPage()
  await duplicate.goto(page.url())
  const screen = duplicate.getByRole('dialog', { name: 'Open in another tab' })
  await expect(screen).toBeVisible()
  await screen.getByRole('button', { name: 'Try again' }).click()
  await expect(screen).toBeVisible()
  expect(await launchStored(page)).not.toBeNull()

  // The first tab goes: the launch is free again.
  await page.close()
  await screen.getByRole('button', { name: 'Try again' }).click()
  const again = duplicate.getByRole('dialog', { name: 'Keep the project in a folder?' })
  await again.getByRole('button', { name: 'Keep in browser' }).click()
  await expect(duplicate).toHaveURL(/\?project=[0-9a-f-]+$/)
  expect(await launchStored(duplicate)).toBeNull()
})

test('a project of the address that did not finish opening is opened again only on a click', async ({ page }) => {
  await launch(page)
  await waitForPhotos(page)
  // What a tab leaves that is reloaded, or stops, while it opens the project.
  await page.evaluate(() =>
    localStorage.setItem('websfm.ui.openingProject', new URLSearchParams(location.search).get('project')),
  )
  const question = page.getByRole('dialog', { name: 'Open the project again?' })
  for (let i = 0; i < 2; i++) {
    await page.reload()
    await expect(question).toBeVisible()
    expect(await photosOf(page)).toEqual([])
  }
  await question.getByRole('button', { name: 'Open again' }).click()
  await waitForPhotos(page)
})

test('an old launch record starts nothing and points back to the Hub', async ({ page }) => {
  const { requests } = await launch(page, { createdAt: new Date(Date.now() - 11 * 60_000).toISOString() })

  const screen = page.getByRole('dialog', { name: 'Start again from the Hub' })
  await expect(screen).toContainText('more than 10 minutes old')
  await expect(screen.getByRole('link', { name: 'Open DroneDB' })).toHaveAttribute('href', '/')
  await expect(page.locator('.project-picker')).toHaveCount(0)
  expect(requests).toEqual([])
})

test('a sign-out covers the page until the user is back, and another user sees only their own projects', async ({
  page,
  context,
}) => {
  await launch(page)
  await waitForPhotos(page)
  const address = page.url()

  // What a Hub tab does, seen by this one through the storage they share.
  const hubTab = await context.newPage()
  await hubTab.route(`${origin}/hub`, (route) => route.fulfill({ body: '<p>Hub</p>', contentType: 'text/html' }))
  await hubTab.goto(`${origin}/hub`)
  await hubTab.evaluate(() => localStorage.removeItem(`${location.origin}_jwt_token`))

  const cover = page.getByRole('dialog', { name: 'Sign in first' })
  await expect(cover).toContainText('The open project is kept')
  await expect(page.locator('#app')).toBeHidden()
  // A question that lies higher than the cover, as a run may ask one meanwhile.
  await page.evaluate(async () => {
    const { confirmDialog } = await import('/websfm/src/composables/useConfirmations.js')
    confirmDialog({ title: 'A question', message: 'of the application', confirmLabel: 'Yes' })
  })
  await expect(page.locator('.confirm-overlay')).toBeHidden()
  // No key reaches the application, wherever it is pressed.
  await page.mouse.click(5, 5)
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Escape', 'Control+k', 'Tab']) {
    await page.keyboard.press(key)
    expect(await page.evaluate(() => !!document.activeElement.closest('#app, .confirm-overlay')), key).toBe(false)
  }
  await expect(cover.getByRole('link', { name: 'Sign in to DroneDB' })).toBeFocused()

  // The same user again: the page goes on as it was, without a reload.
  await page.evaluate(() => (window.sameDocument = true))
  const signIn = (user) =>
    hubTab.evaluate((token) => localStorage.setItem(`${location.origin}_jwt_token`, token), tokenFor(user))
  await signIn(USER)
  await expect(cover).toHaveCount(0)
  await expect(page.locator('#app')).toBeVisible()
  await expect(page.locator('.confirm-overlay')).toBeVisible()
  await page.keyboard.press('Escape')
  expect(await page.evaluate(() => window.sameDocument)).toBe(true)
  expect((await photosOf(page)).length).toBe(PHOTOS.length)

  await hubTab.evaluate(() => localStorage.removeItem(`${location.origin}_jwt_token`))
  await expect(cover).toBeVisible()
  await signIn('user-2')

  // The page loads again for the new user, who has no project.
  await expect(page).not.toHaveURL(/project=/)
  await expect(page.getByRole('button', { name: 'Create project', exact: true })).toBeVisible()
  expect((await photosOf(page)).length).toBe(0)

  // The other user's address does not open it.
  await page.goto(address)
  await expect(page.locator('.toast', { hasText: 'belongs to another user' })).toBeVisible()
  expect((await photosOf(page)).length).toBe(0)
})
