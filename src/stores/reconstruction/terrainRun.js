// Build Mesh ▸ Terrain (2.5D): a mesh of the main DEM (core/products/terrainMesh.js on a
// worker), coloured from a dense cloud and textured as the full mesh is.

import { terrainGridOf, planTerrainMesh, terrainMeshBytes } from '../../core/products/terrainMesh.js'
import { releaseIdleWorkers, endIdleWorkers, terrainMesh as workerTerrainMesh } from '../../workers/computeClient.js'
import { msg } from '../../core/i18n/msg.js'
import { postableCopy, transferList } from '../../core/bigArray.js'
import { meshSteps, progressShare } from '../../core/runSteps.js'
import { withMemoryStep, budgetWithin, showRefusal, stepSettings } from '../memory.js'
import { withoutBudget } from '../../core/memLedger.js'
import { MESH_TUNING } from '../../core/tuning.js'
import { applyTuningOverrides } from '../tuningOverrides.js'

export function createTerrainRun({
  cancelled,
  clouds,
  denseSummary,
  keepMesh,
  log,
  mainDem,
  mainSparseCloud,
  meshSource,
  reconStatus,
  textures,
  withLodBuildsHeld,
}) {
  // The cloud the vertex colours come from: the one the DEM was built from, else the
  // mesh's source. A cloud streamed from its octree has no points here.
  function colourCloud(dem) {
    const dense = clouds.value.filter((c) => c.kind === 'dense' && c.pos && c.col && c.count > 0)
    return (
      dense.find((c) => c.id === dem.source?.id) ?? dense.find((c) => c.id === meshSource.value?.id) ?? dense[0] ?? null
    )
  }

  // The worker's own copy of every `stride`-th point, positions and colour.
  function colourPoints({ pos, col, count }, stride) {
    if (stride === 1) return { pos: postableCopy(pos), col: postableCopy(col) }
    const n = Math.ceil(count / stride)
    const out = { pos: new pos.constructor(3 * n), col: new Uint8Array(3 * n) }
    for (let i = 0; i < n; i++)
      for (let k = 0; k < 3; k++) {
        out.pos[3 * i + k] = pos[3 * i * stride + k]
        out.col[3 * i + k] = col[3 * i * stride + k]
      }
    return out
  }

  async function run(step, textureBudget, onProgress) {
    const tRun = performance.now()
    const { replaceMain, texture: textureAsked = null, sourceId: _source, ...given } = step.settings
    // Debug ▸ Flags / `set mesh.…` (stores/tuningOverrides.js).
    const settings = applyTuningOverrides('mesh', withoutBudget(given), (m) => log(m, 'warn', 'Products'))
    const dem = mainDem.value
    if (!dem) {
      log('Terrain mesh: build a DEM first (Reconstruct ▸ DEM)', 'warn', 'Products')
      return
    }
    const texture = textureAsked && { ...textureAsked, ...budgetWithin(step.settings), ...textureBudget }
    const photos = mainSparseCloud?.value?.cameras?.size ?? 0
    const textured = !!(texture && photos && textures)
    const cloud = settings.colorize ? colourCloud(dem) : null
    if (settings.colorize && !cloud)
      log('Terrain mesh: no dense cloud with colours in memory: the vertices get none', 'warn', 'Products')
    const mergeCell = cloud && !cloud.imported ? (denseSummary.value?.mergeCell ?? 0) : 0
    log(`Terrain mesh (2.5D): from "${dem.name}"` + (cloud ? `, colours from "${cloud.name}"` : ''), 'info', 'Products')
    await withLodBuildsHeld(async () => {
      reconStatus.value = 'running'
      try {
        const grid = terrainGridOf(dem)
        const options = {
          maxTriangles: settings.maxTriangles,
          cloudPoints: cloud?.count ?? 0,
          pointBytes: cloud ? 3 * cloud.pos.BYTES_PER_ELEMENT + 3 : 0,
          copied: !dem.cog,
          holeCells: settings.terrainHoleCells ?? MESH_TUNING.terrainHoleCells,
        }
        const planned = planTerrainMesh(grid, step.freeBytes, options)
        if (!planned.ok) throw step.refusal(planned.needBytes, 'terrain')
        const { factor, bytes, colourStride } = planned.plan
        step.reserve(bytes)
        if (planned.kind === 'reduced')
          step.reduced(msg('memory.change.terrainCell', { factor }), terrainMeshBytes(grid, 1, options))
        if (colourStride > 1)
          log(
            `Terrain mesh: the vertex colours come from every ${colourStride}. point of the cloud, as the ` +
              'memory allows',
            'info',
            'Products',
          )
        const points = cloud && colourPoints(cloud, colourStride)
        const input = {
          dem: {
            ...grid,
            frame: dem.frame,
            unit: dem.unit,
            ...(dem.cog ? { cog: dem.cog } : { data: dem.data, mask: dem.mask }),
          },
          cloud: points,
          spacing: mergeCell,
          settings,
          factor,
        }
        const surfaceShare = textured ? 0.5 : 1
        const steps = meshSteps({ textured })
        onProgress?.(0, 1, msg('progress.label.terrain'), 0, 'surface', steps)
        releaseIdleWorkers()
        let mesh
        try {
          ;({ mesh } = await workerTerrainMesh(input, {
            onLog: (m, l, c) => log(m, l, c ?? 'Products'),
            onProgress: progressShare(onProgress, 0, surfaceShare, 'surface'),
            transfer: points ? transferList(Object.values(points)) : [],
          }))
        } finally {
          endIdleWorkers()
        }
        if (!mesh.nVerts) {
          log('Terrain mesh: the DEM has no area to triangulate', 'warn', 'Products')
          reconStatus.value = 'done'
          return
        }
        await keepMesh(mesh, {
          tRun,
          photos,
          texture,
          onProgress: textured ? progressShare(onProgress, surfaceShare, 1 - surfaceShare, 'texture') : null,
          from: dem,
          run: { settings, replace: !!replaceMain },
        })
      } catch (err) {
        if (cancelled(err, 'Terrain mesh')) return
        showRefusal(err)
        log(`Terrain mesh failed: ${err?.message ?? err}`, 'error', 'Products')
        reconStatus.value = 'error'
      }
    })
  }

  return (settings = {}, onProgress) => {
    const { memBudgetBytes, ramBudgetBytes } = stepSettings(settings)
    const options = { source: 'Products', heldWithin: true, takesFree: true }
    return withMemoryStep('mesh', settings, options, (step) =>
      run(step, { memBudgetBytes, ramBudgetBytes }, onProgress),
    )
  }
}
