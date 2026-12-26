import { test, expect } from './fixtures.js'

// No octree build runs beside a processing step: one that runs when the step starts is
// stopped, its files leave OPFS, and it is built again after the step.

test('a mesh run stops the octree build, whose files go, and the build starts again', async ({ page }) => {
  test.setTimeout(180_000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/')
  await page.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.locator('.loading-overlay')).toHaveCount(0)

  const during = await page.evaluate(async () => {
    const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
    const { useProjectsStore } = await import('/src/stores/useProjectsStore.js')
    const opfs = await import('/src/utils/opfs.js')
    const store = useReconstructionStore()
    const pid = useProjectsStore().currentProjectId

    async function names(dir) {
      const out = []
      for await (const name of dir.keys()) out.push(name)
      return out
    }
    async function octreeFiles() {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('websfm')
      const tmp = await root.getDirectoryHandle('tmp', { create: true })
      return { lod: await names(await opfs.lodDir(pid)), tmp: await names(tmp) }
    }

    // A small closed surface with normals: the step that runs beside the build.
    const m = 20_000
    const pos = new Float64Array(3 * m),
      nrm = new Float32Array(3 * m)
    for (let i = 0; i < m; i++) {
      const z = 1 - (2 * (i + 0.5)) / m,
        r = Math.sqrt(1 - z * z),
        a = i * 2.399963
      nrm.set([r * Math.cos(a), r * Math.sin(a), z], 3 * i)
      pos.set([10 * nrm[3 * i], 10 * nrm[3 * i + 1], 10 * z], 3 * i)
    }
    store.importCloud({ count: m, pos, nrm }, 'sphere.ply')
    const sphere = store.clouds.at(-1)

    // Past the size the background build starts at.
    const n = 4_500_000
    const big = new Float64Array(3 * n)
    let s = 7
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647
    for (let i = 0; i < n; i++) big.set([100 + rnd() * 1000, rnd() * 1000, rnd() * 5], 3 * i)
    store.importCloud({ count: n, pos: big }, 'big.las')

    // The build is running once it has its temporary folder.
    let before
    for (;;) {
      before = await octreeFiles()
      if (before.tmp.some((name) => name.startsWith('build-'))) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const builtBefore = store.clouds.some((c) => c.lod)

    // The mesh reports its first progress once the build has stopped.
    let listing
    await store.generateMesh({ sourceId: sphere.id, depth: 6, tiles: 'off' }, () => (listing ??= octreeFiles()))
    return { builtBefore, during: await listing, meshes: store.clouds.filter((c) => c.kind === 'mesh').length }
  })

  expect(during.builtBefore).toBe(false)
  expect(during.meshes).toBe(1)
  expect(during.during).toEqual({ lod: [], tmp: [] })

  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { useReconstructionStore } = await import('/src/stores/useReconstructionStore.js')
          return useReconstructionStore().clouds.find((c) => c.count === 4_500_000).lod?.points ?? 0
        }),
      { timeout: 120_000 },
    )
    .toBe(4_500_000)
  expect(errors).toEqual([])
})
