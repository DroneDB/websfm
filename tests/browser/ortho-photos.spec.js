import { test, expect } from './fixtures.js'

// Build Orthophoto over the worker pool, on photos and depth maps of a flat field: each photo
// is decoded once whatever the memory, a small budget keeps the photos in temporary files
// with the same result, and the files are gone after the run, a Cancel, or a tab that closed.

const install = async (page) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(page.locator('.loading-overlay')).toHaveCount(0)
  await page.evaluate(async () => {
    const { createProductRuns } = await import('/src/stores/reconstruction/productRuns.js')
    const { encodeCost, encodeDepth } = await import('/src/core/dense/depthMapCodec.js')
    const client = await import('/src/workers/computeClient.js')
    const opfs = await import('/src/utils/opfs.js')
    const { orthoSpillFolder } = await import('/src/utils/opfs/orthoSpill.js')

    // Twelve photos of 2,400 × 1,800 px, 100 m above a field of 240 × 150 m, in two rows.
    const W = 2400,
      H = 1800,
      F = 2400,
      SCALE = 0.25,
      UP = 100
    const maps = [],
      images = [],
      cameras = new Map()
    for (let k = 0; k < 12; k++) {
      const x = -100 + (k % 6) * 40,
        y = k < 6 ? 30 : -30
      const canvas = new OffscreenCanvas(W, H),
        g = canvas.getContext('2d')
      g.fillStyle = `hsl(${k * 30} 60% 50%)`
      g.fillRect(0, 0, W, H)
      for (let i = 0; i < 900; i++) {
        g.fillStyle = `hsl(${(k * 30 + i * 7) % 360} 60% ${30 + (i % 5) * 10}%)`
        g.fillRect((i * 797) % W, (i * 1033) % H, 60, 45)
      }
      const uuid = `photo-${k}`
      const url = URL.createObjectURL(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 }))
      const pose = {
        R: [
          [1, 0, 0],
          [0, -1, 0],
          [0, 0, -1],
        ],
        t: [-x, y, UP],
      }
      images.push({ id: uuid, uuid, name: `${uuid}.jpg`, url, meta: { width: W, height: H } })
      cameras.set(uuid, { ...pose, K: { fx: F, fy: F, cx: W / 2 - 0.5, cy: H / 2 - 0.5 } })
      const w = W * SCALE,
        h = H * SCALE,
        n = w * h
      maps.push({
        uuid,
        name: `${uuid}.jpg`,
        width: w,
        height: h,
        K: { fx: F * SCALE, fy: F * SCALE, cx: w / 2 - 0.5, cy: h / 2 - 0.5 },
        ...pose,
        files: {
          depth: new Blob([encodeDepth(new Float32Array(n).fill(UP))]),
          cost: new Blob([encodeCost(new Float32Array(n))]),
          rgb: new Blob([new Uint8Array(3 * n).fill(120)]),
        },
      })
    }
    const side = [240, 150]
    const dem = {
      width: side[0],
      height: side[1],
      gsd: 1,
      originX: -120,
      originY: 75,
      data: new Float32Array(side[0] * side[1]),
      mask: new Uint8Array(side[0] * side[1]).fill(1),
      frame: { origin: [0, 0, 0], east: [1, 0, 0], north: [0, 1, 0], up: [0, 0, 1], crs: 'local', unit: 'm' },
    }
    const lines = []
    let made = null
    const runs = createProductRuns({
      activeRegion: () => null,
      putRasterProduct: (r) => (made = { ...r, name: 'Orthophoto' }),
      dem: { value: dem },
      demSource: { value: null },
      depthMapInput: async () => ({ streamed: true, maps }),
      effectiveFrameSpec: async () => ({ source: 'local', frameSpec: dem.frame }),
      frameModelFor: { value: () => ({}) },
      frameStampOf: () => null,
      images: { value: images },
      imagesStore: { whenComputeReady: async () => {} },
      isPersisting: () => true,
      log: (text, level) => lines.push(`${level}: ${text}`),
      mainSparseCloud: { value: { id: 's', cameras, points: [] } },
      meshCloud: { value: null },
      ortho: { value: null },
      orthoSurfaces: { value: [{ id: 'dem', available: true }] },
      projects: { currentProjectId: 'p' },
      reconStatus: { value: 'idle' },
      saveProductRecord: () => {},
      sparseCameras: { value: cameras },
      withPreviewUrl: (r) => r,
    })
    const tmp = async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('websfm')
      const dir = await root.getDirectoryHandle('tmp', { create: true })
      const names = []
      for await (const name of dir.keys()) if (name.startsWith('ortho-')) names.push(name)
      return names
    }
    const digest = async () => {
      const { fromBlob } = await import('/node_modules/geotiff/dist-module/geotiff.js')
      const image = await (await fromBlob(made.cog)).getImage(0)
      const cells = await image.readRasters({ interleave: true })
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', cells))
      return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('')
    }
    window.__ortho = {
      tmp,
      lines,
      client,
      prune: () => opfs.pruneLodFiles('p', () => new Set()),
      spillFolder: orthoSpillFolder,
      async run(settings) {
        lines.length = 0
        made = null
        await runs.generateOrtho({
          surface: 'dem',
          crs: 'local',
          gsd: 0.06,
          depthTolRel: 0.02,
          maxCost: Infinity,
          blend: 'mosaic',
          seamline: 'graphcut',
          seamBlend: 'multiband',
          colourBalance: true,
          fillRadius: 2,
          fillMethod: 'idw',
          ...settings,
        })
        return { lines: [...lines], digest: made && (await digest()) }
      },
    }
  })
}
const colourLine = (r) => r.lines.find((l) => l.includes('colour from the source photos'))

