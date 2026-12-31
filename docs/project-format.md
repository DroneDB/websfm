# The project format

A WebSfM project is a folder: in the browser's Origin Private File System, in a folder
on disk the user picked, or zipped as a `.websfm` file (the same layout with a
`manifest.json` in front). This page lists what the folder holds, and the rule for
changing any of it.

## Changing the format

`project.json` records the format a project was saved in (`formatVersion`,
[`src/core/projectFormat.js`](../src/core/projectFormat.js)). This fork has a range of its
own, from 1000: upstream WebSfM refuses its projects as newer, and it refuses upstream's.

**Until the first public release, only the current format opens**
(`PROJECT_FORMAT_MIN` equals `PROJECT_FORMAT_VERSION`). A project of any other format is
not opened and nothing of it is changed: the message offers to start a new project from its
photos, or to delete it. There are no migration steps, no readers of older layouts and no
fixtures of them.

- **An added field** whose absence has a safe meaning changes no version: the code that
  reads it supplies the default (`data.scaleFit ?? null`).
- **Any other change** to a saved document or file (a field renamed or moved, a new
  structure, a value whose meaning changed, a new layout of a binary file) raises
  `PROJECT_FORMAT_VERSION` by 1.
- **Then make the test project again:** `node scripts/fixtures/make-project-fixture.mjs
  <work dir>` saves a small project in the new format under
  `tests/fixtures/projects/v<n>/`. Commit it and delete the one before:
  [`tests/browser/project-format.spec.js`](../tests/browser/project-format.spec.js) opens
  it and checks that it holds what it held when it was saved.

**From the first public release on**, a project saved by each public release opens.
`PROJECT_FORMAT_MIN` is that release's format, and each later change adds, in the same
commit, a step to `FORMAT_MIGRATIONS` in
[`src/core/formatMigrations.js`](../src/core/formatMigrations.js), with a unit test and the
fixture of the release it migrates from. The step is pure (JSON in, JSON out). The app
migrates an older project in its own storage before anything reads it, keeps a copy of each
document it rewrites (`<name>.v<n>.bak`), and logs one line per step. What is migrated:

- **The core data** of a project (the photos, the alignment, the settings and everything
  this page marks as "user data") are migrated.
- **An imported or edited cloud, mesh or raster** is converted, or its old layout stays
  readable.
- **What a step can make again** (depth maps, keypoints, descriptors, matches, the clouds
  and products of a step) is not converted. When its layout changed, it is removed and made
  again. Before the migration, the user sees which parts must be made again, that the core
  data stay, and chooses to continue or to leave the project as it is.
- Project files kept in a dataset follow the same rule.

A unit test fails when `FORMAT_MIGRATIONS` has no step for a version between
`PROJECT_FORMAT_MIN` and `PROJECT_FORMAT_VERSION`, and the browser test fails when no
fixture of the current version exists.

