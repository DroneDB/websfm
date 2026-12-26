// The outputs of an ODX task (odxRun.mjs): moved from the server's data folder into products/,
// with what each one holds, and the cameras export made from the shots file.

import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { openGeoTiff } from '../score/lib/raster.mjs'
import { lasPointCount } from './odmFiles.mjs'
import { camerasExport } from './odxRecord.mjs'

const WANTED = {
  orthophoto: 'odm_orthophoto/odm_orthophoto.tif',
  dsm: 'odm_dem/dsm.tif',
  cloud: 'odm_georeferencing/odm_georeferenced_model.laz',
  shots: 'odm_report/shots.geojson',
  cameras: 'cameras.json',
  images: 'images.json',
  log: 'log.json',
  benchmark: 'benchmark.txt',
  modelOffset: 'odm_georeferencing/odm_georeferencing_model_geo.txt',
}

async function countFaces(file) {
  let faces = 0
  for await (const line of createInterface({ input: createReadStream(file) })) if (line.startsWith('f ')) faces++
  return faces
}

/**
 * Move the outputs of the task out of the server's data folder, and say what they hold.
 * @param {string} out the run's folder
 * @param {{ uuid: string, positionsInSolve: string, products?: object | null }} facts `products`:
 *   what an earlier call found, for the output that is counted and not kept
 */
export async function collectProducts(out, { uuid, positionsInSolve, products: earlier }) {
  const task = join(out, 'data', uuid)
  const productsDir = join(out, 'products')
  await mkdir(join(productsDir, 'textured'), { recursive: true })
  // A file that an earlier collect has moved is already in place.
  const move = async (from, to) => existsSync(from) && rename(from, to)
  const products = {}
  for (const [key, from] of Object.entries(WANTED)) {
    const file = `products/${basename(from)}`
    await move(join(task, from), join(out, file))
    products[key] = existsSync(join(out, file)) ? { file, bytes: (await stat(join(out, file))).size } : null
  }
  const texturing = join(task, 'odm_texturing')
  for (const f of existsSync(texturing) ? await readdir(texturing) : [])
    if (f.startsWith('odm_textured_model_geo')) await move(join(texturing, f), join(productsDir, 'textured', f))
  const model = 'products/textured/odm_textured_model_geo.obj'
  products.texturedModel = null
  if (existsSync(join(out, model))) {
    let bytes = 0
    for (const f of await readdir(join(productsDir, 'textured')))
      bytes += (await stat(join(productsDir, 'textured', f))).size
    products.texturedModel = { file: model, bytes, faces: await countFaces(join(out, model)) }
    // The model's vertices count from the whole metres on the second line of this file.
    if (products.modelOffset) {
      const [, line = ''] = (await readFile(join(out, products.modelOffset.file), 'utf8')).split('\n')
      const [e, n] = line.trim().split(/\s+/).map(Number)
      products.texturedModel.offset = Number.isFinite(e) && Number.isFinite(n) ? [e, n, 0] : null
    }
  }

  // The mesh the program makes for the orthophoto alone, textured too: only its size is of use.
  const orthoMesh = join(task, 'odm_texturing_25d/odm_textured_model_geo.obj')
  products.orthoMesh = existsSync(orthoMesh) ? { faces: await countFaces(orthoMesh) } : (earlier?.orthoMesh ?? null)

  let crs = null
  for (const key of ['orthophoto', 'dsm']) {
    if (!products[key]) continue
    const raster = await openGeoTiff(join(out, products[key].file))
    Object.assign(products[key], {
      width: raster.width,
      height: raster.height,
      cellCm: raster.dx * 100,
      cellHeightCm: raster.dy * 100,
    })
    crs ??= raster.crs
    await raster.close()
  }
  if (products.cloud) products.cloud.points = await lasPointCount(join(out, products.cloud.file))
  if (products.shots && crs) {
    const shots = JSON.parse(await readFile(join(out, products.shots.file), 'utf8'))
    const doc = camerasExport(shots, { crs, positionsInSolve })
    await writeFile(join(productsDir, 'odx.cameras.json'), JSON.stringify(doc))
    products.shots.registered = shots.features.length
    products.camerasExport = { file: 'products/odx.cameras.json' }
  }
  return products
}
