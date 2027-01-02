import { test, expect } from './fixtures.js'

// Past the ArrayBuffer limits (core/bigArray.js, dev/planning/plan-past-browser-limits.md):
// the page's capabilities, a shared array handed to a worker without a copy, and the other
// Poisson builds, Memory64 (src/wasm/mesh-64) and threaded (src/wasm/mesh-mt), giving the
// same mesh as the 32-bit one.

// Shared memory needs cross-origin isolation (COEP require-corp, vite.config.js), which
// WebKit, Safari's engine, gets as well.
test('wasm memories: Memory64 and shared memory are there, and a shared array reaches a worker uncopied', async ({
  page,
}) => {
  await page.goto('/tests/browser/harness.html')
  const r = await page.evaluate(async () => {
    const { bigArrayCaps, shareableArray } = await import('/src/core/bigArray.js')
    const caps = bigArrayCaps()
    const a = shareableArray(Float32Array, 1000, { maxPlainBytes: 0 })
    const src = `onmessage = (e) => { e.data[7] = 42; postMessage(e.data.length) }`
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
    const len = await new Promise((resolve) => {
      w.onmessage = (e) => resolve(e.data)
      w.postMessage(a)
    })
    w.terminate()
    return { caps, len, seen: a[7] }
  })
  expect(r.caps.memory64).toBe(true)
  expect(r.caps.shared).toBe(true)
  expect(r.caps.maxShareableBytes).toBe(16 * 2 ** 30)
  expect(r.len).toBe(1000)
  expect(r.seen).toBe(42)
})

// Run in the page: a rough terrain of 20,000 points.
const terrain = () => {
  const N = 20000
  let s = 7
  const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32
  const pos = new Float32Array(3 * N),
    nrm = new Float32Array(3 * N)
  for (let i = 0; i < N; i++) {
    const x = rnd() * 100,
      y = rnd() * 100
    const gx = (5 / 7) * Math.cos(x / 7) * Math.cos(y / 9),
      gy = (-5 / 9) * Math.sin(x / 7) * Math.sin(y / 9)
    const m = Math.hypot(gx, gy, 1)
    pos.set([x, y, 5 * Math.sin(x / 7) * Math.cos(y / 9)], 3 * i)
    nrm.set([-gx / m, -gy / m, 1 / m], 3 * i)
  }
  return { pos, nrm }
}

// Run in the page: the mesh of `cloud` from the build at `path`, on one thread.
const meshOf = async ({ path, cloud }) => {
  // The terrain keeps what few points measure too (nearKeep, up), so every build runs that.
  const mod = await import(path)
  await mod.default()
  const me = mod.PoissonMesher.build(cloud.pos, cloud.nrm, new Float32Array(0), 7, 4)
  for (let L = me.num_layers(), i = 0; i < L; i++) me.solve_step()
  const bytes = me.finish(0, 0.1, 0.05, 0.01, 0, 10, Float64Array.of(0, 0, 1), new Float64Array(0))
  me.free()
  return bytes
}

// The cases below run these two in the page, as their source.
const inPage = `const terrain = ${terrain}\nconst meshOf = ${meshOf}`

test('the Memory64 Poisson build gives the 32-bit build’s mesh, byte for byte', async ({ page }) => {
  test.setTimeout(300_000)
  await page.goto('/tests/browser/harness.html')
  await page.addScriptTag({ content: inPage })
  const r = await page.evaluate(async () => {
    const cloud = terrain()
    const a = await meshOf({ path: '/src/wasm/mesh/mesh.js', cloud })
    const b = await meshOf({ path: '/src/wasm/mesh-64/mesh.js', cloud })
    return { bytes: a.length, same: a.length === b.length && a.every((v, i) => v === b[i]) }
  })
  expect(r.bytes).toBeGreaterThan(1000)
  expect(r.same).toBe(true)
})

// The solve is asked of the threaded build itself (workers/ops/meshThreads.js), which rejects
// where the app would go on with one thread; and a page of this server can have threads.
test('the threaded Poisson build gives the same mesh on 2 and on 8 threads', async ({ page }) => {
  test.setTimeout(300_000)
  await page.goto('/tests/browser/harness.html')
  await page.addScriptTag({ content: inPage })
  const r = await page.evaluate(async () => {
    const { solveOnThreads, threadCount } = await import('/src/workers/ops/meshThreads.js')
    const cloud = terrain()
    const plain = await meshOf({ path: '/src/wasm/mesh/mesh.js', cloud })
    const args = { ...cloud, depth: 7, screening: 4, trimDist: 0 }
    Object.assign(args, {
      densityRatio: 0.1,
      holeAreaRatio: 0.05,
      minComponentShare: 0.01,
      nearKeep: 10,
      up: [0, 0, 1],
    })
    const same = []
    for (const threads of [2, 8]) {
      const { bytes } = await solveOnThreads(args, { threads, lock: 'test', emit: () => {} })
      same.push(bytes.length === plain.length && bytes.every((v, i) => v === plain[i]))
    }
    return { threads: threadCount(), bytes: plain.length, same }
  })
  expect(r.threads).toBeGreaterThanOrEqual(2)
  expect(r.bytes).toBeGreaterThan(1000)
  expect(r.same).toEqual([true, true])
})

// A worker blocked in a wait is ended only by force, seconds later, and holds the heap until
// then. (A pool that does not end hangs here.)
test('every thread of the mesh pool returns when the pool ends', async ({ page }) => {
  await page.goto('/tests/browser/harness.html')
  const returned = await page.evaluate(async () => {
    // Pool threads and their owner run on workers: a page may not wait.
    const at = `${location.origin}/src/wasm/mesh-mt`
    const script = (body) =>
      URL.createObjectURL(
        new Blob([`import init, * as wasm from '${at}/mesh.js'\n${body}`], { type: 'text/javascript' }),
      )
    const thread = script(`onmessage = async ({ data }) => {
      await init({ module_or_path: data.module, memory: data.memory })
      postMessage('ready')
      wasm.pool_thread()
      new BroadcastChannel('returned').postMessage(1)
    }
    postMessage('loaded')`)
    const owner = script(`const module = await WebAssembly.compileStreaming(fetch('${at}/mesh_bg.wasm'))
      const { memory } = await init({ module_or_path: module })
      self.threads = await Promise.all([1, 2, 3].map(() => new Promise((ok) => {
        const w = new Worker('${thread}', { type: 'module' })
        w.onmessage = ({ data }) => (data === 'loaded' ? w.postMessage({ module, memory }) : ok(w))
      })))
      wasm.pool_new(3)
      wasm.pool_end()`)
    let n = 0
    const channel = new BroadcastChannel('returned')
    const all = new Promise((resolve) => (channel.onmessage = () => ++n === 3 && resolve(n)))
    window.owner = new Worker(owner, { type: 'module' })
    return all
  })
  expect(returned).toBe(3)
})
