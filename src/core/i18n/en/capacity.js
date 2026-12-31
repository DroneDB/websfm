// What a project with the limits of a computer says (composables/usePipelineHost.js and
// usePipeline.js; components/modals/capacity/).
export default {
  title: 'Too much for this computer',
  reason: {
    size: 'These photos are too large for this computer: even at {detail} detail their depth maps would be {w, number, ::.000} gigapixels, the limit is {max, number, ::.000}. Use fewer photos or a bigger computer.',
    depth:
      '{detail} detail does not fit this computer: {w, number, ::.000} gigapixels of depth maps, the limit is {max, number, ::.000}.',
    maps: 'The depth maps are at {detail} detail, which does not fit this computer: {w, number, ::.000} gigapixels, the limit is {max, number, ::.000}.',
    detail: '{detail} detail is more than this computer takes. The highest is {max}.',
    memory: 'The dense cloud does not fit in the memory budget.',
    features:
      'These photos will have about {n, number, ::.0} million keypoints, and Sparse Model takes about {max, number, ::.0} million on this computer. This is an estimate.',
    fewerFeatures: '{reason} With Max keypoints at {k, number} they fit.',
    fewerPhotos: '{reason} Use fewer photos or a bigger computer.',
    offer: '{reason} {detail} detail fits.',
    noDetail: '{reason} No lower detail fits: use fewer photos or a bigger computer.',
  },
  useDetail: 'Use {detail} detail',
  useKeypoints: 'Use {k, number} keypoints',
  remakeDepth: 'Make depth maps at {detail}',
  gcp: {
    title: 'GCP accuracy',
    lede: '{n, plural, one {# point has} other {# points have}} no accuracy. Points without an accuracy have no effect on the adjustment.',
    points: 'Points: {names}',
    accuracy: 'Accuracy of these points',
    choose: 'Choose…',
    chooseFirst: 'Choose an accuracy first',
    apply: 'Set and continue',
    skip: 'Continue without',
  },
  waitForIndex: 'Waiting for the point cloud index of "{name}"',
  estimate: 'About {time} left to the orthophoto (estimate)',
  labelled: '{label} · {estimate}',
}
