// Keep valid depth maps (Build Depth Maps ▸ Keep valid depth maps): which saved maps a
// new run can keep instead of computing them again. Pure.
//
// A saved map is valid while what it was computed from is: the same sparse model's
// camera solution (the index's stamp, which Add to the model ▸ Fixed keeps), the same
// settings that shape a map, and this map's camera exactly as the run handed it to the
// worker (pose, K, lens and film frame: `depthCameraKey`; the map's own meta holds the K
// of its working resolution, so it cannot say), and so are the cameras and masks of the
// views it was matched against (its meta's `sources`). A map whose camera or a source
// moved, or that has none now, is computed again; so are the maps of images the last run
// did not have. A map saved without its sources is kept only when no camera changed at
// all. The kept maps are filtered again with the new ones.
import { journalKey } from '../runJournal.js'
import { DEPTHMAP_DEFAULTS } from '../defaults.user.js'
import { DENSE_TUNING } from '../tuning.js'
import { BUDGET_KEYS } from '../memLedger.js'
import { qualityToMaxDim, viewsByPlace } from './depthMap.js'
import { isDepthIndexStale } from './depthMapCodec.js'
import { regionDepthShape } from '../products/region.js'

// Settings that only say where and how fast the maps are computed, not what they are, and
// `flatFill`: the fill is made after the maps and can be made or taken out again alone.
const MACHINE = new Set([...BUDGET_KEYS, 'useGpu', 'keepMaps', 'flatFill', '_journalMs', '_holdAt'])

// What the depth search of a run follows besides its settings (depthMap.js depthSearch), for
// the keys that tell whether its maps are of the same search: the scene type, and for a
// survey how much nearer than its tie points it looks. Maps saved before it did lack that,
// and are computed again.
export const depthSearchShape = (sceneType) => ({
  sceneType,
  ...(sceneType !== 'object' && {
    depthNearShare: DENSE_TUNING.depthNearShare,
    depthNearShareOfTop: DENSE_TUNING.depthNearShareOfTop,
  }),
})

// What a run with the dialog's settings `s` computes, as the store resolves it
// (stores/reconstruction/depthRun.js): `method`, the one it runs ('full' or 'fast';
// core/computeDecision.js chooseDepthMethod), the view selection and passes it implies, the working
// resolution (`maxDim`: the run's own, after a memory step-down; else derived from
// Quality over the largest original, `nativeLong`), the scene type a blank "Consistent
// views" follows, the region, and the tile where the GPU's memory took a smaller one than
// the run's own (`vramTilePx`; whole maps otherwise, or the tile that was set). Above Medium
// also how many photos the depth filter chooses from for each place of a map: maps filtered
// without that are computed again there, and those of Medium and below are kept.
export function depthRunShape(
  s,
  { method = 'fast', nativeLong = 0, sceneType = null, region = null, maxDim = null, vramTilePx = null } = {},
) {
  const longSide = maxDim ?? (s?.maxDim > 0 ? s.maxDim : qualityToMaxDim(s?.quality, nativeLong))
  return {
    ...s,
    method,
    viewSelection: s?.viewSelection ?? (method === 'full' ? 'acmh' : 'bestk'),
    planarPrior: s?.planarPrior ?? method === 'full',
    geomPass: s?.geomPass ?? method === 'full',
    maxDim: longSide,
    ...(viewsByPlace(longSide, nativeLong) && { filterMapViews: DENSE_TUNING.filterMapViews }),
    ...depthSearchShape(sceneType),
    ...(vramTilePx > 0 && { tilePx: vramTilePx }),
    region: region ? regionDepthShape(region) : null,
  }
}

// The key of a run's shape (depthRunShape), without what only says where and how fast
// the maps are computed.
export function depthMapsKey(shape) {
  const out = {}
  for (const [k, v] of Object.entries(shape ?? {}))
    // The default of a setting added later is left out, so maps saved without it are kept.
    if (!MACHINE.has(k) && v != null && !(k === 'twoPhotoDepths' && v === DEPTHMAP_DEFAULTS.twoPhotoDepths)) out[k] = v
  return journalKey(out)
}

// Whether a stopped run (its `journal`) holds maps that were filtered already, those it kept or
// all of them once the filter ended, by another number of photos for each place than a run of
// `shape` (depthRunShape) filters by: it cannot go on, as its new maps would stand beside them.
export const filteredOtherwise = (journal, { filterMapViews }) =>
  filterMapViews != null &&
  journal.filterMapViews !== filterMapViews &&
  (journal.kept?.length > 0 || journal.phase === 'promoteFilter')

// One image's camera as a depth run uses it: { R, t, K, dist, selfCal, fid }, and its
// mask (`mask`: its file's size, or null), which excludes pixels from the map.
export const depthCameraKey = (c) =>
  journalKey({
    R: c.R,
    t: c.t,
    K: c.K,
    dist: c.dist ?? null,
    selfCal: c.selfCal ?? null,
    fid: c.fid ?? null,
    mask: c.maskKey ?? null,
    // A rolling-shutter photo's warp (RSH-4); absent for a global shutter, so the keys
    // of maps saved before it existed still match.
    ...(c.rs ? { rs: c.rs } : {}),
    // A photo's atmospheric refraction warp (refraction.js); absent when it has none.
    ...(c.refraction ? { refraction: c.refraction } : {}),
  })

// The saved maps a run with `key` can keep: index = the saved depth index (its `maps`,
// stamp, `mapsKey` and `cameraKeys`), cloud = the main sparse cloud, cameraKeys = uuid →
// depthCameraKey of each image the run maps now. → the metas, in the index's order.
export function reusableDepthMaps({ index, cloud, key, cameraKeys }) {
  if (!index?.maps?.length || !cloud || isDepthIndexStale(index, cloud) || index.mapsKey !== key) return []
  const was = index.cameraKeys ?? {}
  const same = (u) => cameraKeys[u] != null && was[u] === cameraKeys[u]
  const allSame = Object.keys(cameraKeys).every(same)
  return index.maps.filter((m) => same(m.uuid) && (m.sources ? m.sources.every(same) : allSame))
}