**Newer versions, the other way round.** An older version never opens a project that
a newer one has opened, whatever its format: it writes its documents from what it
knows, so saving would drop what the newer one added. Opening a project stamps
`newestAppVersion` in `project.json` (only ever raised), and `projectFormatProblem`
refuses a project whose stamp is newer than the running version. This matters for the
pinned copies of old releases at `/v/<version>/`, which share the projects of the
newest one ([deployment.md ▸ Pinned versions](deployment.md#pinned-versions)).

## What a project folder holds

The folder's top holds only `project.json` and folders
([`projectLayout.js`](../src/core/projectLayout.js)): `data/` for the small documents of
user data, `reconstruction/` for the model, `internal/` for what WebSfM keeps for itself,
beside the folders of images, features, matches and products.

"Recompute" says what is lost when the file is missing: *cheap* files are rebuilt on
open or on demand, *a run* means the user has to run that step again, and *user data*
cannot be recomputed at all.

| Path | Written by | Contents | Recompute |
| --- | --- | --- | --- |
| `project.json` | `useImagesStore`, `useProjectsStore` | name, scene type, CRS (and fetched CRS definitions), the automatic detail chosen for its depth maps (`depthDetail`: `detail` and `work`, a key of the photos and the Region it was chosen for; absent: none kept), the image list with each image's metadata and status (with the fiducial marks Detect Fiducials left to review, `fiducialDrafts`; absent: none; and its `note`, absent: none), image groups, `formatVersion`, `newestAppVersion` | user data |
| `project.json`, in an image record | `useImagesStore` (ingest), `useProjectsStore` | for a photo that came from a DroneDB dataset: `originalName` (its file name there), `datasetPath` (its path in the dataset) and `hash` (the hash of that dataset entry). All three are optional; absent: the photo was added from this computer | user data |
| `data/sensors.json` | `useSensorsStore` | cameras: size, pixel size, focal length, principal point, distortion, fiducial or reseau calibration | user data |
| `images/<uuid>` | `useImagesStore` (ingest) | the original photos, as imported | user data |
| `images/index.csv` | `useImagesStore` (with `project.json`, and on open) | which file under `images/` is which photo: `file,name,original_name` ([`imageIndex.js`](../src/core/io/imageIndex.js)); for people browsing the folder, never read back | cheap |
| `masks/<uuid>.png` | `useImagesStore` (masks) | image masks: the mask every run reads | user data, or a run (Masks) |
| `masks/<uuid>.base.png`, `<uuid>.paint.png` | `useImagesStore` (masks) | a photo painted by hand: the base its rules and files made, and the painting on top (red masked, green kept by hand; [`mask.js`](../src/core/mask.js) ▸ Layers). Only for a photo whose image record has `maskPaint` (and `maskBase` for a base); absent: the mask is all base, as in projects from before | user data |
| `images-derived/` | `useImagesStore` (thumbnails) | thumbnails and transcoded previews | cheap |
| `keypoints/<uuid>.<id>.bin`, `keypoint_colors/`, `descriptors/` | `useImagesStore` (detection) | features per image, in files named by the photo and the detection: the image record's `featuresId` says which are the photo's (absent: `<uuid>` alone), and others are removed on open ([`featureFiles.js`](../src/core/features/featureFiles.js)); descriptors as `<uuid>.<id>.u8` (SIFT: RootSIFT × 512 in one byte a value, COLMAP's encoding) or `.bin` (Float32: the learned detectors'); the file name says which ([`opfs/features.js`](../src/utils/opfs/features.js)) | a run (Detect) |
| `matches/matches.json` + `.bin` sidecars | `useMatchesStore` | every pair's matches, fundamental matrix, counts, flags, H/F ratio and the pairs that the subset gate stopped (absent: none), as one packed document; `features` names the detection whose keypoints they number, per photo (null or absent: one without an ID), and pairs of any other are left out on open ([`matchStorage.js`](../src/core/features/matchStorage.js)) | a run (Match) |
| `reconstruction/reconstruction.json` + `.bin` sidecars | `useReconstructionStore` (persistence) | the clouds and meshes (sparse, dense, imported, edited) with cameras, tracks, colours, normals, texture; each sparse cloud's own `calibration` (the lens and film frame its cameras were solved in, from format 4; [`displayFrame.js`](../src/core/sfm/displayFrame.js) calibrationSnapshot; with each photo's atmospheric refraction warp in `refraction`, absent: none) and, after a Hold to a reference DEM placed by camera positions, its `heldFrame` (absent: the georeference is fitted as before); its `pairCheck`, the pairs scored against it by the Sparse Model run (a header in the document, the columns in a `pairCheck` sidecar; [`pairAgreement.js`](../src/core/sfm/pairAgreement.js); absent: not checked); each cloud's `note` (absent: none); the Region (`region`: a box `min`/`max`, and for an outline also `polygon` with `up`, `ring` and `heights`, in which case `min`/`max` are its bounds; absent: none); georeference, run summaries ([`opfs/reconstruction.js`](../src/utils/opfs/reconstruction.js) lists the sidecars) | a run (Sparse, Dense, Mesh) or user data (imports, edits) |
| `lod/<name>.lod`, `.hier`, `.copc.laz` | `useReconstructionStore` (cloudLod) | octrees: the only points of a dense cloud that was computed, or edited, classified or merged from computed ones (positions, colours, classes and other attributes, and normals of 4 bytes; its record says `keptInOctree` and has no array files); level-of-detail octrees of big clouds that keep their arrays (imported, made from an import, transformed or aligned); streamed clouds (imported ones and their edits); an imported COPC file | a run, or user data (the only copy of a streamed import, its edits and a cloud edited by hand) |
| `depthmaps/index.json`, `<uuid>.{depth,cost,nrm,rgb}.bin`, `<uuid>.png` | `useReconstructionStore` (dense) | depth maps and their previews ([`opfs/depth.js`](../src/utils/opfs/depth.js)), 9 B a pixel: depth in 16 bits, linear in the logarithm of the depth between the near and far ends in the file's first 8 bytes (0: no value), cost 1 byte (254: a pixel filled from the plane around a flat region, not matched; a matched cost is at most 200), normals octahedral 3 bytes, colour 3 bytes ([`depthMapCodec.js`](../src/core/dense/depthMapCodec.js)); the index's `mapsKey` and `cameraKeys` say which maps a later run may keep, and each map's `sources` the photos it was matched against (absent: kept only when no camera changed) ([`depthReuse.js`](../src/core/dense/depthReuse.js); an index without them keeps none); its `region` is the Region the maps were made for, in the form of `reconstruction.json` (absent: none); `fill`: true where the maps have their clipped surfaces filled, false where not, `"partial"` while they are being rewritten or where the fill was left out (absent: unknown, saved before the field) | a run (Depth Maps) |
| `products/<stem>.json` + `.bin` sidecars | `useReconstructionStore` (products) | DEMs and orthophotos: grid, geotransform, CRS, rasters, COGs, previews, `note` (absent: none), an orthophoto's `sourceIndex` with its `sourceLabels` sidecar, the photo of each coarse cell (absent: none, an Average blend or an older ortho) ([`opfs/products.js`](../src/utils/opfs/products.js)) | a run (DEM, Orthophoto) |
| `external/index.json`, `<id>.{bin,cog,src}` | `useExternalStore` | imported reference rasters (DEMs, orthophotos), reflectance maps (`origin: 'reflectance'`, with `bandNames`), and their display planes; a record whose pixels were written again names their file in `planeFile` (absent: `<id>.bin`); the index's `gone` lists the rasters removed whose files may still be there (absent: none); a file of a raster in neither is kept, as the list can be what was lost, and Check files names it ([`rasterFiles.js`](../src/core/io/rasterFiles.js)) | user data (the import) |
| `preview.jpg` | `useProjectPreview` | a small picture of the 3D view, for the project list; absent: none shown | cheap |
| `internal/dialogs.json` | `useDialogSettings` | each Reconstruct dialog's last-run settings, as differences from its defaults, and their `version` (a file without one holds earlier defaults, which are read as unset) | cheap (the defaults) |
| `data/gcps.json` | `useGcpsStore` | ground control points, check points and markers with their image marks and `note` (absent: none) | user data |
| `data/poses.json` | `usePosesStore` | imported or EXIF camera positions and orientations | user data |
| `data/scalebars.json` | `useScaleBarsStore` | scale bars between two markers | user data |
| `data/measurements.json` | `useMeasurementsStore` | saved measurements | user data |
| `data/footprints.json` | `useFootprintsStore` | vector sets: image footprints, contours, imported polygons and lines, boxes marked on a map | a run, or user data (imports) |
| `data/workflows.json` | `useWorkflowsStore` | Workflow Builder graphs and their run records | user data |
| `data/dronedb.json` | a save into a dataset ([`projectSummary.js`](../src/core/dronedb/projectSummary.js)) | only in a `.websfm` file kept in a DroneDB dataset, never in a project folder: the project ID, the dataset and the path of the file, the build that wrote it, a summary, and the photos that are not in the file because the dataset has them. See [below](#the-document-of-a-file-in-a-dataset). It is not copied when the file is opened, and each save writes a new one | — |
| `internal/runs/<stage>.json` | the stage's run (detect, match, depth) | a run journal while the run is under way ([`runJournal.js`](../src/core/runJournal.js)); left behind by a tab that died, it lets the run continue; never archived | — |
| `internal/runs/dataset-photos/` | [`pendingPhotos.js`](../src/utils/dronedb/pendingPhotos.js) | the photos still to import from a DroneDB dataset: the list and the files that arrived; never archived | — |
| `internal/log.ndjson`, `internal/log-<nnnn>.ndjson` | `useLogStore` | the console, one line per entry: `log.ndjson` is appended to, and past 4 MiB it moves aside as the next numbered segment, the oldest beyond 15 removed ([`log.js`](../src/utils/opfs/log.js)); a version that knows only `log.ndjson` reads the newest segment; never archived, copied with a move between storages | — |
| `internal/history/<stem>.<time>.json` | the `data/` documents' saves ([`documents.js`](../src/utils/opfs/documents.js)) | earlier versions of the `data/` documents, the one on disk copied before a save writes over it when the newest copy is old enough, the last 20 of each, and before a purge or a restore whatever its age; `<time>` is when that version was saved, in ms ([`documentHistory.js`](../src/core/documentHistory.js)); Project Settings ▸ Automatic backups puts one back; never archived | — |
| `internal/backups/<path>.v<n>.bak`, `internal/format-migration.json` | format migration | the copies a migration kept, and its progress while it runs; never archived | — |
| `data/<name>.unreadable.json`, `external/index.unreadable.json`, `<path>.unreadable.json` | opening or migrating a project | a document that was there but could not be read or parsed, set aside before the project went on without it ([`base.js`](../src/utils/opfs/base.js) `readJsonDocument`); one whose bytes could not even be copied is not written over in that session, and a migration stops before it | user data |

The descriptors and the depth maps (planes and index) are intermediate files: a user can
delete them ([`intermediates.js`](../src/core/intermediates.js)), so their absence is no
damage. A step that needs descriptors detects the photos again, and Depth Maps makes the maps.

### Two clouds can name the same file

`reconstruction/reconstruction.json` maps each array of each cloud (`<cloud id>.<array>`)
to a binary file, in `binaryFiles`. Two entries can name the same file. Classify Points of
a large cloud adds classes to the points it was given, without a copy of them, so the new
cloud can name the positions, colours and normals files of its source and writes only its
own arrays. A save removes a file only when no cloud names it any more, a project file
holds it once, and after a load the clouds share one copy in memory. A tool that reads or
rewrites a project must not take a file to belong to one cloud only.

### The document of a file in a dataset

`data/dronedb.json` holds:

| Field | Contents |
| --- | --- |
| `schema` | version of this document, now 1 |
| `hubBuild` | the DroneDB build that wrote the file ([DRONEDB.md](../DRONEDB.md#build-number)) |
| `projectId` | the ID the project keeps in each copy opened from the file |
| `org`, `ds`, `path` | organization, dataset and path the file was saved to |
| `summary` | `photos`, `megapixels`, `workingMegapixels` (the depth maps of the aligned photos together; absent in older files), `detail` (or null) and `photoBytes`, to judge the project before the download |
| `references` | `uuid`, `path` and `hash` of each photo that stayed in the dataset |

It is read before the download. A file with a higher `hubBuild` or `schema` than the
running build knows is refused as written by a newer version. A document with a missing or
unsafe value is refused too. Opening from DroneDB links the local copy to the dataset and
path where the user opened the file, whatever the document says there.

A referenced photo is not in the file. A `.websfm` file downloaded from a dataset and
opened from disk therefore lacks the pixels of those photos. The fork does not copy the
document into that project. Upstream WebSfM does not know it: it unpacks it like any other
file and does not fetch the referenced photos.

### Files that belong to the project

A project folder on disk can also hold other files of the user. WebSfM knows its own files
by their path and name: the list is `PROJECT_FOLDERS` and `TOP_FILES` in
[`projectArchive.js`](../src/core/io/projectArchive.js). In a folder with files per photo
(`images/`, `masks/`, `keypoints/` …), the name must start with the `uuid` of a photo in
`project.json`.

- A save into a dataset takes only the files in the list.
- When a copy from a dataset replaces the project in a folder on disk, only the files in the
  list, and the local files of WebSfM (`isOwnFile`: log, run journals, earlier versions,
  migration copies), are removed or overwritten. If another file has the name of a file that
  the project needs, the replacement stops before it changes anything, and names the file.
  Only features, previews and depth maps that a removed photo left behind are overwritten.
- A `.websfm` file saved to this computer, and a duplicate of a project, still take the other
  files too.

**A new kind of project file must be added to the list.** Without it, the file is missing
from every save into a dataset, and WebSfM does not see a change to it. A unit test checks
the list against the saved projects in `tests/fixtures/projects/`, so make the new fixture
with a project that has the new file.

Two things a project uses are kept outside its folder, in the browser: the datum grids the
user loaded (`websfm/datum-grids/`, one set for every project; on another computer the
CRS picker offers the grid again), and how long each step took last time.

Some documents carry their own `version` field as well (`reconstruction/reconstruction.json`,
`depthmaps/index.json`, `external/index.json`, `measurements.json`, fiducial
calibrations). A reader may check it, but `formatVersion` is what decides whether and
how a project is migrated.
