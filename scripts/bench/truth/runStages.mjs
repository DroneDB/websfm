// The stages of a run that replace what the stages before made with the truth of a synthetic
// survey (config `truth`: its truth/ folder). run-bench.mjs runs them between the app's own
// stages:
//   truthdepth    every saved depth map gets its true depths and normals; written again as
//                 <out>.in.depthmaps
//   truthdem      the DEM gets the true heights at its own cells; as <out>.in.dem.tif
//   adopt:cloud   the imported cloud (importfile:…) is the dense cloud of the project
//   adopt:mesh    the imported mesh is the mesh of the project

import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openGeoTiff, resample } from '../score/lib/raster.mjs'
import { writeExport } from '../websfm/exports.mjs'
import { writeTruePlanes } from './planes.mjs'
import { openSurvey } from './survey.mjs'

export const TRUTH_STAGES = ['truthdepth', 'truthdem', 'adopt']

// Files to a fresh file input of the page, where its function reads them.
async function handFiles(page, files) {
  await page.evaluate(() => {
    document.getElementById('bench-truth-files')?.remove()
    document.body.appendChild(
      Object.assign(document.createElement('input'), { type: 'file', multiple: true, id: 'bench-truth-files' }),
    )
  })
  await page.setInputFiles('#bench-truth-files', files)
}

/** The values of the raster `truth` at the cell centres of `grid`, row by row; NaN where none. */
export async function valuesOnGrid(truth, grid, rows = 512) {
  const out = new Float32Array(grid.width * grid.height)
  for (let row = 0; row < grid.height; row += rows) {
    const h = Math.min(rows, grid.height - row)
    out.set(await resample(truth, grid, 0, row, grid.width, h, { channel: 0, kind: 'bilinear' }), row * grid.width)
  }
  return out
}

const PREPARE = {
  async truthdepth({ page, cfg, outPrefix, dir }) {
    const maps = JSON.parse(await page.evaluate(() => window.bench.depthMapList()))
    if (!maps.length) throw new Error('truthdepth: no depth maps to replace')
    await handFiles(page, await writeTruePlanes(await openSurvey(cfg.truth), maps, dir))
    const done = await page.evaluate(() => window.bench.writeDepthMaps())
    await writeExport(page, 'exportDepthMaps', `${outPrefix}.in`)
    return done
  },
  async truthdem({ page, cfg, outPrefix, dir, exportDem }) {
    const dem = await openGeoTiff(`${outPrefix}.dem.tif`)
    const truth = await openGeoTiff(join(cfg.truth, 'dsm.tif'))
    const file = join(dir, 'dem.f32')
    await writeFile(file, await valuesOnGrid(truth, dem))
    await handFiles(page, [file])
    const done = await page.evaluate(() => window.bench.setDemHeights())
    await exportDem('in')
    return done
  },
  adopt: ({ page, cfg, tag }) =>
    page.evaluate((o) => window.bench.adoptImported(o), { kind: tag, ...cfg[`adopt:${tag}`] }),
}

/** Runs the stage `entry` ('truthdepth', 'adopt:cloud' …). → what it says of itself. */
export async function truthStage(entry, context) {
  const [stage, tag] = entry.split(':')
  const dir = `${context.outPrefix}.truth-files`
  await mkdir(dir, { recursive: true })
  try {
    return await PREPARE[stage]({ ...context, tag, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
