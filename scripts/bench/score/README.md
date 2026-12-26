# Quality scorers

The scorers of the table, but its last row, are run as `node
scripts/bench/score/<name>.mjs … --out x.json`: each prints its result and writes it to
`--out`. A missing input, no overlap or too few cameras is an error with a
reason and a non-zero exit, never a zero or a NaN; a figure that one input cannot give is
`{"available": false, "reason": …}`. Sampling is seeded (`--seed`), so the same input
gives the same output. Photos are matched by name without folder and extension, in lower
case. Rasters are read in blocks.

| Scorer | What it reports |
|---|---|
| `positions.mjs` | camera centres against truth or RTK: after a similarity fit (H and V, dome, rotation) and with no fit |
| `dem.mjs` | height differences on common cells (median, NMAD, RMSE), covered cells, sideways shift |
| `ortho-shift.mjs` | block shift of one or two orthophotos against a reference, with the app's sharpness and seam figures |
| `mesh-distance.mjs` | distance between two meshes, both ways, with the share within thresholds |
| `dense.mjs` | dense cloud against the true surface: NMAD, median, p95, coverage |
| `depth.mjs` | share of depth pixels within 1 % of the true or reference depth, coverage |
| `leftout.mjs` | photos left out: the seeded variants, and the shift and colour of their prediction |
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
`{positions: {stem: {lat, lon, alt}}}` or the `file lat lon h` table), or the GPS tags of a
photo folder. Heights are ellipsoidal and are never converted.

**A run** (`--run`): a bench result, `stages.recon.model` = `{name: {R, t, K}}` in the SfM
frame. Two optional fields, needed where noted:

```json
{ "stages": { "recon": {
  "model": { "a.jpg": { "R": [], "t": [], "K": {}, "lens": { "width": 0, "height": 0, "fx": 0, "fy": 0,
             "cx": 0, "cy": 0, "k1": 0, "k2": 0, "k3": 0, "p1": 0, "p2": 0 } } },
  "georef": { "crs": "EPSG:32632", "sim": { "scale": 1, "R": [], "t": [], "local": null } } } } }
```

- `georef` (`sim` as the app's georeference holds it, SfM to the CRS): `positions` with no
  fit, `leftout`, and `dense` from a `.dense.bin`.
- `lens`, the camera of the raw photo: `depth`, and `leftout` for the reference run.

**Rasters**: north-up GeoTIFF, one band of heights (nodata -9999 or NaN), or RGB with an
alpha band. An internal mask (a JPEG COG) is refused: give it an alpha band first
(`gdal_translate -b 1 -b 2 -b 3 -b mask -colorinterp_4 alpha`). Two rasters must be in one
CRS.

**Meshes**: PLY (ASCII or binary little-endian) or OBJ. `--truth-offset` / `--test-offset`
add a shift to the vertices; `--truth-crs` / `--test-crs` with `--origin` bring a mesh from
its CRS into the ENU frame; without them both are taken to be in one frame. A reference
mesh with closing faces far from the surface needs them removed first.

**Clouds**: `<out>.dense.project.bin` (little-endian Float64, E N height, `--stride` values a
point) or `<out>.dense.bin` (Float32, SfM frame, with `--run`). A cloud exported with a
point limit has a lower coverage: compare runs exported the same way.

**Depth maps**: a folder with `index.json` `{maps: [{name, file, width, height, K: {fx, fy,
cx, cy}}]}`; each file is little-endian Float32, the camera z in the run's units, 0 where
none. True depth: one file a photo (`<stem>.tif` or raw Float32) on the raw photo's pixels,
in metres.

**Keypoints**: a bench run of the warp folder with `dumpSfmInput: true` (`*.sfminput`), or
`{images: {name: {keypoints: [[x, y], …]}}}`.
