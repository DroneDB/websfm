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

/** `jpeg` with a GPS position in its EXIF, 300 m high. */
function withGps(jpeg, [lat, lon]) {
  const tiff = Buffer.alloc(148)
  const entry = (at, tag, type, count, value) => {
    tiff.writeUInt16LE(tag, at)
    tiff.writeUInt16LE(type, at + 2)
    tiff.writeUInt32LE(count, at + 4)
    if (typeof value === 'string') tiff.write(value, at + 8, 'latin1')
    else tiff.writeUInt32LE(value, at + 8)
  }
  // The degrees as one fraction, minutes and seconds 0.
  const degrees = (at, value) =>
    [Math.round(Math.abs(value) * 1e6), 1e6, 0, 1, 0, 1].forEach((n, i) => tiff.writeUInt32LE(n, at + i * 4))
  tiff.write('II*\0', 0, 'latin1')
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(1, 8)
  entry(10, 0x8825, 4, 1, 26)
  tiff.writeUInt16LE(5, 26)
  entry(28, 1, 2, 2, lat < 0 ? 'S' : 'N')
  entry(40, 2, 5, 3, 92)
  entry(52, 3, 2, 2, lon < 0 ? 'W' : 'E')
  entry(64, 4, 5, 3, 116)
  entry(76, 6, 5, 1, 140)
  degrees(92, lat)
  degrees(116, lon)
  tiff.writeUInt32LE(300, 140)
  tiff.writeUInt32LE(1, 144)
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const head = Buffer.from([0xff, 0xe1, 0, 0])
  head.writeUInt16BE(exif.length + 2, 2)
  return Buffer.concat([jpeg.subarray(0, 2), head, exif, jpeg.subarray(2)])
}

/** Small real JPEGs, one per path, drawn by the browser; `gps(i)` → [lat, lon] of one. */
async function makePhotos(page, gps) {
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
  return new Map(
    PHOTOS.map((path, i) => {
      const jpeg = Buffer.from(urls[i].split(',')[1], 'base64')
      return [path, gps ? withGps(jpeg, gps(i)) : jpeg]
    }),
  )
}

/**
 * A signed-in browser with a launch record and a Registry that serves its photos.
 * `answer(path, nth, route)` may take a download over; it returns true when it did.
 * `size`: what the record says of every photo. `gps(i)`: the position in the EXIF of one.
 */
async function launch(
  page,
  { answer, gcpFile = null, createdAt = new Date().toISOString(), record = true, size = null, gps = null } = {},
) {
  const files = await makePhotos(page, gps)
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

const OHIO = (i) => [41.3 + i * 1e-4, -81.75]

const crsOf = (page) =>
  page.evaluate(async () => {
    const { useProjectsStore } = await import('/websfm/src/stores/useProjectsStore.js')
    return useProjectsStore().currentCrs
  })

test('a launched project is in the UTM zone of its photos, and can be georeferenced by them', async ({ page }) => {
  await launch(page, { gps: OHIO })
  await waitForPhotos(page)

  await expect.poll(() => crsOf(page)).toBe('EPSG:32617')
  const notice = page.locator('.hub-banner', { hasText: 'WGS 84 / UTM zone 17N, from the GPS of the photos' })
  await expect(notice).toBeVisible()
  // Part of the launch, not work of the user.
  await expect.poll(() => asksBeforeClosing(page)).toBe(false)

  // A model of the photos stands in for a run; the dialog is the real one.
  await page.evaluate(async () => {
    const { useReconstructionStore } = await import('/websfm/src/stores/useReconstructionStore.js')
    const { useImagesStore } = await import('/websfm/src/stores/useImagesStore.js')
    const { useModalsStore } = await import('/websfm/src/stores/useModalsStore.js')
    const R = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
    const cameras = new Map(useImagesStore().images.map(({ uuid }, i) => [uuid, { R, t: [i, i * i, 0] }]))
    const reconstruction = useReconstructionStore()
    reconstruction.clouds = [{ id: 'm', kind: 'sparse', name: 'Model', createdAt: 1, cameras, points: [] }]
    reconstruction.mainSparseId = 'm'
    useModalsStore().georeferenceOpen = true
  })
  const method = page.getByRole('dialog', { name: 'Georeference' }).getByRole('radio', { name: /Transform only/ })
  await expect(method).toBeEnabled()
  await page.keyboard.press('Escape')

  // What the user takes instead stays, and the notice of the first choice goes.
  await page.evaluate(async () => {
    const { useProjectsStore } = await import('/websfm/src/stores/useProjectsStore.js')
    const projects = useProjectsStore()
    await projects.setProjectCrs(projects.currentProjectId, 'EPSG:4326')
  })
  await expect(notice).toHaveCount(0)
  await page.reload()
  await waitForPhotos(page)
  expect(await crsOf(page)).toBe('EPSG:4326')
})

test('the notices cover no control of the application', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.storage.persisted = async () => false
    navigator.storage.persist = async () => false
  })
  await launch(page, { gps: OHIO })
  await waitForPhotos(page)
  const notices = page.locator('.hub-banner')
  await expect(notices).toHaveCount(2)

  for (const theme of ['dark', 'light']) {
    await page.evaluate((name) => (document.documentElement.dataset.theme = name), theme)
    for (const width of [1280, 1600]) {
      await page.setViewportSize({ width, height: 800 })
      // A click fails when something else lies at the middle of the tab.
      for (const tab of await page.locator('.ribbon [role="tab"]').all()) {
        await tab.click()
        await expect(tab).toHaveAttribute('aria-selected', 'true')
      }
      const box = await page.locator('.app').boundingBox()
      expect(Math.round(box.y + box.height)).toBe(800)
      const last = await notices.last().boundingBox()
      expect(box.y).toBeGreaterThanOrEqual(last.y + last.height)
    }
  }

  // The keyboard meets them first, one after the other.
  await page.evaluate(() => document.activeElement.blur())
  const dismiss = notices.getByRole('button', { name: 'Dismiss' })
  await dismiss.first().focus()
  await page.keyboard.press('Tab')
  await expect(dismiss.last()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(notices).toHaveCount(1)
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => !!document.activeElement.closest('.ribbon'))).toBe(true)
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

test('a launch is opened by one tab, also while it waits for an answer', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'folders on disk, which it asks about, are Chromium-only')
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
