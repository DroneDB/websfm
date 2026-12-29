import { test, expect } from './fixtures.js'

// The WebGPU brute-force matcher (match.wgsl) against the WASM crate on planted
// descriptors (tests/bench/gpuMatchCheck.js): floats, and stored bytes, whose matches and
// distances must be the crate's own, with the packed dot product and with the shifts that
// stand in for it in a browser without it. Runs on Chrome's software WebGPU (SwiftShader)
// like the depth-map check; scripts/bench/checks/gpu-match-check.mjs runs these cases and
// larger ones on this machine's GPU.
test('the WebGPU matcher finds the WASM matcher’s pairs with both byte kernels', async ({
  browserName,
  playwright,
  baseURL,
}) => {
  test.skip(browserName !== 'chromium', 'WebGPU on a software adapter is a Chromium flag')
  test.setTimeout(300_000)
  const browser = await playwright.chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader'],
  })
  try {
    const page = await browser.newPage({ baseURL })
    for (const shifts of [false, true]) {
      await page.goto('/tests/bench/gpuMatchCheck.html')
      await page.waitForFunction(() => window.checkReady === true, null, { timeout: 60_000 })
      const r = await page.evaluate((o) => window.check(o), { software: true, shifts })
      expect(r.adapter, 'a WebGPU adapter').toBeTruthy()
      expect(r.begin).toBe('ok')
      expect(r.byteDot, 'the byte kernel of this run').toBe(shifts ? 'shifts' : 'dot4U8Packed')
      expect(r.cases.length).toBeGreaterThan(0)
      expect(r.again, 'pairs made again').toEqual({ retries: 0, unproven: 0 })
      for (const c of r.cases) {
        expect(c.ok, `${c.nA}×${c.nB} ${c.kind}: WASM ${c.cpu} / GPU ${c.gpu}${c.err ? `, ${c.err}` : ''}`).toBe(true)
      }
    }
  } finally {
    await browser.close()
  }
})
