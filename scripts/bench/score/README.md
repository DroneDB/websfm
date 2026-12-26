# Quality scorers

The scorers of the table, but its last row, are run as `node
scripts/bench/score/<name>.mjs … --out x.json`: each prints its result and writes it to
`--out`. A missing input, no overlap or too few cameras is an error with a
reason and a non-zero exit, never a zero or a NaN; a figure that one input cannot give is
`{"available": false, "reason": …}`. Sampling is seeded (`--seed`), so the same input
gives the same output. Photos are matched by name without folder and extension, in lower
case. Rasters are read in blocks.

What a run has nothing for is left out of its error figures, so each result also says how
much that was: `coveragePct` (cells, surface, pixels), `matchedPct` (blocks), `missing` or
`dropped` (photos). Read an error together with its share. Where A and B are scored in one
call their errors are over what both have, and `comparable: false` with a `reason` marks two
shares more than 2 points apart. `against` is `truth` (exact, `--truth`) or `reference`
(another run or a survey, `--reference`); options called `--truth-…` go with either.
`heights` names the vertical datum of the two sides, null where it is not known (a DEM file
does not say: `dem.mjs --heights`), and whether they are the same.

| Scorer | What it reports |
|---|---|
| `positions.mjs` | camera centres against truth or RTK: after a similarity fit (H and V, dome, rotation) and with no fit; whether the run was held to positions |
| `dem.mjs` | height differences on common cells (median, NMAD, RMSE), covered cells, sideways shift |
| `ortho-shift.mjs` | block shift of one or two orthophotos against a reference, covered cells, matched blocks and those beyond the search, with the app's sharpness and seam figures |
| `mesh-distance.mjs` | distance between two meshes, both ways, with the share within thresholds, inside the outline of the truth |
| `dense.mjs` | dense cloud against the true surface: bias and NMAD of the signed distance, unsigned median and p95, coverage |
| `depth.mjs` | share of depth pixels within 1 % of the true or reference depth, coverage; a photo with no map has none of its pixels. `withinOfTruthPct` holds both |
| `leftout.mjs` | photos left out: the seeded variants, and the shift and colour of their prediction by one or two runs on one fixed grid |
| `warps.mjs`, `repeatability.mjs` | homography warps of photos, and keypoint repeatability on them (3 px) |
| `camera-check.mjs`, `lidar-score.mjs`, `eth3d*.{mjs,py}`, `classify-score.mjs` | ETH3D cameras, LiDAR, ETH3D clouds, classes |

Run with no arguments, each of them prints its options.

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
otherwise, and are never converted. A run whose solve was held to positions, or that does
not say, is refused against them; `--allow-held` scores it, and the output says
`solveIndependent: false`. `absoluteIndependent` is false too when the georeference was
fitted to the camera positions: the error with no fit then leaves out what they share.

**A run** (`--run`, `--a-run`, `--reference-run` …): the bench's cameras export
(`exportCameras: true`), given as `<out>.cameras.json` or by the result `<out>.json` that
names it. With several variants in one result, give the export of one (or `--stage
recon:<tag>` to `positions.mjs`).

```json
{ "georef": { "crs": "EPSG:32632", "method": "gcps", "verticalDatum": "ellipsoidal",
              "sim": { "scale": 1, "R": [], "t": [], "local": null } },
  "posePriors": { "on": false, "count": 0 }, "positionsInSolve": "none",
  "cameras": { "a.jpg": { "R": [], "t": [], "K": { "fx": 0, "fy": 0, "cx": 0, "cy": 0 }, "dist": { "k1": 0 },
               "selfCal": null, "fiducial": null, "refraction": null, "width": 0, "height": 0 } } }
```

- `georef` (null without one) is needed by `positions` with no fit, `leftout`, and `dense`
  from a `.dense.bin`.
- `posePriors` and `positionsInSolve` are read from the result's `recon` stage when the
  export has none; there `posePriors` is a count.
- The lens is `K` with `dist` (null: none), needed by `depth`, and by `leftout` for the
  reference. A camera with `selfCal`, `fiducial` or `refraction` is refused there: those
  corrections are not applied.
- `leftout` takes the cell of its grid from the reference run's `stages.ortho.gsd`, or
  `--cell`. Its output names the reference with its SHA-256; to score a run later against
  the same one, `--same-as <earlier output>` refuses any other reference, grid or photos.

**Rasters**: north-up GeoTIFF, one band of heights (nodata -9999 or NaN), or RGB with an
alpha band. An internal mask (a JPEG COG) is refused: give it an alpha band first
(`gdal_translate -b 1 -b 2 -b 3 -b mask -colorinterp_4 alpha`). Two rasters must be in one
CRS.

**Meshes**: PLY (ASCII or binary little-endian) or OBJ. `--truth-offset` / `--test-offset`
add a shift to the vertices; `--truth-crs` / `--test-crs` with `--origin` bring a mesh from
its CRS into the ENU frame; without them both are taken to be in one frame. A reference
mesh with closing faces far from the surface needs them removed first. `dense.mjs` signs its
distances by the faces, so theirs must all face one side (either); others are refused.

**Clouds**: `<out>.dense.project.bin` (little-endian Float64, E N height, `--width` values a
point) or `<out>.dense.bin` (Float32, SfM frame), with `--run`: the result's stage that names
the file has its `points` (or `totalPoints`) and `stride`. The coverage of a cloud exported
with a stride above 1, or of one with no `--run` to tell, is refused.

**Depth maps**: a folder with `index.json` `{maps: [{name, file, width, height, K: {fx, fy,
cx, cy}}]}`; each file is little-endian Float32, the camera z in the run's units, 0 where
none. True depth: one file a photo (`<stem>.tif` or raw Float32) on the raw photo's pixels,
in metres.

**Keypoints**: a bench run of the warp folder with `dumpSfmInput: true` (`*.sfminput`), or
`{images: {name: {keypoints: [[x, y], …]}}}`.
