import { ortVersion } from './ort-version.mjs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { MODELS, isRedistributable } from '../src/core/models/registry.js'
import { EXAMPLES } from '../src/core/examples.js'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'
import { hubDistProblems } from './hub/check-dist.mjs'

const dist = new URL('../dist/', import.meta.url)
const base = process.env.VITE_BASE_PATH || '/'
const externalModels = process.env.VITE_MODEL_BASE_URL
const externalExamples = process.env.VITE_EXAMPLE_BASE_URL
// A Hub build (src/core/buildFlags.js) has no models, examples, manifest, service worker
// or ONNX Runtime, and must not hold them.
const hub = process.env.VITE_HUB_BUILD === '1'
// What only the upstream build ships.
const upstreamOnly = hub
  ? []
  : [
      ['icons/icon-192.png', 1_000],
      ['icons/icon-512.png', 1_000],
      ['icons/maskable-512.png', 1_000],
      ['manifest.webmanifest', 100],
      ['sw.js', 1_000],
      [`ort/${ortVersion}/ort-wasm-simd-threaded.mjs`, 1_000],
      [`ort/${ortVersion}/ort-wasm-simd-threaded.wasm`, 1_000_000],
    ]

const errors = []

async function requireFile(relative, minBytes = 1) {
  const file = new URL(relative, dist)
  try {
    await access(file)
    const info = await stat(file)
    if (!info.isFile() || info.size < minBytes) {
      errors.push(`${relative} is unexpectedly small (${info.size} bytes)`)
    }
  } catch {
    errors.push(`${relative} is missing`)
  }
}

if (!base.startsWith('/') || !base.endsWith('/')) {
  errors.push('VITE_BASE_PATH must start and end with "/"')
}

await Promise.all([
  requireFile('index.html'),
  requireFile('LICENSE', 500),
  requireFile('THIRD_PARTY_NOTICES.txt', 100_000),
  requireFile('third-party-licenses.json', 100_000),
  requireFile('favicon.svg', 100),
  requireFile('favicon-32.png', 100),
  requireFile('apple-touch-icon.png', 1_000),
  ...upstreamOnly.map(([file, minBytes]) => requireFile(file, minBytes)),
])

if (hub) {
  // Every license text of the repository, which the hosts serving the build point to.
  const licenses = new URL('../licenses/', import.meta.url)
  const entries = await readdir(licenses, { recursive: true, withFileTypes: true })
  const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
  await Promise.all(files.map((file) => requireFile(join('licenses', relative(fileURLToPath(licenses), file)))))
  errors.push(...(await hubDistProblems(fileURLToPath(dist))))
}

// Bundled models: every redistributable one must be present (at least half its
// registered size, so a truncated or HTML-fallback file fails here). A model whose
// license forbids redistribution (registry.js, SuperPoint) must NOT be in the
// artifact — Vite copies public/models/ wholesale, so a developer's local copy
// would otherwise ship silently.
const shippable = hub ? [] : Object.entries(MODELS).filter(([id]) => isRedistributable(id))
const restricted = Object.entries(MODELS).filter(([id]) => !isRedistributable(id))
if (!externalModels) {
  await Promise.all(shippable.map(([, m]) => requireFile(`models/${m.file}`, Math.round(m.approxBytes / 2))))
}
// The example datasets of the project picker (npm run fetch:examples), unless they
// are served from elsewhere.
if (!externalExamples && !hub) {
  await Promise.all(Object.keys(EXAMPLES).map((id) => requireFile(`examples/${id}/manifest.json`, 20)))
}
for (const [, m] of restricted) {
  try {
    await access(new URL(`models/${m.file}`, dist))
    errors.push(`models/${m.file} must not be shipped (${m.license}); delete it from dist/ (and public/models/)`)
  } catch {
    /* absent, as required */
  }
}

// The third-party notices (scripts/licenses/) list the bundled packages, the Rust crates
// and the hand-kept entries.
try {
  const notices = JSON.parse(await readFile(new URL('third-party-licenses.json', dist), 'utf8'))
  const names = new Set(notices.groups.flatMap((g) => g.items.map((it) => it.name)))
  for (const name of [
    'vue',
    ...(hub ? [] : ['onnxruntime-web']),
    'Rust standard library',
    'nalgebra',
    'EPSG Geodetic Parameter Dataset',
  ]) {
    if (!names.has(name)) errors.push(`third-party-licenses.json does not list ${name}`)
  }
} catch {
  /* a missing file is already reported above */
}

try {
  const html = await readFile(new URL('index.html', dist), 'utf8')
  for (const fragment of [
    `href="${base}favicon.svg"`,
    ...(hub ? [] : [`href="${base}manifest.webmanifest"`]),
    `src="${base}assets/`,
    `href="${base}assets/`,
  ]) {
    if (!html.includes(fragment)) errors.push(`index.html does not contain ${fragment}`)
  }
} catch {
  /* the missing index is already reported above */
}

if (errors.length) {
  console.error('Release artifact is incomplete:')
  for (const error of errors) console.error(`- ${error}`)
  process.exitCode = 1
} else {
  let modelSource = externalModels ? `external models: ${externalModels}` : `${shippable.length} bundled models`
  if (hub) modelSource = 'Hub build'
  console.log(`Release artifact OK (${base}, ${modelSource})`)
}
