// launch-contract.mjs of the Hub package: how this version reads what the Hub leaves for it
// (src/core/dronedb/launchContract.js), as one module with no imports. It is beside dist/,
// so it is not served: the Hub's tests read their launch records with it, and so cannot pin a
// version that refuses them. By hand: node scripts/hub/launch-contract.mjs <folder>
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('../../', import.meta.url))

export async function buildLaunchContract(outDir) {
  await build({
    root,
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: 'src/core/dronedb/launchContract.js',
        formats: ['es'],
        fileName: () => 'launch-contract.mjs',
      },
    },
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildLaunchContract(process.argv[2])
