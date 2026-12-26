// The two surveys. Both are flown over a textured model published as the output of a real
// survey: `model` under the data root, its x and y offset by `offset` in the UTM zone `crs`,
// its z a height. The lenses are near those of the original cameras, the ground sampling
// distance (height above ground / focal length, also the raster cell) near the texel size
// of the textures, so that no detail is invented.

const FLIGHT = {
  lines: 6,
  perLine: 10,
  // 70 % side and 75 % forward overlap of a 140 m × 105 m footprint.
  lineSpacing: 42,
  photoSpacing: 26.25,
  obliquesPerSide: 4,
  obliqueTilt: 35,
  jitter: { horizontal: 1, vertical: 0.5, tilt: 1.5, yaw: 2 },
}

const COMMON = {
  supersample: 3,
  sky: [150, 180, 215],
  blurSigma: 0.6,
  // Variance of the linear signal: shot · signal + read².
  noise: { shot: 1e-4, read: 0.002 },
  jpegQuality: 95,
  // The errors of the EXIF positions (metres), and what the RTK tags declare.
  gpsSigma: 1.5,
  rtkSigma: { h: 0.01, v: 0.02 },
  cell: 0.035,
  rasterMargin: 10,
}

const lens = (fx, cx, cy, k1, k2, k3, p1, p2) => ({ width: 4000, height: 3000, fx, fy: fx, cx, cy, k1, k2, k3, p1, p2 })

export const SURVEYS = {
  wietrznia: {
    ...COMMON,
    name: 'wietrznia',
    model: 'wietrznia/odm_texturing/odm_textured_model_geo.obj',
    crs: 'EPSG:32634',
    offset: { e: 475246, n: 5633610 },
    floorZ: 100,
    lens: lens(2800, 1990, 1505.75, -0.12, 0.1, -0.02, 0.0004, -0.0007),
    focalMm: 4,
    // Lines turned to the long sides of the model.
    flight: { ...FLIGHT, centre: { e: 475245, n: 5633605 }, heading: 31, agl: 98 },
  },
  zoo: {
    ...COMMON,
    name: 'zoo',
    model: 'odm_data_zoo-master/odm_texturing/odm_textured_model_geo.obj',
    crs: 'EPSG:32617',
    offset: { e: 440224, n: 4588638 },
    // The file carries helper vertices about 350 m under the ground.
    floorZ: 50,
    lens: lens(3000, 2010.5, 1492.25, 0.006, -0.026, 0.019, -0.0008, 0.0012),
    focalMm: 5,
    flight: { ...FLIGHT, centre: { e: 440415, n: 4588540 }, heading: 0, agl: 105 },
  },
}