test('an orthophoto decodes each photo once, in memory or in files, with the same result', async ({ page }) => {
  test.setTimeout(180_000)
  await install(page)
  for (const blend of ['mosaic', 'average']) {
    const run = (bytes, more) =>
      page.evaluate((s) => window.__ortho.run(s), { blend, memBudgetBytes: bytes, ramBudgetBytes: bytes, ...more })
    // Too little for any plan: refused, with what the smallest one takes.
    const none = await run(2 ** 20)
    expect(none.lines.at(-1)).toMatch(/^error: Orthophoto failed: /)
    const least = Number(/(\d+) MB/.exec(none.lines.at(-1))[1])
    const roomy = await run(8 * 2 ** 30)
    expect(colourLine(roomy)).toContain('12 photo decodes for 12 photos used')
    expect(colourLine(roomy)).not.toContain('temporary files')
    const tight = await run((least + 4) * 2 ** 20)
    expect(colourLine(tight), tight.lines.join('\n')).toContain('12 photo decodes for 12 photos used')
    expect(colourLine(tight)).toMatch(/\d+ kept in temporary files/)
    expect(tight.digest).toBe(roomy.digest)
    await expect.poll(() => page.evaluate(() => window.__ortho.tmp())).toEqual([])
    const one = await run(2 ** 30, { orthoWorkers: 1 })
    expect(colourLine(one)).toContain('12 photo decodes for 12 photos used')
    expect(one.digest).toBe(roomy.digest)
  }
})

test('an orthophoto whose photos fit neither in memory nor in storage does not start, and says what they need', async ({
  page,
}) => {
  test.setTimeout(120_000)
  // Enough compute workers for a plan with several of them (fixtures.js can give a page two): a
  // run in one worker asks the storage that this worker sees, not the one set here.
  await page.addInitScript(() => localStorage.setItem('websfm.compute.workerCount', '4'))
  await install(page)
  const lines = await page.evaluate(async () => {
    navigator.storage.estimate = async () => ({ usage: 0, quota: 2 ** 20 })
    const bytes = 480 * 2 ** 20
    return (await window.__ortho.run({ blend: 'average', memBudgetBytes: bytes, ramBudgetBytes: bytes })).lines
  })
  expect(lines.at(-1)).toMatch(/^error: .*need about [\d.]+ MB of browser storage.*1\.0 MB of it is free/)
  await expect.poll(() => page.evaluate(() => window.__ortho.tmp())).toEqual([])
})

test('a cancelled orthophoto leaves no photo behind, and what a closed tab left goes at the next open', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await install(page)
  const lines = await page.evaluate(async () => {
    const { run, tmp, client } = window.__ortho
    client.resetRun()
    const running = run({ blend: 'average', memBudgetBytes: 480 * 2 ** 20, ramBudgetBytes: 480 * 2 ** 20 })
    while (!(await tmp()).length) await new Promise((resolve) => setTimeout(resolve, 5))
    client.stopRun()
    const out = await running
    client.resetRun()
    return out.lines
  })
  expect(lines.at(-1)).not.toMatch(/^error/)
  expect(lines.some((l) => l.includes('Orthophoto cancelled'))).toBe(true)
  await expect.poll(() => page.evaluate(() => window.__ortho.tmp())).toEqual([])

  // A folder nobody holds goes with the next prune; one a run holds stays.
  const left = await page.evaluate(async () => {
    const { tmp, prune, spillFolder } = window.__ortho
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('websfm')
    const dir = await root.getDirectoryHandle('tmp', { create: true })
    const held = spillFolder()
    await dir.getDirectoryHandle(held.name, { create: true })
    await dir.getDirectoryHandle('ortho-of-a-closed-tab', { create: true })
    await prune()
    const names = await tmp()
    await held.remove()
    return { held: held.name, names, after: await tmp() }
  })
  expect(left.names).toEqual([left.held])
  expect(left.after).toEqual([])
})
