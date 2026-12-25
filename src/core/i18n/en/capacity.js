// What a project with the limits of a computer says (composables/usePipelineHost.js and
// usePipeline.js; components/modals/capacity/).
export default {
  title: 'Too much for this computer',
  reason: {
    photos:
      '{n, number} photos are more than this computer takes ({max, number}). You can still view and publish the results.',
    depth:
      '{detail} detail does not fit this computer: {w, number, ::.000} gigapixels of depth maps, the limit is {max, number, ::.000}.',
    maps: 'The depth maps are at {detail} detail, which does not fit this computer: {w, number, ::.000} gigapixels, the limit is {max, number, ::.000}.',
    detail: '{detail} detail is more than this computer takes. The highest is {max}.',
    memory: 'The dense cloud does not fit in the memory budget.',
    offer: '{reason} {detail} detail fits.',
    noDetail: '{reason} No lower detail fits: use fewer photos or a bigger computer.',
  },
  useDetail: 'Use {detail} detail',
  remakeDepth: 'Make depth maps at {detail}',
  mesh: {
    title: 'The mesh does not fit in memory',
    quality: 'This browser cannot solve a mesh this fine. Build it again at {quality} quality?',
    depth: 'This browser cannot solve a mesh this fine. Build it again with the octree depth lowered by one?',
    run: 'Build again',
  },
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
