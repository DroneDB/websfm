# Synthetic surveys with exact truth

Drone photos rendered from the textured models that two real surveys published, so that the
cameras, the lens, the depth, the surface and the orthophoto of a run have a true value to
be compared with. A ray caster on the CPU (Node worker threads), no GPU.

```sh
node scripts/bench/synth/survey/render-survey.mjs wietrznia --out <folder>
node scripts/bench/synth/survey/render-survey.mjs zoo --out <folder>
# a quick proof: photos 25 and 61 of the flight at a quarter of the size
node scripts/bench/synth/survey/render-survey.mjs zoo --out <folder> --photos 25,61 --scale 0.25
```

`--data <root>` gives the folder that holds `wietrznia/` and `odm_data_zoo-master/` (default:
the bench's data root), `--workers` the threads (8), `--no-rasters` leaves out the surface
and orthophoto. A full survey is 76 photos of 4000 × 3000 (60 nadir, 16 oblique at 35°); on 8
threads it takes about 10 minutes, 6 GB of RAM and 4.5 GB of disk. It needs Python with PIL and GDAL, and exiftool.
The survey goes to `<folder>/<name>/`; keep it out of Git. The same inputs give the same
bytes whatever the number of workers. What is flown, with which lens and noise, is in
`surveys.mjs`.

## What a survey holds

| path | content |
|---|---|
| `photos/gps/syn_NNNN.jpg` | blurred and noisy, EXIF positions with a seeded error of 1.5 m per axis, no accuracy tags |
| `photos/rtk/syn_NNNN.jpg` | the same pixels, positions with a seeded error of 1 cm per axis across and 2 cm up, tagged as a fixed RTK solution of that accuracy |
| `photos/clean/syn_NNNN.jpg` | no blur and no noise, 4:4:4, exact positions with the same RTK tags |
| `<set>/truth/cameras.json` | `{origin, crs, cameras: {<file name>: {R, C}}, lens}` |
| `truth/depth/syn_NNNN.f32` | Float32, little-endian, width × height, row by row; −9999 = sky |
| `truth/dsm.tif` | height of the first surface under each cell centre; Float32, −9999 = none |
| `truth/ortho.tif` | its colour, 3 Float32 bands of whole numbers 0..255 (sRGB), −9999 = none |
| `truth/mesh.ply` | the whole model in ENU, binary, no colours |
| `manifest.json` | settings, grid, share of sky per photo, the `gps` and `rtk` positions, SHA-256 of every file and of the texture pages read |
| `render-log.json` | times and the share of back faces (not part of the manifest) |

## Conventions

- **ENU** metres about `origin` (latitude, longitude, ellipsoidal height 0: the model's
  offset point). `R` is 3 rows, world ENU to camera (x right, y down, z forward), `C` the
  centre in ENU.
- **Lens**: the app's Brown model (`src/core/sfm/distortion.js`), pixel centres at whole
  numbers.
- **Heights**: the model's z is taken as the ellipsoidal height. The EXIF altitude is that
  number (`GPSAltitudeRef` 0); there is no geoid anywhere.
- **Rasters**: cell-registered, in the UTM zone `crs`. A cell's value is that of the vertical
  through its centre (first surface from above, one ray, texture read bilinearly).
- **Depth**: metres along the optical axis (not along the ray) through each pixel centre of
  the photo **as recorded, with its distortion**. For a pinhole (undistorted) depth map, take
  each of its rays through the lens (`distortNormalized`) to find the truth's pixel.
- **EXIF**: `FocalLength` and `FocalPlaneXResolution` per inch give the focal length in
  pixels exactly; there is no 35 mm equivalent. The principal point is not told.

## The frames

The models are in UTM minus an offset, with absolute heights. Each vertex goes UTM →
geodetic → ENU in double precision, and each raster cell centre the same way, so the two
agree to well under 1 mm; a UTM grid and ENU themselves differ by millimetres to
centimetres a few hundred metres from the origin (scale, convergence and the curve of the
earth). Compare positions in ENU, rasters on their UTM grid.

Checked on the real models: the rendered orthophoto and the published one of the same survey
have a median offset of under 4 cm (less than one of its 5 cm cells), and the surface lies
1 to 2 cm (median) from the published point cloud.

## Limits

- The texture is an orthorectified mosaic of real photos: shadows and colours do not change
  with the view, there are no reflections, and detail under 2–5 cm does not exist.
- The model has holes (mostly between tree crowns): they show the flat sky colour in the
  photos and are −9999 in depth and rasters.
- The ray caster is two-sided: a ray that goes through a hole can meet the underside of
  another surface, which then shows its texture in the photo and has a depth or height like
  any other. `backFaces` in `render-log.json` gives the share of the samples of each photo
  (9 a pixel) and of the raster cells that hold such a back (corners clockwise from where
  the ray comes). It is small: 0.002 % of the samples for `wietrznia` and 0.016 % for `zoo`
  (0.19 % in the worst photo, an oblique), and under 0.001 % of the cells of both.
- No vignetting, exposure changes, rolling shutter or motion blur.

## A run of the app on it

```sh
node scripts/bench/websfm/run-bench.mjs --images <folder>/wietrznia/photos/rtk \
  --sceneType aerial --crs EPSG:32634 --stages detect,match,recon,depth,dense,dem,ortho
```

`zoo` is `EPSG:32617`. Through `npm run bench -- run websfm <config>.json --exp <topic>` the
same keys go in the config ([bench README](../../README.md)).
