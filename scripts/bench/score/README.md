# Quality scorers

The scorers of the table, but its last row, are run as `node
scripts/bench/score/<name>.mjs … --out x.json`: each prints its result and writes it to
`--out`. A missing input, no overlap or too few cameras is an error with a
reason and a non-zero exit, never a zero or a NaN; a figure that one input cannot give is
`{"available": false, "reason": …}`. Sampling is seeded (`--seed`), so the same input
gives the same output. What `lidar-score.mjs --config` and `dense.mjs` measure of a cloud is
chosen by a hash of each point's place, never by its place in the file: the same cloud in
another order has the same score to the last digit, and two programs that write their points
in different orders are judged alike. A mesh is sampled at random over its area, so another
order of its faces draws other points. Photos are matched by name without folder and
extension, in lower case. Rasters are read in blocks.

What a run has nothing for is left out of its error figures, so each result also says how
much that was: `coveragePct` (cells, surface, pixels), `keptPct` (cells under left-out photos),
`matchedPct` (blocks), `missing`, `dropped` or `tooFewBlocks` (photos). Read an error together
with its share. Where A and B are scored in one call their errors are over what both have; in
`leftout` a cell that either leaves out is left out of both before a block is matched, so no
run drops its own errors. `comparable: false` comes with a `reason` and with `smaller`, the run
that answers for less, when they differ by more than this:

- cells and surface (`coveragePct`, `keptPct`): 0.5 points. They are shares of very many cells,
  so chance is far smaller than that.
- blocks: with a the blocks that A alone matches and b those that B alone matches,
  |a − b| > max(0.5 % of the blocks, 2·√(a + b)). A block of a hundred is a whole point, so half
  a point would flag chance. Of two equal runs a block matched by one alone is as likely the
  other's: |a − b| is then about √(a + b), and beyond twice that about once in 20 times.

`dense`, `depth` and `mesh-distance` score one run a call: `compare.mjs --a <x.json> --b
<y.json>` says the same of two of their outputs, with their figures side by side, and refuses
two that were scored against another truth or with other settings (`basis`).

`against` is `truth` (exact, `--truth`) or `reference` (another run or a survey,
`--reference`); options called `--truth-…` go with either.
`heights` names the vertical datum of the two sides, null where it is not known (a DEM file
does not say: `dem.mjs --heights`), and whether they are the same.

| Scorer | What it reports |
|---|---|
| `positions.mjs` | camera centres against truth or RTK: after a similarity fit (H and V, dome, rotation) and with no fit; whether the run was held to positions |
| `checkpoints.mjs` | surveyed points the run never got, triangulated from fixed image marks with its cameras, with no fit: horizontal and vertical errors, mean height error, bend, tilt, scale, and the marks' reprojection with the worst mark ([below](#surveyed-checkpoints)) |
| `dem.mjs` | height differences on common cells (median, NMAD, RMSE, share over 1 m), covered cells, sideways shift, roughness on flat ground; `--crop cameras.json` keeps the area inside the outline of the true cameras |
| `ortho-shift.mjs` | block shift of one or two orthophotos against a reference, covered cells, matched blocks and those beyond the search, with the app's sharpness and seam figures |
| `ortho-quality.mjs` | one orthophoto, or a textured OBJ export seen from above, against the true orthophoto: covered area, holes, clipped spots, colour error, detail (correlation of the fine part of blocks brought together: median and worst tenth), shift |
| `mesh-distance.mjs` | distance between two meshes, both ways, with the share within thresholds, inside the outline of the truth. The distance is to the nearest point, so a mesh raised by d reads d·cos(slope), and one moved sideways over flat ground reads near 0: `dem.mjs` and `ortho-shift.mjs` measure that |
| `dense.mjs` | dense cloud against the true surface: bias and NMAD of the signed distance, unsigned median and p95, coverage |
| `depth.mjs` | share of depth pixels within 1 % of the true or reference depth, coverage; a photo with no map has none of its pixels. `withinOfTruthPct` holds both and is the figure for a limit. Against a truth, a georeferenced run also gets `pointError`: how far the points of its maps lie from the true ones in the world, which alone shows a camera that is off |
| `leftout.mjs` | photos left out: the seeded variants, and the shift and colour of their prediction by one or two runs on one fixed grid. `steep` (blocks seen up to 30° from the vertical) is the figure for a limit; `oblique` is for the reader: a height error moves the prediction there by more than itself |
| `compare.mjs` | whether two outputs of `dense`, `depth` or `mesh-distance` can be compared |
| `warps.mjs`, `repeatability.mjs` | homography warps of photos, and keypoint repeatability on them (3 px) |
| `lidar-score.mjs --config` | a dense cloud, a DEM or a mesh against a laser scan, by class of surface: accuracy, completeness, F-score, points in the air and the false ones of them, raised things lacking, wires, lamps and poles it has, a DEM's heights beside steps ([below](#against-a-laser-scan)) |
| `camera-check.mjs`, `lidar-score.mjs` (positional), `eth3d*.{mjs,py}`, `classify-score.mjs` | ETH3D cameras, a cloud on a scan's flat cells, ETH3D clouds, classes |

