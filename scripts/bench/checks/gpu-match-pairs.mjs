// Many pairs on the GPU, each compared with the processor: finds a GPU that is right on one
// pair and wrong on others (tests/bench/gpuMatchPairs.js). Exit 1 when a pair is wrong, or when
// the GPU left out work that the matcher then had it do again.
//
//   node scripts/bench/checks/gpu-match-pairs.mjs [--headed] ['<options as JSON>' …]
//
// Each JSON is one case, in a page of its own (default: the app's load). $WEBSFM_BENCH_CHROME
// names the browser on a computer without an installed Chrome.
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { repo } from '../lib/paths.mjs'

const port = 4192
const url = `http://127.0.0.1:${port}/tests/bench/gpuMatchPairs.html`
const vite = spawn(
  process.execPath,
  [join(repo, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { cwd: repo, stdio: 'ignore' },
)
const cases = process.argv
  .slice(2)
  .filter((a) => a.startsWith('{'))
  .map((a) => JSON.parse(a))
let code = 0
try {
  for (let t0 = Date.now(); ;) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      break
    if (Date.now() - t0 > 60_000) throw new Error('vite did not start')
    await new Promise((r) => setTimeout(r, 300))
  }
  const exe = process.env.WEBSFM_BENCH_CHROME
  const browser = await chromium.launch({
    ...(exe ? { executablePath: exe } : { channel: 'chrome' }),
    headless: !process.argv.includes('--headed'),
    args: [
      ...['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
      ...(process.platform === 'linux' ? ['--enable-features=Vulkan', '--use-angle=vulkan'] : []),
    ],
  })
  for (const { label, ...options } of cases.length ? cases : [{}]) {
    const page = await browser.newPage()
    await page.goto(url)
    await page.waitForFunction(() => window.checkReady === true, null, { timeout: 60_000 })
    const r = await page
      .evaluate((o) => window.run(o), options)
      .catch((e) => ({ error: e.message.split('\n')[0], wrong: [] }))
    const said =
      r.error ??
      r.reason ??
      `${r.adapter}, ${r.dot}, ${r.wrong.length} of ${r.pairs} pairs wrong, ${r.ms} ms, slowest answer ${r.slowestMs} ms, ${r.retries} retries, ${r.unproven} left out`
    console.log(`${label ?? JSON.stringify(options)}: ${said}`)
    for (const w of r.wrong.slice(0, 6)) console.log(`   ${JSON.stringify(w)}`)
    if (r.error || r.reason || r.wrong.length || r.unproven) code = 1
    await page.close()
  }
  await browser.close()
} finally {
  vite.kill()
}
process.exit(code)
