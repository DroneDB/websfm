// The reconstruction store's frame state that is not a fit: the REGION, a box or a polygon
// (Tools ▸ Model ▾ ▸ Region, core/products/region.js) and the user ORIENTATION of
// the local frame (Tools ▸ Model ▾ ▸ Orient model, core/products/orientation.js),
// both stamped with the main sparse model and carried over by a model edit; and the
// saved VIEWPOINTS of the 3D view (View ▸ Camera ▸ Views, core/savedViews.js).
//
// Moved verbatim from the store: what it shares comes in by name; names the store
// defines further down come in late (late.js).

import { ref, computed, toRaw } from 'vue'
import { normalizeRegion, regionStatus, regionMask, regionCopy, polygonHeights } from '../../core/products/region.js'
import { flightArea, suggestsArea } from '../../core/products/flightArea.js'
import { sceneUp, sceneUpFromCameras } from '../../core/products/projection.js'
import { selectPoints } from '../../core/products/cloudEdit.js'
import { normalizeOrientation, orientationStatus, orientationBasis } from '../../core/products/orientation.js'
import { editCommand } from '../../core/help/consoleEdits.js'
import { makeView, nextViewName, renameView, viewName, viewStale } from '../../core/savedViews.js'

export function createFrameState({ log, mainSparseCloud, save, validGeoref, sceneType = () => null }) {
  // The reconstruction REGION (Tools ▸ Model ▾ ▸ Region, core/products/region.js):
  // a model-frame box or polygon that bounds depth maps, fusion, mesh and DEM input.
  // Stamped with the main sparse model; a stale region is ignored, never reinterpreted.
  // Persisted in reconstruction.json; absent ⇒ none. Not cleared by a rebuild —
  // the stamp makes it stale, so the user can see it and refit it.
  const region = ref(null)
  const regionState = computed(() => regionStatus(region.value, mainSparseCloud.value))
  // The region to apply to a run right now, or null (none / stale / invalid).
  function activeRegion() {
    return regionState.value.active ? normalizeRegion(region.value) : null
  }
  // `shape`: a box { min, max } or { polygon: { up, ring, heights? } }, whose heights are
  // fitted to the sparse points where it has none. `fromFlight`: the polygon is the
  // flight outline, which a console line sets; another one's line opens the tool.
  function setRegion(shape, { fromFlight = false } = {}) {
    const c = mainSparseCloud.value
    if (!c) return false
    let { polygon } = shape
    if (polygon && !polygon.heights) {
      const heights = polygonHeights(toRaw(c.points).pos.subarray(0, 3 * c.points.length), polygon)
      polygon = { ...polygon, heights }
    }
    const next = normalizeRegion({
      ...(polygon ? { polygon } : { min: shape.min, max: shape.max }),
      sourceStamp: { id: c.id, createdAt: c.createdAt ?? null },
    })
    if (!next) return false
    region.value = next
    const f = (v) => v.map((x) => x.toPrecision(5)).join(', ')
    if (next.polygon)
      log(
        `Region set: a polygon with ${next.polygon.ring.length} corners, heights [${f(next.polygon.heights)}]`,
        'info',
        'Sparse',
        { channel: 'activity', command: fromFlight ? editCommand('region outline') : 'set-region' },
      )
    else
      log(`Region set: [${f(next.min)}] – [${f(next.max)}]`, 'info', 'Sparse', {
        channel: 'activity',
        command: editCommand(
          'region set',
          [...next.min, ...next.max].map((v) => +Number(v).toPrecision(6)),
        ),
      })
    save()
    return true
  }
  // The vertical the model states: the georeference's, else the user's orientation; null
  // where it states none.
  function statedUp() {
    const g = validGeoref.value
    if (g?.sim?.R) return [...g.sim.R[2]]
    const basis = activeOrientationBasis()
    return basis ? [...basis.up] : null
  }
  // The model's vertical, as products take it (core/products/projection.js sceneUp where
  // the model states none).
  function modelUp() {
    const c = mainSparseCloud.value
    return statedUp() ?? (c ? sceneUp(toRaw(c.cameras).values(), toRaw(c.points)).up : null)
  }
  // The vertical where something states it or the cameras show it, else null: never the
  // guesses sceneUp falls back to (the cloud's thinnest axis, z), for a step that drops
  // surface by the way it faces.
  function surveyUp() {
    const c = mainSparseCloud.value
    const stated = statedUp()
    return stated ?? (c ? sceneUpFromCameras([...toRaw(c.cameras).values()], toRaw(c.points)).up : null)
  }
  // The flight's area (core/products/flightArea.js). It takes a fifth of a second for two
  // thousand photos, so it is kept per model and stated vertical.
  let flight = { key: null, value: null }
  function areaOfFlight() {
    const c = mainSparseCloud.value
    if (!c) return null
    const key = `${c.id}:${c.createdAt}:${statedUp()?.join(',') ?? ''}`
    if (flight.key !== key)
      flight = { key, value: flightArea({ cameras: toRaw(c.cameras), points: toRaw(c.points), up: modelUp() }) }
    return flight.value
  }
  /** The outline of the flight with its margin, a Region's polygon; null, said, where there is none. */
  function flightOutline() {
    const area = areaOfFlight()
    if (!area)
      log(
        'Region: there is no flight outline; it takes a sparse model with 2 or more cameras and tie points they see',
        'warn',
        'Sparse',
      )
    return area?.polygon ?? null
  }
  /** Set the Region to the outline of the flight. */
  function setRegionFromFlight() {
    const polygon = flightOutline()
    return polygon ? setRegion({ polygon }, { fromFlight: true }) : false
  }
  // How many times the ground inside the flight's area the photos see, where an area of
  // interest is worth offering (flightArea.js suggestsArea) and no region applies; else
  // null. An object capture has no flight: nothing is offered there.
  function areaSuggestion() {
    if (activeRegion() || sceneType() === 'object') return null
    const area = areaOfFlight()
    return suggestsArea(area) ? area.seenRatio : null
  }
  // A copy of a flat cloud ({ count, pos, col?, nrm? }) cut to the active region,
  // or null when no region applies — the region is model-frame data, so an
  // imported cloud (its own frame) is never cut. Logs what it removed. `r`: the region
  // as a run read it before it waited for its cloud.
  function clipToRegion(cloud, label, r = activeRegion()) {
    if (!r || cloud.imported) return null
    const { keep, kept } = regionMask(cloud.pos, cloud.count, r)
    log(
      `${label}: region keeps ${kept.toLocaleString('en')} of ${cloud.count.toLocaleString('en')} points`,
      'info',
      'Products',
    )
    return selectPoints(cloud, keep, kept)
  }
  // Settings for a dense run with the active region attached (null ⇒ unbounded).
  function withRegion(settings) {
    const r = activeRegion()
    if (r) log('Limited to the region', 'info', 'Dense')
    else if (regionState.value.reason === 'stale')
      log('The region was drawn on an older model and is ignored — set it again to use it', 'warn', 'Sparse')
    return { ...settings, region: r ? regionCopy(r) : null }
  }
  // The user ORIENTATION of the local frame (Tools ▸ Model ▾ ▸ Orient model,
  // core/products/orientation.js). Like scale, it lives in the frame, never in the
  // coordinates; the frame resolver applies it to local/scale-bar products, and a
  // georeference outranks it. Same stamp rule as the region.
  const orientation = ref(null)
  const orientationState = computed(() => orientationStatus(orientation.value, mainSparseCloud.value))
  function activeOrientationBasis() {
    return orientationState.value.active ? orientationBasis(orientation.value) : null
  }
  function setOrientation({ up, origin, headingDeg = 0 }) {
    const c = mainSparseCloud.value
    const next = normalizeOrientation({
      up,
      origin,
      headingDeg,
      sourceStamp: c ? { id: c.id, createdAt: c.createdAt ?? null } : null,
    })
    if (!next || !c) return false
    orientation.value = next
    const f = (v) => v.map((x) => x.toPrecision(4)).join(', ')
    log(
      `Orientation set: up [${f(next.up)}], origin [${f(next.origin)}], heading ${next.headingDeg}°` +
        (validGeoref.value ? ' — the georeference outranks it for georeferenced products' : ''),
      'info',
      'Sparse',
      // Orient… sets it: the console opens that tool too.
      { channel: 'activity', command: 'orient' },
    )
    save()
    return true
  }
  // An edit of the model (Optimize cameras, Gradual selection) keeps its frame: the
  // region and orientation drawn on it carry over to the edited model, rather than
  // going stale as they do on a rebuild. → the names of what carried over
  function carryFrameStamps(before, after) {
    const was = (s) => s && s.id === before.id && (s.createdAt ?? null) === (before.createdAt ?? null)
    const now = { id: after.id, createdAt: after.createdAt ?? null }
    const carried = []
    if (was(region.value?.sourceStamp)) {
      region.value = { ...region.value, sourceStamp: now }
      carried.push('region')
    }
    if (was(orientation.value?.sourceStamp)) {
      orientation.value = { ...orientation.value, sourceStamp: now }
      carried.push('orientation')
    }
    return carried
  }
  function clearOrientation() {
    if (!orientation.value) return
    orientation.value = null
    log('Orientation removed — the local frame is levelled from the cameras again', 'info', 'Sparse', {
      channel: 'activity',
      command: 'orientation clear',
    })
    save()
  }
  function clearRegion() {
    if (!region.value) return
    region.value = null
    log('Region cleared', 'info', 'Sparse', { channel: 'activity', command: 'region clear' })
    save()
  }

  // ── Saved viewpoints (View ▸ Camera ▸ Views) ──
  // Where the 3D view's camera stood, by name, kept with the project; the viewer reads
  // and sets the camera (Viewer3D.vue saveCurrentView / goToView). A view taken in a
  // replaced main model is out of date (core/savedViews.js viewStale).
  const savedViews = ref([])
  const mainStamp = () => {
    const c = mainSparseCloud.value
    return c ? { id: c.id, createdAt: c.createdAt ?? null } : null
  }
  const savedViewStale = (view) => viewStale(view, mainStamp())
  // A view of `camera` under `name` (the next "View n" when none is given); a view of
  // that name already there is replaced. → the view, or null.
  function saveView(name, camera) {
    const n = viewName(name) ?? nextViewName(savedViews.value)
    const existing = savedViews.value.find((v) => v.name === n)
    const view = makeView({ id: existing?.id ?? crypto.randomUUID(), name: n, camera, model: mainStamp() })
    if (!view) return null
    savedViews.value = existing ? savedViews.value.map((v) => (v === existing ? view : v)) : [...savedViews.value, view]
    log(`Saved the 3D view as "${n}"`, 'info', 'Viewer', {
      channel: 'activity',
      command: editCommand('view save', [n]),
    })
    save()
    return view
  }
  // → null, or why not ('empty' | 'taken' | 'missing').
  function renameSavedView(id, name) {
    const before = savedViews.value.find((v) => v.id === id)
    const res = renameView(savedViews.value, id, name)
    if (res.error) return res.error
    savedViews.value = res.views
    const after = res.views.find((v) => v.id === id)
    if (after.name !== before.name) {
      log(`Renamed the saved view "${before.name}" to "${after.name}"`, 'info', 'Viewer', {
        channel: 'activity',
        command: editCommand('view rename', [before.name, after.name]),
      })
      save()
    }
    return null
  }
  function removeSavedView(id) {
    const view = savedViews.value.find((v) => v.id === id)
    if (!view) return false
    savedViews.value = savedViews.value.filter((v) => v !== view)
    log(`Removed the saved view "${view.name}"`, 'info', 'Viewer', {
      channel: 'activity',
      command: editCommand('view remove', [view.name]),
    })
    save()
    return true
  }

  return {
    savedViews,
    savedViewStale,
    saveView,
    renameSavedView,
    removeSavedView,
    region,
    regionState,
    activeRegion,
    setRegion,
    setRegionFromFlight,
    areaSuggestion,
    flightOutline,
    modelUp,
    surveyUp,
    clipToRegion,
    withRegion,
    orientation,
    orientationState,
    activeOrientationBasis,
    setOrientation,
    carryFrameStamps,
    clearOrientation,
    clearRegion,
  }
}