Run with no arguments, each of them prints its options.

## Against a laser scan

```sh
node scripts/bench/score/lidar-score.mjs --config <bench config.json> --out scan.json     # prepare only
node scripts/bench/score/lidar-score.mjs --config <bench config.json> --cloud <x.dense.project.bin> --run <out.json> --out x.json
node scripts/bench/score/lidar-score.mjs --config <bench config.json> --dem <x.dem.tif> --out y.json
node scripts/bench/score/lidar-score.mjs --config <bench config.json> --mesh <x.mesh.ply> --out z.json
```

The config's `reference.lidar` has `dir` (LAS or LAZ, a folder or one file), `crs`,
`noiseClasses` (the point classes that are no surface; 7 and 18 when not given), `surface`
(where the prepared scan is stored; else the shared cache) and `mask` (corners `[E, N]`, or
a JSON file of them: only what lies inside their convex outline is scored) and, where
known, `verticalDatum` (told in the result's `heights`). Scan and product must be in one
CRS and count heights from one zero: nothing is converted. The cloud is a `.las`, a
`.dense.project.bin` or a `.dense.bin` with its run, and must hold every point of the run.

**The scan is prepared once.** Points that stand alone are dropped, the ground is the app's
cloth filter under the lowest point of each metre, and each half-metre cell gets a class from
the plane of the points about it, its height above the ground and the share of its points
that are one of several echoes of a pulse: `flat` ground, `raised` smooth surfaces (roofs),
`vegetation`, `other` (walls, edges, rough or sloping ground). Change a constant in
`lib/lidarSurface.mjs` and `VERSION` with it, or the stored scan stays. Each version has its
own folder in `surface` (`v2`, …), so an older checkout keeps reading its own. The noise
classes and the points that stand alone are stored beside the surface: they hold most of a
scan's wires.

**Steps** (`steps`, a DEM only): on squares of `--step-cell` metres (0.25) that hold at least
four points of the scan, the DEM's highest cell against the highest point and the mean of its
cells against the mean of the points: RMSE, mean and share more than 1 m wrong, `within1`
square of a step of 1 m (roof edge, wall, crown), `within2`, and `away`. Both conventions are
given because beside a wall they differ by up to half its height. `within2Of` parts the steps
by whether leaves are within a metre. Keep the square well above the DEM's cell.

**Distances** go to the plane of the scan's points about the nearest one where they make a
plane, else to the nearest point, so a place between two points of a smooth surface is on it
whatever their spacing.

**The product's error as a whole is taken out first** and reported under `alignment`: shift,
yaw, tilt, scale and bend (the height that grows with the square of the distance from the
centre; `bendCm` is its value at `radiusM`). It is found on the flat and raised cells inside
the mask: tile by tile first, then point to plane. `unaligned` has the figures of the smooth
classes and the air without it.

**Figures**, for each class and for `smooth` (flat and raised) and `all`:

- accuracy: signed bias, median distance, NMAD, p95 and `accuracyPct` within 5 and 10 cm,
  over points spread evenly over the ground the product covers (a random one of each 0.25 m
  square, drawn by the hash of its place);
- completeness: `completenessPct` of places of the scan's top surface (the highest point of
  each 0.25 m square, moved onto its plane) that the product has within 5 and 10 cm, and
  `missingPct` with nothing within 0.5 m. A hole is counted from 0.5 m inside its edge;
