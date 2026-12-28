# Notes for agents: stores

- A store run (`generateOrtho`, `generateDem`, …) takes run units, not the dialog's:
  build its settings with `core/runSettings.js`, as the dialogs and the Workflow Builder
  do. The defaults are in dialog units (`maxCost: 0` means off in the dialog and a zero
  cost limit in the run; `depthTolRel` is a percentage), so `{ ...ORTHO_DEFAULTS }`
  passed straight in gives an empty orthophoto.
- Per-project state registers with `registerProjectStore` (`projectStores.js`), or it
  neither saves nor reopens with the project.
- Turn reactive data into plain arrays before posting it to a worker; big data stays
  in typed arrays (ARCHITECTURE ▸ *Conventions worth knowing*).
- A change to what a project saves follows docs/project-format.md (a default for a new
  field, or a format migration with its fixture).
- A run's loop that reads files or waits (keypoints, photos still being prepared) calls
  `throwIfCancelled()` (computeClient) per item, or a Cancel waits for its next worker
  job; after `commitRun()` it no longer throws.
- A run journal's phase must be on disk before files are changed by it. `journalWriter`
  swallows a failed write: check that it succeeded before planes or matches are moved.
- Never end a worker that has a file open: let it close the file and answer first. Nothing
  tells when the browser frees the files of an ended worker, and the next open of them fails.
- A worker gets a photo as `photoSourceOf(img)` (the stored file), never its object URL.
  `computeSourceOf` only makes keys.
- A step that reads descriptors calls `restoreDescriptors` first and stops when `failed` is
  not empty: they may have been deleted with the intermediate files.
- A computed dense cloud is kept in its octree and lets `pos`, `col` and `nrm` go at any
  moment after its build. Read points through `withCloudPoints` or `holdCloudPoints`, never
  from the record; an octree gives them in the order of its nodes.
- A Region may be a polygon. Test points with `regionContains` and hand a run
  `regionCopy(region)`: `min` and `max` alone are its bounds and widen it without a word.
