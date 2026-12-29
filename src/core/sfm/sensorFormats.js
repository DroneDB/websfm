// Sensor sizes by camera model, for the focal length a run holds when its photos do not
// fix it (focalHold.js). The 35 mm equivalent in EXIF is rounded (to whole millimetres)
// and says nothing of a crop, so where the sensor's size is known the focal in pixels
// follows from the focal in millimetres. Every entry names its source: a maker's data
// sheet or a measurement of our own. No list of another photogrammetry program is used,
// and no size is taken from the format name of a sensor alone. Pure.

export const SENSOR_FORMATS = [
  {
    model: 'fc300s',
    widthMm: 6.17,
    heightMm: 4.63,
    // DJI Phantom 3 Advanced. The maker states a 1/2.3-inch sensor and 4000 × 3000
    // photos; 6.17 mm is that format's usual width, measured here as 6.15 mm (3.61 mm
    // against the 2347 px that 172 photos with tilted views solve).
    source: 'maker’s data sheet (1/2.3-inch), width checked by our own survey',
  },
  {
    model: 'fc6310r',
    widthMm: 13.19,
    heightMm: 8.8,
    // DJI Phantom 4 RTK specifications: ground sample distance = height / 36.5 (cm per
    // pixel) on 5472 × 3648 photos at 8.8 mm, so the focal is 3650 px.
    source: 'maker’s data sheet (ground sample distance)',
  },
  {
    model: 'zenmusep1',
    widthMm: 36.04,
    heightMm: 24.02,
    // DJI Zenmuse P1 specifications: 4.4 µm pixels, 8192 × 5460 photos.
    source: 'maker’s data sheet (pixel size)',
  },
]

const formatOf = (model) => {
  const key = String(model ?? '')
    .replaceAll('\0', '')
    .trim()
    .toLowerCase()
  return SENSOR_FORMATS.find((f) => f.model === key) ?? null
}

/**
 * The focal length in pixels of a photo from `focalMm` and its camera model's sensor size;
 * null for a model the table does not have. A photo cropped to another shape (16:9 of a
 * 4:3 sensor) keeps one of the sensor's sides whole, the one that gives more pixels per
 * millimetre; a resized photo scales with it. A digital zoom (the EXIF ratio) enlarges the
 * middle of the frame, so it lengthens the focal in pixels as much.
 */
export function formatFocalPx(meta, focalMm) {
  const f = formatOf(meta?.model)
  if (!f || !(focalMm > 0) || !(meta.width > 0) || !(meta.height > 0)) return null
  const long = Math.max(meta.width, meta.height),
    short = Math.min(meta.width, meta.height)
  const zoom = meta.digitalZoomRatio > 1 ? meta.digitalZoomRatio : 1
  return { fx: zoom * focalMm * Math.max(long / f.widthMm, short / f.heightMm), focalMm, widthMm: f.widthMm }
}