- `fScore`, the harmonic mean of the two;
- `air`: points (every point of a cloud or a mesh sample, every cell of a DEM) more than 2
  and 5 m above every point of the scan's surface within 1 m sideways (`above2m`, `above5m`),
  `noScan` those with no scan point there. **The false ones are `false2m` and `false5m`**:
  those of them with no point of the raw scan, noise and lone points included, within 0.3 m in
  space. The surface leaves thin things out, so a product that has the wires of a street gets
  many points `above` and few `false`. `nearByChance` says how many of them would pass 1.5 m
  beside their place. A wire whose echoes lie more than 0.6 m apart still gives false points
  between them;
- `thinThings`, for information: places of the scan's `hanging` things (wires, lamps) and
  `poles` between 3.5 and 25 m above the ground, `pct` those within 0.3 m of which the product
  has a point, `byChancePct` the same 1.5 m beside them. Found in the raw scan by
  `lib/lidarThin.mjs`, away from leaves and roofs, one place a cube of half a metre;
- `raisedLacking`: the cells of things more than 2 m above the ground (and wider than one
  cell) within 1 m of which the product never comes within 2 m of their height. Not for a
  mesh.

A mesh's completeness is the distance to its triangles. A DEM is scored at its cells, its
completeness vertically (turned to the surface's normal). One product a run:
`compare.mjs` compares two, and refuses another scan, mask, tolerances or sample.

What it cannot say: how a lens or the absolute positions are off where the scan's own
cameras are what it was adjusted to, and anything finer than the scan's noise.

## Surveyed checkpoints

`checkpoints.mjs --run <out.json> --points <file> --marks <marks.json>` needs a georeferenced
run with its cameras exported (`exportCameras`). The points file holds `label lat lon h`
lines, ellipsoidal heights, in the datum of the run's camera positions; marks.json holds
`{label: {photo: [x, y, …]}}` in pixel edges. `prep/eurosdr_marks.py` writes both for the
EuroSDR RPAS set.

A point is the least squares of its marks' reprojection, in the run's model, taken through the
run's georeference and compared in east-north-up metres about the surveyed points (so the
scale of a map projection plays no part). Nothing is fitted to the points: `bend`, `tilt`,
`scalePct` and `rotationDeg` describe what is left and are not removed. A point with fewer
than 3 marks in registered photos is left out and listed (`points.skipped`), so read an error
with `points.used`, and compare two runs only when their points and marks are the same.
`marks.worst` is the mark that lies furthest from the point of the other marks: a wrong mark
shows there at its full size. `positionsInSolve` says what held the run.

## Inputs

**Truth cameras** (`--truth`, `--cameras`, `--origin`): world-to-camera rotation (x right,
y down, z forward) and centre in east-north-up metres about the origin; one lens for all
photos, with the first pixel's centre at (0, 0).

```json
{ "origin": { "lat": 0, "lon": 0, "h": 0 }, "crs": "EPSG:32632",
  "cameras": { "a.jpg": { "R": [[1,0,0],[0,-1,0],[0,0,-1]], "C": [0, 0, 100] } },
  "lens": { "width": 4000, "height": 3000, "fx": 3000, "fy": 3000, "cx": 1999.5, "cy": 1499.5,
            "k1": 0, "k2": 0, "k3": 0, "p1": 0, "p2": 0 } }
```

