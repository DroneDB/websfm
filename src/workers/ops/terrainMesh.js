import {
  TERRAIN_FACTORS,
  cellInHeightUnits,
  coarseGrid,
  terrainGridOf,
  triangulateTerrain,
} from '../../core/products/terrainMesh.js'
import { transferVertexColors } from '../../core/products/mesh.js'
import { frameFromSpec } from '../../core/products/frameSpec.js'
import { msg, userError } from '../../core/i18n/msg.js'
import { fromBlob } from 'geotiff'

// The terrain mesh of a DEM (core/products/terrainMesh.js). One worker: the run is a few
// seconds, bound by one pass over the DEM.

// Whole rows of the DEM, NaN where it has no height: from its file (a DEM built in
// blocks), else from its plane, which is left as it is.
async function rowReader(dem) {
  const { width } = terrainGridOf(dem)
  if (dem.cog) {
    const image = await (await fromBlob(dem.cog)).getImage(0)
    return async (row, rows) => {
      const [data] = await image.readRasters({ window: [0, row, width, row + rows], samples: [0] })
      return data instanceof Float32Array ? data : Float32Array.from(data)
    }
  }
  return (row, rows) => {
    const out = dem.data.slice(row * width, (row + rows) * width)
    if (dem.mask) for (let i = 0; i < out.length; i++) if (!dem.mask[row * width + i]) out[i] = NaN
    return out
  }
}

// The colour of the nearest point of the cloud, sought one cell around, then four for the
// vertices that found none.
function vertexColours(pos, cloud, cell) {
  const near = transferVertexColors(pos, cloud, cell)
  if (near.misses) {
    const at = []
    for (let v = 0; v < near.missed.length; v++) if (near.missed[v]) at.push(v)
    const rest = new pos.constructor(3 * at.length)
    at.forEach((v, i) => rest.set(pos.subarray(3 * v, 3 * v + 3), 3 * i))
    const far = transferVertexColors(rest, cloud, 4 * cell)
    at.forEach((v, i) => near.col.set(far.col.subarray(3 * i, 3 * i + 3), 3 * v))
    near.misses = far.misses
  }
  return near
}

export function makeTerrainMeshOps() {
  // { dem (the record's grid, frame and heights), cloud: { pos, col } | null, spacing,
  // settings, factor } → { mesh } in the model's frame, as Build Mesh's.
  async function terrainMesh([{ dem, cloud, spacing = 0, settings, factor = 1 }], { emit }) {
    const t0 = performance.now()
    const log = (m, l) => emit('log', [m, l, 'Products'])
    const progress = (fraction) => emit('progress', [0, 1, msg('progress.label.terrain'), 0.9 * fraction])
    const { toSfm } = frameFromSpec(dem.frame)
    const grid = terrainGridOf(dem)
    const cellHeight = cellInHeightUnits(toSfm, grid)
    const read = await rowReader(dem)

    let made = null,
      used = factor
    for (const f of TERRAIN_FACTORS.filter((k) => k >= factor)) {
      used = f
      made = await triangulateTerrain(
        { width: grid.width, height: grid.height, read },
        {
          factor: f,
          maxError: settings.terrainError * cellHeight * f,
          maxTriangles: settings.maxTriangles,
          onProgress: progress,
        },
      )
      if (!made.tooMany) break
      log(
        `Terrain mesh: the outlines of the DEM's holes take most of the triangle limit of ` +
          `${settings.maxTriangles.toLocaleString('en')} at ${f} DEM ${f > 1 ? 'cells' : 'cell'} a side: taking ` +
          'larger cells, which close holes smaller than them (raise the limit to keep the finer cells)',
        'warn',
      )
    }
    if (made.tooMany) throw userError(msg('mesh.terrain.tooManyHoles'))

    const coarse = coarseGrid(grid, used)
    const n = made.nVerts
    const pos = new (cloud?.pos instanceof Float64Array ? Float64Array : Float32Array)(3 * n)
    for (let v = 0; v < n; v++) {
      const [column, row, height] = made.vertices.subarray(3 * v, 3 * v + 3)
      const p = toSfm([coarse.originX + (column + 0.5) * coarse.gsd, coarse.originY - (row + 0.5) * coarse.gsd, height])
      pos.set(p, 3 * v)
    }

    let col = null
    if (settings.colorize && cloud?.col && n) {
      const x = coarse.originX,
        y = coarse.originY,
        a = toSfm([x, y, 0]),
        b = toSfm([x + coarse.gsd, y, 0])
      const cell = Math.max(spacing, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]))
      const coloured = vertexColours(pos, cloud, cell)
      col = coloured.col
      log(
        `Terrain mesh: coloured ${(n - coloured.misses).toLocaleString('en')}/${n.toLocaleString('en')} vertices from the dense cloud` +
          (coloured.misses ? ` (${coloured.misses.toLocaleString('en')} gray — no dense point nearby)` : ''),
        coloured.misses ? 'debug' : 'info',
      )
    }

    const unit = dem.unit === 'm' ? 'm' : 'units'
    const summary = {
      method: 'terrain',
      factor: used,
      cell: coarse.gsd,
      unit: dem.unit ?? null,
      maxError: made.maxError,
      askedError: settings.terrainError * cellHeight * used,
      totalMs: Math.round(performance.now() - t0),
    }
    log(
      `Terrain mesh: ${n.toLocaleString('en')} vertices / ${made.count.toLocaleString('en')} triangles from the ` +
        `${grid.width.toLocaleString('en')} × ${grid.height.toLocaleString('en')} DEM` +
        (used > 1 ? ` at ${used} cells a side` : '') +
        `, at most ${made.maxError.toPrecision(3)} ${unit} from its heights, in ${(summary.totalMs / 1000).toFixed(1)}s`,
      'info',
    )
    // Null where the bound asked was kept.
    if (made.leastTriangles != null)
      log(
        `Terrain mesh: the height error was raised from ${summary.askedError.toPrecision(3)} ${unit} to stay within ` +
          `${settings.maxTriangles.toLocaleString('en')} triangles, of which the outlines of the DEM's holes alone ` +
          `take ${made.leastTriangles.toLocaleString('en')}. For a closer surface, raise the triangle limit, or ` +
          'fill the holes when building the DEM',
        'warn',
      )
    const mesh = { nVerts: n, count: made.count, pos, idx: made.idx, col, summary }
    return { result: { mesh }, transfer: [pos.buffer, made.idx.buffer, ...(col ? [col.buffer] : [])] }
  }

  return { terrainMesh }
}
