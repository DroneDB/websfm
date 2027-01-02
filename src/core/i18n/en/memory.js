// What a step says about the memory budget, before it starts (stores/memory.js): that
// its result is reduced so that it fits, or that it does not fit at all.
export default {
  step: {
    detect: 'Detect Features',
    match: 'Match Features',
    sparse: 'Sparse Model',
    depth: 'Depth Maps',
    dense: 'Dense Cloud',
    dem: 'DEM',
    ortho: 'Orthophoto',
    mesh: 'Mesh',
    texture: 'Texture',
    classify: 'Point cloud tool',
    points: 'Reading the point cloud',
    reflectance: 'Reflectance Map',
    fiducials: 'Fiducial detection',
    text: 'Read text',
  },
  toast: {
    reduced: '{step}: reduced result',
    refused: '{step}: not enough memory',
    filesFull: '{step}: not enough browser storage',
  },
  refused: '{step} did not start: it needs about {need} of memory and {available} is available. {remedy}',
  stopped: '{step} stopped: it needs about {need} of memory and {available} is available. {remedy}',
  filesFull:
    'The photos that do not fit in memory need about {need} of browser storage for temporary files, and {full, select, yes {it is full} other {{free} of it is free}}{why, select, none {} other { ({why})}}. {remedy}',
  refusedOver: 'It needs about {need} of memory and {available} is available. {remedy}',
  reduced: '{change}, so that the step fits in memory: {need} needed, {available} available.',
  reducedVram: '{change}, so that the step fits in the graphics memory: {need} needed, {available} available.',
  reducedBuffer:
    '{change}, as the browser gives no buffer of the size needed on this graphics processor: {need} needed, {available} at most.',
  change: {
    depthSize: 'Depth maps are made at {px, number} px instead of {asked, number} px',
    depthTiles: 'Each depth map is computed in tiles, which can change it slightly',
    fusionCell: 'The dense cloud gets a coarser point spacing, {scale} times the ground sample instead of {asked}',
    fusionStep: 'The dense cloud reads one pixel in {step, number} along each side of the depth maps',
    demMean: 'Each cell takes the mean of its points, not their top surface or median',
    demArea: 'Gaps of the DEM are left empty',
    demSurvey: 'The DEM fills only the gaps its points surround, not the area the photos survey',
    demPoints: 'Only part of the points of the cloud are read',
    demSurface: 'The orthophoto reads a coarser copy of the DEM',
    meshTiles: 'The mesh is solved in {n, number} tiles, so it differs a little from one solved in one piece',
    meshDepth: 'The mesh is built at a lower quality, octree depth {depth, number} instead of {asked, number}',
    meshFinish:
      'The mesh is built at a lower quality, octree depth {depth, number} instead of {asked, number}: joining and simplifying it would need more memory than there is',
    meshLeaf:
      'The mesh is built at a lower quality, with octree leaves {times, number} times as large{finish, select, yes {: joining and simplifying a finer one would need more memory than there is} other {}}',
    texturePages: 'The texture uses {pages, plural, one {# page} other {# pages}} instead of {asked, number}',
    cloudTiles: 'The point cloud is processed in smaller tiles, which can change the result slightly where they meet',
    sparseGuided: 'Guided track extension is left out',
  },
  remedy: {
    detect: 'Raise the memory budget (Settings, Compute tab), turn Tiling on, or detect at a lower resolution.',
    budget: 'Raise the memory budget (Settings, Compute tab), or close the project’s other large data.',
    depthContinue:
      'Raise the memory budget (Settings, Compute tab), or discard the stopped run and start again at a smaller size. The completed maps are kept, and the question is asked again when the project is opened.',
    depth: 'Choose a lower Quality, or raise the memory budget (Settings, Compute tab).',
    dense:
      'Raise the point density sample step, set a Region, make depth maps at a lower Quality, or raise the memory budget (Settings, Compute tab).',
    dem: 'Choose a coarser cell size, set a Region, or raise the memory budget (Settings, Compute tab).',
    ortho: 'Choose a coarser cell size, or raise the memory budget (Settings, Compute tab).',
    storage:
      'Free storage, for example by deleting a project, or raise the memory budget (Settings, Compute tab), so that fewer photos need a file.',
    mesh: 'Set a Region around part of the scene, or raise the memory budget (Settings, Compute tab).',
    texture: 'Decimate the mesh, use smaller pages, or raise the memory budget (Settings, Compute tab).',
    sparse: 'Use fewer photos or fewer keypoints per photo, or raise the memory budget (Settings, Compute tab).',
  },
}
