import { test, expect } from './fixtures.js'
import { createServer } from 'vite'

// Publish to DroneDB in the Hub build, against a stand-in for the Registry (page.route):
// the question about a file that is there, a file that fails and is retried alone, and the
// link to the folder. The Hub build is a build-time flag, so this has a dev server of its own.

let server
let origin

test.beforeAll(async () => {
  process.env.VITE_HUB_BUILD = '1'
  server = await createServer({
    // Its own optimized dependencies: the upstream server has other defines and stubs.
    cacheDir: 'node_modules/.vite-hub-publish',
    server: { host: '127.0.0.1', port: Number(process.env.PW_PORT || 4179) + 200 + test.info().workerIndex },
    logLevel: 'error',
  })
  await server.listen()
  origin = new URL(server.resolvedUrls.local[0]).origin
})

test.afterAll(async () => {
  await server?.close()
  delete process.env.VITE_HUB_BUILD
})

const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = `${part({ alg: 'HS256' })}.${part({ unique_name: 'user-1', exp: Math.floor(Date.now() / 1000) + 86_400 })}.sig`

// The development server gives each export worker its modules one by one: seconds when the
// machine is idle, far more when other suites run beside this one.
const MAKING = { timeout: 60_000 }

test('asks before it replaces a file, retries only what failed and links the folder', async ({ page }) => {
  test.setTimeout(180_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(
    ({ token }) => {
      localStorage.setItem(`${location.origin}_jwt_token`, token)
      // What each upload sends: the request body of a file is not visible to the route.
      const send = window.fetch
      window.uploads = []
      window.fetch = (url, init) => {
        const form = init?.body instanceof FormData ? init.body : null
        if (form?.get('file')) window.uploads.push([form.get('path'), form.get('overwrite')])
        return send(url, init)
      }
    },
    { token },
  )

  let folder = ''
  let failing = true
  await page.context().route(
    (url) => url.origin === origin && /^\/(orgs|users)\//.test(url.pathname),
    async (route) => {
      const request = route.request()
      const { pathname } = new URL(request.url())
      // A dsm.tif is there already, and nothing else.
      if (pathname.endsWith('/search')) {
        const body = request.postData() ?? ''
        return route.fulfill({ json: body.includes('dsm.tif\r\n') ? [{ path: `${folder}/dsm.tif` }] : [] })
      }
      if (!pathname.endsWith('/obj')) return route.fulfill({ status: 404 })
      const path = await page.evaluate(() => window.uploads.at(-1)[0])
      if (failing && path.endsWith('.laz'))
        return route.fulfill({ status: 400, json: { detail: 'The disk is read-only' } })
      return route.fulfill({ status: 201, json: { path, size: 1 } })
    },
  )

  await page.goto(origin)
  await page.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.locator('.loading-overlay')).toHaveCount(0)
  folder = await page.evaluate(async () => {
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
    const projects = useProjectsStore()
    await projects.setDatasetLink(projects.currentProjectId, { org: 'acme', ds: 'site' })
    const recon = useReconstructionStore()
    const pos = new Float64Array([0, 0, 0, 1, 0, 0.5, 0, 1, 1, 1, 1, 1.5])
    recon.importCloud({ nVerts: 4, count: 4, pos, col: new Uint8Array(12).fill(200) }, 'cloud.ply')
    // As the project's own dense cloud: imported data is not published.
    recon.clouds.find((c) => c.kind === 'dense').imported = false
    recon.rasterProducts.push({
      id: 'dem-1',
      kind: 'dem',
      name: 'Surface',
      points: 'all',
      crs: 'EPSG:32633',
      width: 4,
      height: 4,
      gsd: 1,
      originX: 500000,
      originY: 5000000,
      data: new Float32Array(16).fill(12),
      createdAt: Date.now(),
    })
    return `local_processing/${projects.currentProjectName}`
  })

  await page.getByRole('tab', { name: 'Export', exact: true }).click()
  await page.getByRole('button', { name: /Publish to\s+DroneDB/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Publish to DroneDB' })
  await expect(dialog.getByLabel('Folder in the dataset')).toHaveValue(folder)
  await expect(dialog.locator('tr[data-kind="dsm"] input')).toBeChecked()
  await expect(dialog.locator('tr[data-kind="cloud"] input')).toBeChecked()
  await dialog.getByRole('button', { name: 'Publish', exact: true }).click()

  // Nothing is sent before the answer.
  const question = dialog.locator('[data-unit="dsm"]')
  await expect(question).toContainText(`${folder}/dsm.tif`)
  expect(await page.evaluate(() => window.uploads)).toEqual([])
  const go = dialog.getByRole('button', { name: 'Continue', exact: true })
  await expect(go).toBeDisabled()
  await question.getByRole('button', { name: 'Replace', exact: true }).click()
  await go.click()

  const rows = dialog.locator('li[data-state]')
  await expect(rows.filter({ hasText: 'point_cloud.laz' })).toHaveAttribute('data-state', 'failed', MAKING)
  await expect(rows.filter({ hasText: 'point_cloud.laz' })).toContainText('The disk is read-only')
  await expect(rows.filter({ hasText: 'dsm.tif' })).toHaveAttribute('data-state', 'done')

  failing = false
  await dialog.getByRole('button', { name: 'Retry failed' }).click()
  await expect(dialog).toContainText('Everything is in the dataset.', MAKING)
  expect(await page.evaluate(() => window.uploads)).toEqual([
    [`${folder}/dsm.tif`, 'true'],
    [`${folder}/point_cloud.laz`, 'false'],
    [`${folder}/point_cloud.laz`, 'false'],
  ])
  const link = dialog.getByRole('link', { name: 'Open the folder in DroneDB' })
  await expect(link).toHaveAttribute(
    'href',
    `/r/acme/site/files/${folder.split('/').map(encodeURIComponent).join('/')}`,
  )
  await expect(link).toHaveAttribute('rel', 'noopener')
  await expect(link).toHaveAttribute('target', '_blank')
  expect(errors).toEqual([])
})
