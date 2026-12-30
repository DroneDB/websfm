// A complete run whose cameras carry a planted error, made from a complete run: its depth
// maps computed again from its own cameras and tie points, imported as they are
// (`--plant none`) or with every camera 20 cm to the east (`shift`) or turned 0.05° about its
// x axis (`tilt`). Scored with `stages.mjs … --chain <out> --stage depth`, a planted error
// must make only the run's value worse: the true input does not read the run's cameras.
//
//   node scripts/bench/truth/plant.mjs --chain <run folder> --plant none|shift|tilt
//     --build <frozen build> --out <folder> [--port n]

import { copyFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readJson } from '../score/lib/inputs.mjs'
import { readChain } from './inputs.mjs'
import { runBench } from './runBench.mjs'
import { plantedCameras, readTies, runTies, writeColmapModel } from './ties.mjs'

// What the folder of a complete run holds besides its cameras and depth maps.
const CARRIED = ['config.json', 'run.json', 'run.ties.json', 'run.ties.bin']

const { values } = parseArgs({
  options: Object.fromEntries(['chain', 'plant', 'build', 'out', 'port'].map((o) => [o, { type: 'string' }])),
})
for (const o of ['chain', 'plant', 'build', 'out']) if (!values[o]) throw new Error(`--${o} is required`)
const chain = await readChain(resolve(values.chain))
const out = resolve(values.out)

const exported = await readJson(`${chain.prefix}.cameras.json`)
const cameras = plantedCameras(exported.cameras, values.plant, chain.run)
const [first] = Object.values(exported.cameras)
const lensText = (c) => JSON.stringify([c.K, c.dist, c.width, c.height])
if (first.selfCal || Object.values(exported.cameras).some((c) => lensText(c) !== lensText(first)))
  throw new Error('the replay takes one Brown lens for all photos')

const replay = join(out, 'replay')
const colmap = join(replay, 'colmap')
await writeColmapModel(colmap, {
  cameras,
  lens: { width: first.width, height: first.height, ...first.K, ...first.dist },
  points: runTies(await readTies(chain.prefix), chain.run.cameras),
})
const { images, sceneType, crs, memBudgetGb, expect, depth, stallMinutes } = chain.config
await runBench(replay, {
  ...{ images, sceneType, crs, memBudgetGb, expect, depth, stallMinutes },
  name: `plant-${values.plant}`,
  build: resolve(values.build),
  port: Number(values.port ?? 4180),
  stages: 'colmapfiles,depth',
  colmapFiles: colmap,
  exportDepthMaps: true,
})

for (const file of CARRIED) await copyFile(join(chain.dir, file), join(out, file))
await writeFile(join(out, 'run.cameras.json'), JSON.stringify({ ...exported, cameras }))
await rm(join(out, 'run.depthmaps'), { recursive: true, force: true })
await rename(join(replay, 'run.depthmaps'), join(out, 'run.depthmaps'))
console.log(`${out}: the run with "${values.plant}" planted`)
