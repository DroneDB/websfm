// Deleting the intermediate files (composables/useIntermediateFiles.js): the question
// and its answers.
export default {
  title: 'Delete intermediate files?',
  frees: 'This frees {size}.',
  depthAgain:
    'Depth maps of {n, plural, one {# photo} other {# photos}}: a new dense cloud or orthophoto needs Depth Maps run again first, which takes as long as before.',
  descriptorsAgain:
    'Descriptors of {n, plural, one {# photo} other {# photos}}: new matching, a new sparse model or a COLMAP database export first detects these photos again, by itself.',
  descriptorsKept:
    '{n, plural, one {# photo keeps its descriptors: they cannot be made again.} other {# photos keep their descriptors: they cannot be made again.}}',
  stays: 'Photos, keypoints, matches, models, control points, masks, measurements and all clouds and products stay.',
  running: 'Deleting the intermediate files',
  confirm: 'Delete',
  keep: 'Keep',
  done: '{size} of intermediate files deleted',
  none: 'There are no intermediate files to delete',
  failed: 'Deleting the intermediate files failed: {error}',
}
