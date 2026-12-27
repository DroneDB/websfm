import { test, expect } from './fixtures.js'
import { readdirSync, readFileSync } from 'node:fs'

// The committed saved project of each format this version opens
// (tests/fixtures/projects/v<n>/, made by scripts/fixtures/make-project-fixture.mjs) opens
// with everything it held, and a project of another format is refused with nothing of it
// changed (core/projectFormat.js).
const root = new URL('../fixtures/projects/', import.meta.url)
const versions = readdirSync(root).filter((d) => /^v\d+$/.test(d))

test('there is a saved project for the current format version', async () => {
  const { PROJECT_FORMAT_VERSION } = await import('../../src/core/projectFormat.js')
  expect(versions, `make one: node scripts/fixtures/make-project-fixture.mjs <work dir>`).toContain(
    `v${PROJECT_FORMAT_VERSION}`,
  )
})

for (const version of versions) {
  test(`a project saved in format ${version.slice(1)} opens with everything it held`, async ({ page }) => {
    test.setTimeout(120_000)
    const expected = JSON.parse(readFileSync(new URL(`${version}/expected.json`, root), 'utf8'))
    const bytes = readFileSync(new URL(`${version}/aukerman-5.websfm`, root))
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto('/')
    await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)

    await page.evaluate((b64) => {
      const bin = atob(b64)
      const u8 = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
      window.__fixture = new File([u8], 'aukerman-5.websfm')
    }, bytes.toString('base64'))
    // Not awaited: the open waits for the answer below.
    await page.evaluate(() => {
      document.querySelector('#app').__vue_app__._instance.setupState.importProjectFile(window.__fixture)
    })
    // Where folders are possible (Chromium) the open asks where to keep the project.
    if (await page.evaluate(() => typeof window.showDirectoryPicker === 'function')) {
      const ask = page.getByRole('dialog', { name: 'Open project file' })
      await ask.getByRole('button', { name: 'In this browser' }).click()
    }
    await expect(page.locator('.toast', { hasText: 'Project opened' })).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('.loading-overlay')).toHaveCount(0)

    const got = await page.evaluate(async () => {
      const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
      const { useImagesStore } = await import('/src/stores/useImagesStore.js')
      const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
      const { useGcpsStore } = await import('/src/stores/useGcpsStore.js')
      const { useScaleBarsStore } = await import('/src/stores/useScaleBarsStore.js')
      const { usePosesStore } = await import('/src/stores/usePosesStore.js')
      const { PROJECT_FORMAT_VERSION } = await import('/src/core/projectFormat.js')
      const opfs = await import('/src/utils/opfs.js')
      const projects = useProjectsStore()
      const recon = useReconstructionStore()
      const computed = (kind) => recon.clouds.find((c) => c.kind === kind && !c.imported && !c.derived)
      const sparse = recon.mainSparseCloud
      return {
        current: PROJECT_FORMAT_VERSION,
        savedAs: (await opfs.readProject(projects.currentProjectId)).formatVersion,
        crs: projects.currentCrs,
        images: useImagesStore().images.length,
        cameras: sparse?.cameras?.size ?? 0,
        sparsePoints: sparse?.points?.length ?? 0,
        densePoints: computed('dense')?.count ?? 0,
        meshTriangles: computed('mesh')?.count ?? 0,
        depthMaps: recon.depthMapCount,
        dem: recon.dem ? { width: recon.dem.width, height: recon.dem.height } : null,
        ortho: recon.ortho ? { width: recon.ortho.width, height: recon.ortho.height } : null,
        markers: useGcpsStore().gcps.filter((g) => g.role === 'marker').length,
        scaleBars: useScaleBarsStore().bars.length,
        poses: usePosesStore().poses.length,
        // The model keeps its own lens (displayFrame.js calibrationSnapshot).
        lens: sparse?.calibration
          ? { source: sparse.calibration.source, groups: sparse.calibration.groups?.length ?? 0 }
          : null,
      }
    })
    expect(got.savedAs).toBe(got.current)
    expect(got).toMatchObject({
      crs: expected.crs,
      images: expected.images,
      cameras: expected.cameras,
      sparsePoints: expected.sparsePoints,
      densePoints: expected.densePoints,
      meshTriangles: expected.meshTriangles,
      depthMaps: expected.depthMaps,
      dem: expected.dem,
      ortho: expected.ortho,
      markers: expected.markers,
      scaleBars: expected.scaleBars,
      poses: expected.poses,
    })
    expect(got.lens?.groups).toBe(1)
    expect(errors).toEqual([])
  })
}

// Every file of a project's folder: its path, size and a digest of its bytes.
const filesOf = (page, id) =>
  page.evaluate(async (id) => {
    const { getProjectDir } = await import('/src/utils/opfs/base.js')
    const out = {}
    const walk = async (dir, prefix) => {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'directory') await walk(handle, `${prefix}${name}/`)
        else {
          const bytes = await (await handle.getFile()).arrayBuffer()
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
          out[prefix + name] = `${bytes.byteLength}:${digest.join()}`
        }
      }
    }
    await walk(await getProjectDir(id), '')
    return out
  }, id)

// Upstream's (format 5) and a later build's.
for (const format of [5, 1001]) {
  test(`a project of format ${format} is not opened and not changed, and can start again from its photos`, async ({
    page,
  }) => {
    await page.goto('/')
    await page.waitForFunction(() => document.querySelector('#app')?.__vue_app__?._instance?.setupState)
    // A project of that format with one photo, in the project list.
    const id = await page.evaluate(async (format) => {
      const opfs = await import('/src/utils/opfs.js')
      const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
      const projects = useProjectsStore()
      const id = await projects.createProject('Old block', 'aerial', 'EPSG:32617')
      projects.endSwitch()
      const canvas = new OffscreenCanvas(64, 48)
      canvas.getContext('2d').fillRect(8, 8, 20, 20)
      await opfs.saveImage(id, 'photo-1', await canvas.convertToBlob({ type: 'image/jpeg' }))
      const old = await opfs.readProject(id)
      await opfs.updateProject(id, () => ({
        ...old,
        formatVersion: format,
        images: [{ id: 'a', uuid: 'photo-1', name: 'IMG_1.jpg' }],
      }))
      await projects.createProject('Current', 'aerial', 'EPSG:32617')
      projects.endSwitch()
      return id
    }, format)
    const before = await filesOf(page, id)
    await page.evaluate(
      (id) => document.querySelector('#app').__vue_app__._instance.setupState.handleSwitchProject(id),
      id,
    )
    const dialog = page.getByRole('dialog', { name: 'Project from another version' })
    await expect(dialog).toContainText(`project format ${format}`)
    await expect(dialog).toContainText('It was not changed.')
    await expect(dialog.getByRole('button', { name: 'Delete project' })).toBeVisible()
    expect(await filesOf(page, id)).toEqual(before)

    await dialog.getByRole('button', { name: 'Start again from the photos' }).click()
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
          const { useImagesStore } = await import('/src/stores/useImagesStore.js')
          return [useProjectsStore().currentProjectName, useImagesStore().images.map((im) => im.name)]
        }),
      )
      .toEqual(['Old block (imported)', ['IMG_1.jpg']])
    expect(await filesOf(page, id)).toEqual(before)
  })
}
