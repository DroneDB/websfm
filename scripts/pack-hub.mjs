// The package of the Hub build (src/core/buildFlags.js), which DroneDB Registry pins:
// `npm run pack:hub` builds for /websfm/, checks the result and writes
// release-hub/websfm-hub-<version>-dronedb.<n>.tgz (package/: dist/,
// launch-contract.mjs, LICENSE, licenses/).
// The same commit gives the same bytes: npm pack orders the files and fixes their dates,
// and the modes are set here.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildLaunchContract } from './hub/launch-contract.mjs'
import { hubReleaseVersion } from '../src/core/buildFlags.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const out = join(root, 'release-hub')
const stage = join(out, 'stage')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

// Set, not inherited: a local .env file or shell must not change what is packed.
const env = {
  ...process.env,
  VITE_BASE_PATH: '/websfm/',
  VITE_HUB_BUILD: '1',
  VITE_BUILD_ID: '',
  VITE_BUILD_SITE: '',
  VITE_MODEL_BASE_URL: '',
  VITE_EXAMPLE_BASE_URL: '',
}
const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: root, env, stdio: 'inherit', ...options })

run(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build'])
run(process.execPath, [join(root, 'scripts/check-release.mjs')])

await rm(out, { recursive: true, force: true })
await mkdir(stage, { recursive: true })
for (const name of ['dist', 'LICENSE', 'licenses']) await cp(join(root, name), join(stage, name), { recursive: true })
await buildLaunchContract(stage)
const manifest = {
  name: 'websfm-hub',
  version: hubReleaseVersion(pkg.version),
  description: 'WebSfM, built to be hosted by DroneDB Registry below /websfm/',
  license: pkg.license,
  repository: { type: 'git', url: 'git+https://github.com/DroneDB/websfm.git' },
}
await writeFile(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)

async function setModes(dir) {
  await chmod(dir, 0o755)
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await setModes(path)
    else await chmod(path, 0o644)
  }
}
await setModes(stage)

run('npm', ['pack', '--ignore-scripts', '--pack-destination', out], { cwd: stage, stdio: 'ignore' })
await rm(stage, { recursive: true, force: true })

const file = join(out, `${manifest.name}-${manifest.version}.tgz`)
const sha512 = createHash('sha512')
  .update(await readFile(file))
  .digest('base64')
console.log(`${file}\n${(await stat(file)).size.toLocaleString('en')} bytes\nsha512-${sha512}`)
