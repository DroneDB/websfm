import { test, expect } from './fixtures.js'

// The WebGPU PatchMatch kernel (patchmatch.wgsl) against the truth on the synthetic cases
// the Rust kernel is held to on every push (tests/bench/patchmatchCases.js,
// src/core/dense/patchmatchQuality.test.js), and its cost against the Rust cost of the
// same planes. Runs on Chrome's software WebGPU (SwiftShader), which needs no GPU: a
// runner has none. It filters textures in exact f32, so its cost matches the Rust cost to
// ~1e-6 (median difference), and MAX_COST_DIFF catches drift between the kernels far
// smaller than a hardware GPU's rounding would hide (DENSE_TUNING.gpuCheckWarn;
// scripts/bench/checks/gpu-depth-check.mjs runs these cases on this machine's GPU).
const MAX_COST_DIFF = 1e-5

test('the WebGPU depth-map kernel reaches the Rust kernel’s bounds', async ({ browserName, playwright, baseURL }) => {
  test.skip(browserName !== 'chromium', 'WebGPU on a software adapter is a Chromium flag')
  test.setTimeout(300_000)
  const browser = await playwright.chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader'],
  })
  try {
    const page = await browser.newPage({ baseURL })
    await page.goto('/tests/bench/gpuDepthCheck.html')
    await page.waitForFunction(() => window.checkReady === true, null, { timeout: 60_000 })
    const r = await page.evaluate(() => window.check({ software: true }))
    expect(r.adapter, 'a WebGPU adapter').toBeTruthy()
    expect(r.cases.length).toBeGreaterThan(0)
    for (const c of r.cases) {
      expect(c.failures, `${c.label}${c.err ? `: ${c.err}` : ''}`).toEqual([])
      expect(c.check.median, `${c.label}: cost against the Rust cost`).toBeLessThan(MAX_COST_DIFF)
    }
  } finally {
    await browser.close()
  }
})

// The depth worker's op, Full method, both passes: what a helper worker does, the second map
// in flight and the planes kept on the GPU change no byte of depth, cost, colour or normal.
test('a Full depth run makes the same maps with helpers and kept planes as without', async ({
  browserName,
  playwright,
  baseURL,
}) => {
  test.skip(browserName !== 'chromium', 'WebGPU on a software adapter is a Chromium flag')
  test.setTimeout(600_000)
  const browser = await playwright.chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader'],
  })
  try {
    const page = await browser.newPage({ baseURL })
    await page.goto('/tests/bench/gpuDepthRun.html')
    await page.waitForFunction(() => window.runReady === true, null, { timeout: 60_000 })
    const run = (variant) => page.evaluate((v) => window.run(v), variant)
    const plain = await run({ helpers: 0, gpuCacheBytes: 0 })
    expect(plain, 'a WebGPU adapter').toBeTruthy()
    expect(plain.digests).toHaveLength(2 * 6 * 4)
    // No plane kept, a few (so that planes are dropped as the run goes), and all of them.
    for (const gpuCacheBytes of [0, 150_000, 512 * 1024 ** 2]) {
      const r = await run({ helpers: 3, gpuCacheBytes })
      const said = r.log.join('\n')
      // As many helpers as the plan has, which follows the processors of the computer.
      const planned = said.match(/beside the plan, (\d+) helpers?/)?.[1]
      expect(Number(planned), 'helpers planned').toBeGreaterThan(0)
      expect(said, 'helpers that loaded').toContain(`maps finished on ${planned} helper worker`)
      expect(said).toMatch(/two maps in flight/)
      expect(said).not.toMatch(/did not load|stopped|done on the depth worker|GPU error/)
      expect(r.digests, `with ${gpuCacheBytes} bytes of planes on the GPU`).toEqual(plain.digests)
    }
  } finally {
    await browser.close()
  }
})
