// Build Depth Maps (components/modals/pipeline/DepthMapsModal.vue) and its step effects
// (core/stepEffects/depthMaps.js).
export default {
  title: 'Build Depth Maps',
  run: 'Build Depth Maps',
  area: {
    suggestion:
      'The photos see {ratio, number, ::.0} times the ground inside the flight outline. An area of interest leaves out the rest: photos that cannot see it get no depth map, and the dense cloud and products end at its edge. Build Depth Maps runs either way.',
    use: 'Use the flight outline',
    taken: 'The Region is now the flight outline. Change or remove it in Tools ▸ Model ▸ Region.',
  },
  quality: {
    label: 'Quality',
    auto: { label: 'Automatic', blurb: 'High where it is quick and fits, else Medium' },
    low: { label: 'Low', blurb: '⅛ native · fastest' },
    medium: { label: 'Medium', blurb: '¼ native · balanced' },
    high: { label: 'High', blurb: '½ native · denser, slower' },
    ultra: { label: 'Ultra', blurb: 'Full native · slowest' },
    overridden:
      'Overridden: the working resolution is fixed at {px, number} px under Advanced. Pick a card to use Quality again.',
    recommended: 'Recommended: {label} — {reason}',
  },
  step: {
    resolution: 'Working resolution and source views',
    patchMatch: 'PatchMatch',
    speckle: 'Clean each depth map',
    crossView: 'Check across views',
  },
  field: {
    maxDim: {
      label: 'Working resolution override',
      hint: 'Leave blank to derive from Quality. A memory pre-flight guards very large values.',
    },
    maxSources: {
      label: 'Source views per image',
      hint: 'Neighbouring images compared against each reference (chosen by shared tie-points).',
    },
    bestK: {
      label: 'Sources aggregated (best-K)',
      hint: 'Average the K best-matching sources per pixel. Blank = auto (≈half the sources, 1–4).',
    },
    keepMaps: { label: 'Keep valid depth maps' },
    method: {
      label: 'Method',
      hint: 'Full is more accurate and complete; it takes about 2–3× as long on a GPU and several times longer without one.',
      auto: 'Auto (Full on the GPU, Fast on the CPU)',
      full: 'Full (ACMH, planar prior, geometric pass)',
      fast: 'Fast (best-K, one pass)',
    },
    window: {
      label: 'Patch window radius',
      hint: 'Half-size of the correlation window (1–5 ⇒ 3×3…11×11). Larger helps low-texture surfaces.',
    },
    iterations: {
      label: 'Iterations (per level)',
      hint: 'Propagation/refinement sweeps at the finest pyramid level (coarser levels get more).',
    },
    speckleFilter: {
      label: 'Speckle / median filter',
      hint: 'Cleans per-image depth noise (drops flying pixels, smooths to the local median) before fusion.',
    },
    filterRelTol: {
      label: 'Speckle tolerance',
      hint: 'Drop a pixel whose depth differs from its 3×3 median by more than this. Lower = more aggressive.',
    },
    geomConsistency: {
      label: 'Cross-view consistency',
      hint: 'Keeps only pixels whose depth other views independently agree with. Removes sky and vegetation, which no photometric gate can catch.',
    },
    flatFill: {
      label: 'Fill clipped surfaces',
      hint: 'A roof or road clipped to white has no depth. It gets the plane that the depths around it lie on; its points are marked synthetic in the cloud.',
    },
    twoPhotoDepths: {
      label: 'Ground seen by two photos',
      hint: 'Where only one other photo sees a point, its agreement is all there is. Where joined keeps such ground only next to ground that more photos confirm.',
      all: 'Keep all',
      joined: 'Where joined',
      none: 'None',
    },
    maxGeomCost: {
      label: 'Agreement tolerance',
      hint: "How closely another view's own depth must round-trip back to this pixel. Lower = stricter.",
    },
    minConsistent: {
      label: 'Consistent views',
      hint: 'Minimum other views that must agree. Blank = auto: 1 for object capture, 2 for aerial / mapping.',
    },
    minGeomAngleDeg: {
      label: 'Minimum parallax',
      hint: 'A view only counts if it sees the point from at least this angle apart. 0 disables.',
    },
    minNcc: {
      label: 'Minimum NCC',
      hint: "Absolute photometric floor per pixel (0–1). The dense cloud's cost gate is only a loose backstop above it.",
    },
  },
  auto: {
    title: 'Depth map detail',
    line: 'Automatic detail {detail}: {why}.',
    pending: 'Automatic: High or Medium, chosen by a short timing after you start, and shown before the maps are made.',
    withNotice: '{line} {notice}',
    replaces:
      '{n, plural, one {The # saved depth map has} other {The # saved depth maps have}} another detail or size and {n, plural, one {is} other {are}} made again.',
    start: 'Start at {detail}',
    use: 'Use {detail}',
    reason: {
      kept: 'it was chosen before for these photos',
      estimate: 'the depth maps at High are estimated at {time}',
      slow: 'the depth maps at High are estimated at {time}, more than {limit}',
      noEstimate: 'the time at High cannot be estimated on this computer',
      limits: 'High is past the limits of this computer',
      memory: 'the memory budget would not let High run without a coarser cloud',
      storage: 'the free storage does not hold High',
    },
  },
  notice: {
    fillLeftOut: {
      title: 'The depth maps were saved without the fill',
      message:
        'Fill clipped surfaces did not fit the memory of this computer or failed, so it was left out; the log says why. The next Depth Maps run tries again, on the maps as they are.',
    },
    start: 'Start',
    cpu: {
      title: 'Depth maps will run on the processor',
      message:
        '{why, select, off {The graphics card is turned off (Settings, Compute tab).} no_gpu {This browser offers no graphics card to compute on.} gpu_too_small {The graphics card is too small for these maps.} gpu_failed {The graphics card gave an error when it was tried.} cpu_faster {The processor is faster than this graphics card for these maps.} equal_rates {The processor is as fast as this graphics card for these maps.} ram_limit {The completed maps are too large for the graphics card.} only_rate {The graphics card did not finish a small test in the time limit.} forced {The processor was chosen in Debug, Flags.} other {The graphics card cannot compute these maps.}} ' +
        'Method: {method, select, full {Full} other {Fast}}. ' +
        '{known, select, yes {Estimated time for matching: {time}.} other {How long matching takes here is not known yet. In a longer run the time left is shown after the first maps.}}' +
        '{method, select, full {} other { For the Full method, which takes much longer on the processor, set Method to Full in Build Depth Maps.}}',
    },
    onlyGpu: {
      title: 'Depth maps go on on the graphics card',
      message:
        'The completed maps are too large for the processor in this memory budget. Method: {method, select, full {Full} other {Fast}}. ' +
        '{known, select, yes {Estimated time for matching: {time}.} other {How long matching takes here is not known yet. In a longer run the time left is shown after the first maps.}}',
    },
    long: {
      title: 'Depth maps will take a long time',
      message:
        'Matching the depth maps with the Full method will take {time} on the graphics card. To use the Fast method instead, set Method to Fast in Build Depth Maps. With Auto the run uses Full.',
    },
    unknown: {
      title: 'Depth maps: time not known yet',
      message:
        'How long matching with the Full method takes on this graphics card is not known yet. In a longer run the time left is shown after the first maps. To use the Fast method instead, set Method to Fast in Build Depth Maps. With Auto the run uses Full.',
    },
  },
  cannotContinue: {
    title: 'The stopped run cannot continue',
    sizes:
      'Its completed depth maps have different sizes and do not fit together. Discard the stopped run and build the depth maps again. Nothing was changed.',
  },
  keep: {
    off: 'Off: every depth map is computed again.',
    none: 'No saved depth map can be kept (none yet, or their cameras or settings changed): all {n, number} are computed.',
    all: 'All {n, plural, one {# saved depth map} other {# saved depth maps}} are kept: their cameras and settings are unchanged, so no depth map is computed again.',
    some:
      '{kept, number} of {n, plural, one {# depth map} other {# depth maps}} are kept (camera and settings unchanged); ' +
      '{computed, plural, one {# map} other {# maps}} are computed, and the check across views runs over all of them.',
  },
  effect: {
    noModel: 'Build the sparse model first: a depth map is computed for each registered image.',
    how: {
      fixed: 'fixed here',
      ultra: "{label}: the originals' own size",
      fraction: '{label}: {fraction} of the largest original, {px, number} px',
    },
    fraction: { low: '⅛', medium: '¼', high: '½' },
    bestK: 'the best {k, number}',
    betterHalf: 'the better half of them (1–4)',
    resolution:
      '{n, plural, one {# depth map} other {# depth maps}}, one per registered image, at up to {px, number} px on the long ' +
      'side ({how}). Each is matched against up to {sources, plural, one {# neighbour} other {# neighbours}} sharing the most tie ' +
      'points; per pixel, {k} are averaged. If that does not fit the memory budget (Settings, Compute tab), the ' +
      'run works at the largest size that does, and says so.',
    full: 'Full method{auto, select, yes { (auto, on the GPU)} other {}}: ACMH view selection, then a pass with planar priors spanning textureless areas, then one that makes each map agree with its neighbours.',
    fast: 'Fast method{auto, select, yes { (auto, on the CPU)} other {}}: best-K view selection, one pass.',
    patchMatch:
      'A {d}×{d} px correlation window; {sweeps, plural, one {# propagation sweep} other {# propagation sweeps}} at the finest level, ' +
      'more at the coarser ones. {method}',
    speckle: {
      on: 'Pixels more than {tol, number} % from the median depth around them are dropped, and the rest smoothed to it, map by map.',
      off: 'Off: each depth map goes on as PatchMatch left it.',
    },
    autoViews: ' (auto for {scene, select, object {an object capture} other {an aerial / mapping}} project)',
    angle: ', seen at least {deg, number}° apart,',
    twoPhoto:
      '{mode, select, all { Where only two photos see the ground, the other one is enough.} joined { Where only two photos see the ground, the other one is enough next to ground that more photos confirm.} none { Ground that only two photos see is dropped.} other {}}',
    fill: ' Clipped surfaces without a depth are then filled from the depths around them.',
    crossView: {
      on:
        'A pixel stays only if at least {views, plural, one {# other view{auto} agrees} other {# other views{auto} agree}} on its depth within ' +
        '{cost, number} px{angle} and its match scores an NCC of {ncc, number} or more.{twoPhoto}{fill} Runs once all maps exist.',
      off: 'Off: no pixel is checked against other views, so sky and vegetation freckles reach the dense cloud.',
    },
  },
  short: {
    noModel: 'no sparse model',
    resolution: '{px, number} px · {sources, plural, one {# view} other {# views}}',
    patchMatch: '{d}×{d} · {sweeps, plural, one {# sweep} other {# sweeps}} · {full, select, yes {Full} other {Fast}}',
    speckle: 'median {tol, number} %',
    crossView: '≥ {views, plural, one {# view} other {# views}} agree',
  },
}