**RTK or EXIF positions** (`--reference`, `--photos`): the bench's reference file (JSON
`{positions: {stem: {lat, lon, alt}}, verticalDatum?, leverArm?}` or the `file lat lon h`
table), or the GPS tags of a photo folder. Heights are ellipsoidal unless the JSON says
otherwise, and are never converted. A run whose solve was held to positions, or that cannot
tell, is refused against them; `--allow-held` scores it, and the output says
`solveIndependent: false`. `absoluteIndependent` is false too when the georeference was
fitted to the camera positions: the error with no fit then leaves out what they share. A
reference position with a number missing is left out and listed (`incomplete`); a run with one
in a camera pose is refused.

**A run** (`--run`, `--a-run`, `--reference-run` …): the bench's cameras export
(`exportCameras`, [bench README](../README.md#exports-for-scoring)), given as
`<out>[.<tag>].cameras.json` or by the result `<out>.json` that records it. A result with the
cameras of several stages is refused: give the export of one (or `--stage recon:<tag>` to
`positions.mjs`).

- `georef` (null without one) is needed by `positions` with no fit, `leftout`, and `dense`
  from a `.dense.bin`. A run with `posePriors: false` gets it from a `georef` stage.
- `positionsInSolve` decides whether measured positions may check the run. It is null when
  the run cannot know, which is refused like a held solve.
- The lens is `K` with `dist` (null: none), needed by `depth`, and by `leftout` for the
  reference, with the solved rolling shutter (`rs`) of a camera that moved. A camera with
  `selfCal`, `fiducial`, `refraction` or any field not known here is refused there: it is not
  applied. `positions.mjs` takes the centre in the middle of the readout, as the solve does.
- `leftout` takes the cell of its grid from the reference run's `stages.ortho.gsd`, or
  `--cell`. Two runs are compared in one call only: a run scored alone has its own blocks.
  The output names the reference with its SHA-256.

**Rasters** (`exportDem`: `<out>.dem.tif`, `exportOrthoCog`: `<out>.ortho.tif`):
north-up GeoTIFF, one band of heights (nodata -9999 or NaN), or RGB with an alpha band. An internal mask (a JPEG COG) is refused: give it an alpha band first
(`gdal_translate -b 1 -b 2 -b 3 -b mask -colorinterp_4 alpha`). Two rasters must be in one
CRS.

**Meshes**: PLY (ASCII or binary little-endian) or OBJ. `--truth-offset` / `--test-offset`
add a shift to the vertices; `--truth-crs` / `--test-crs` with `--origin` bring a mesh from
its CRS into the ENU frame; without them both are taken to be in one frame. A reference
mesh with closing faces far from the surface needs them removed first. `dense.mjs` signs its
distances by the faces, so theirs must all face one side (either); others are refused.

**Clouds**: `<out>.dense.project.bin` (`exportCloudsProject`: little-endian Float64, E N
height, `--width` values a point) or `<out>.dense.bin` (`exportDense`: Float32, SfM frame),
with `--run`, whose result records the file's `points`, `totalPoints` and `stride`. Export
with `"all"`: the coverage of every n-th point, or of a cloud with no `--run` to tell, is
refused.

**Depth maps** (`exportDepthMaps`): the folder `<out>.depthmaps/` with `index.json`
`{maps: [{name, file, width, height, K: {fx, fy, cx, cy}}]}`; each file is little-endian Float32, the camera z in the run's units, 0 where
none. True depth: one file a photo (`<stem>.tif` or raw Float32) on the raw photo's pixels,
in metres.

**Keypoints**: a bench run of the warp folder with `dumpSfmInput: true` (`*.sfminput`), or
`{images: {name: {keypoints: [[x, y], …]}}}`.
