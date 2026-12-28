// What a Hub build's dist/ must not hold: the files of a service worker or an update
// check, the address of a service its host does not allow, and the marks of code that
// should have been left out (scripts/hub/vite-plugin.mjs, src/core/buildFlags.js).
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

const FORBIDDEN_FILES = [
  [/^sw\.js$/, 'a service worker'],
  [/^workbox-.*\.js$/, "the service worker's runtime"],
  [/^manifest\.webmanifest$/, 'a web app manifest'],
  [/^version\.json$/, 'the file of the update check'],
  [/^pinned-notice\.js$/, 'the notice of pinned versions'],
  [/^(models|examples)\//, 'weights or example photos'],
  [/^ort\/|ort-wasm/, 'ONNX Runtime'],
]

const FORBIDDEN_HOSTS = [
  /nominatim/i,
  /element84/i,
  /planetarycomputer/i,
  /api\.github\.com/i,
  /api\.anthropic\.com/i,
  /openrouter/i,
  /api\.openai\.com/i,
  /generativelanguage/i,
  /mistral\.ai/i,
  // The hosts allow the tile server's one name, not its a., b. and c. aliases.
  /\/\/(\{a-c\}|[abc])\.tile\.openstreetmap\.org/i,
  // Its maps are those of OpenStreetMap and Google (src/core/basemaps.js).
  /arcgisonline/i,
  /gibs\.earthdata/i,
  // As a source of code; the name in running text is not a request.
  /https?:\/\/([a-z0-9-]+\.)*websfm\.app/i,
]

// Strings only a removed module holds, looked for in scripts, not in licence texts.
const REMOVED_MARKS = [
  ['InferenceSession', 'ONNX Runtime'],
  ['anthropic-version', 'the assistant'],
  ['assistant.error.offlineCustom', 'the assistant'],
  ['SKIP_WAITING', 'the service worker registration'],
  ['serviceWorker.register', 'the service worker registration'],
  ['/v/versions.json', 'the versions panel'],
  ['odm_data_aukerman', 'the example projects'],
  ['LightGlue-ONNX', 'the model downloads'],
  ['eo:cloud_cover', 'the satellite catalogue'],
  ['sas/v1/token', 'the Copernicus DEM'],
  ['/info.json', 'the IIIF server lookup'],
]

const TEXT_FILE = /\.(c?js|mjs|css|html|json|txt|svg|map|webmanifest)$|(^|\/)LICENSE$/
const SCRIPT_FILE = /\.(c?js|mjs|html)$/

async function* filesBelow(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* filesBelow(path)
    else yield path
  }
}

/** → the problems of a Hub build in the folder `dist`, as sentences; [] when it is clean. */
export async function hubDistProblems(dist) {
  const problems = []
  for await (const path of filesBelow(dist)) {
    const name = relative(dist, path).split(sep).join('/')
    for (const [pattern, what] of FORBIDDEN_FILES) if (pattern.test(name)) problems.push(`${name}: ${what}`)
    if (!TEXT_FILE.test(name)) continue
    const text = await readFile(path, 'utf8')
    for (const host of FORBIDDEN_HOSTS) {
      const hit = host.exec(text)
      if (hit) problems.push(`${name}: names a host that is not allowed (${hit[0]})`)
    }
    if (!SCRIPT_FILE.test(name)) continue
    for (const [mark, what] of REMOVED_MARKS)
      if (text.includes(mark)) problems.push(`${name}: holds ${what} (${JSON.stringify(mark)})`)
  }
  return problems.sort()
}
