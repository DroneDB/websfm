// What a processing dialog's settings become when a run starts (pure).
//
// The dialogs show settings in the user's units (a tolerance in %, 0 for "auto", the
// size field that `sizeBy` picks); the stores and workers take run units. The Reconstruct
// dialogs and the Workflow Builder both convert through these functions, so a block in a
// workflow runs exactly as the dialog would. Each takes the dialog's settings (missing
// keys fall back to the user defaults) and the runtime facts the dialog adds from
// Settings ▸ Compute ({ useGpu } and the memory budget's keys, core/memLedger.js).

import {
  DEPTHMAP_DEFAULTS,
  DENSE_FUSE_DEFAULTS,
  DEM_DEFAULTS,
  ORTHO_DEFAULTS,
  MESH_DEFAULTS,
  TEXTURE_DEFAULTS,
  TEXTURE_PRESETS,
} from './defaults.user.js'
import { capacityForWorking } from './memLedger.js'
import { TEXTURE_TUNING } from './tuning.js'

// The memory budget as the dialog or runner has it (composables/useComputeSettings.js
// runtimeBudget): the buffer limit, the whole budget, and the tab total where it is one,
// with a step's part of it where that is not the table's (core/memLedger.js).
export const budgetOf = ({ memBudgetBytes, ramBudgetBytes, memCapacityBytes, memWorkingBytes }) => ({
  memBudgetBytes,
  ...(ramBudgetBytes > 0 ? { ramBudgetBytes } : {}),
  ...(memCapacityBytes > 0 ? { memCapacityBytes } : {}),
  ...(memWorkingBytes > 0 ? { memWorkingBytes } : {}),
})

/** Depth Maps. The store keys kept maps on exactly this shape (depthReuse.js). */
export function depthRunSettings(ui = {}, runtime = {}) {
  const { filterRelTol, maxDim, bestK, ...rest } = { ...DEPTHMAP_DEFAULTS, ...ui }
  return {
    ...rest,
    filterRelTol: filterRelTol / 100,
    useGpu: runtime.useGpu,
    // Above the buffer limit, very large maps keep their planes in wasm memory
    // (depthMap.js planDepthRun).
    ...budgetOf(runtime),
    // Only when set: otherwise the run derives them (maxDim from quality, bestK per image).
    ...(maxDim > 0 ? { maxDim } : {}),
    ...(bestK > 0 ? { bestK } : {}),
  }
}

/** Build Dense Cloud (fusion). Automatic thresholds leave minViews and maxCost to the run. */
export function denseRunSettings(ui = {}, runtime = {}) {
  const v = { ...DENSE_FUSE_DEFAULTS, ...ui }
  return {
    minViews: v.auto ? null : v.minViews,
    maxCost: v.auto ? null : v.maxCost,
    depthTolRel: v.depthTolPct / 100,
    position: v.position,
    step: v.step,
    minTriAngleDeg: v.minTriAngleDeg,
    maxIncidenceDeg: v.maxIncidenceDeg,
    removeIsolated: v.removeIsolated,
    replaceMain: !!v.replaceMain,
    // Above the buffer limit, fusion keeps its accumulators in wasm memory (fusionPlan.js).
    ...budgetOf(runtime),
  }
}

/** Build DEM: only the size field `sizeBy` names, and only when set (0 ⇒ the worker's auto). */
export function demRunSettings(ui = {}, runtime = {}) {
  const { gsd, longSide, ...rest } = { ...DEM_DEFAULTS, ...ui }
  const size = rest.sizeBy === 'px' ? (longSide > 1 ? { longSide } : {}) : gsd > 0 ? { gsd } : {}
  // A plain array: a reactive one cannot be posted to the worker.
  return { ...rest, classes: [...(rest.classes ?? [])], ...budgetOf(runtime), ...size }
}

/** Build Orthophoto. Tolerance from %, max cost 0 ⇒ no limit, the size field `sizeBy` names. */
export function orthoRunSettings(ui = {}, runtime = {}) {
  const { depthTolRel, maxCost, gsd, longSide, ...rest } = { ...ORTHO_DEFAULTS, ...ui }
  const byPx = rest.sizeBy === 'px'
  return {
    ...rest,
    ...budgetOf(runtime),
    // The surface is built at its own natural resolution and the ortho grid is
    // resampled to `gsd` (or the long side in px); passing it through as the surface
    // GSD too would make a fine ortho pay for a needlessly fine mesh rasterisation.
    gsd: !byPx && gsd > 0 ? gsd : 0,
    longSide: byPx && longSide > 1 ? longSide : 0,
    depthTolRel: depthTolRel / 100,
    maxCost: maxCost > 0 ? maxCost : Infinity,
  }
}

/** Build Mesh. A workflow block's named preset is resolved before (core/workflow.js). */
// Its Texture step becomes Texture Mesh's run settings at the chosen texture card, or
// null for vertex colours alone.
export function meshRunSettings(ui = {}, runtime = {}) {
  const { texture, textureQuality, preset: _preset, ...mesh } = { ...MESH_DEFAULTS, ...ui }
  return {
    ...mesh,
    ...budgetOf(runtime),
    texture: texture ? textureRunSettings(TEXTURE_PRESETS[textureQuality] ?? {}, runtime) : null,
  }
}

/**
 * The atlas pages of a texture where none are chosen: fewer with a small memory budget. The
 * user's total decides, not what is free when the run starts, so that a project always gets
 * the same pages; a budget kept as one step's working memory stands for the total whose
 * steps work with it.
 */
export function defaultTexturePages({ memCapacityBytes, ramBudgetBytes, memBudgetBytes } = {}) {
  const working = ramBudgetBytes > 0 ? ramBudgetBytes : memBudgetBytes
  const total = memCapacityBytes > 0 ? memCapacityBytes : working > 0 ? capacityForWorking(working) : Infinity
  return total <= TEXTURE_TUNING.smallBudgetBytes ? TEXTURE_TUNING.smallBudgetPages : TEXTURE_DEFAULTS.maxPages
}

/** Texture Mesh. */
export function textureRunSettings(ui = {}, runtime = {}) {
  const s = { ...TEXTURE_DEFAULTS, ...ui }
  return {
    pageSize: Number(s.pageSize),
    maxPages: ui.maxPages > 0 ? Math.max(1, Math.round(ui.maxPages)) : defaultTexturePages(runtime),
    maxScale: Number(s.maxScale),
    smoothness: Math.max(0, s.smoothness),
    levelColours: !!s.levelColours,
    useMasks: !!s.useMasks,
    unseen: s.unseen,
    photoConsistency: !!s.photoConsistency,
    useGpu: !!runtime.useGpu,
    ...budgetOf(runtime),
  }
}
