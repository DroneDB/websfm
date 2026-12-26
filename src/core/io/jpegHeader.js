// The size of a JPEG from its header, as an <img> reports it (naturalWidth/Height):
// the frame header's size, turned by the EXIF orientation. Only the start of the file is
// read, so a photo is sized without loading its pixels. null when the header cannot say
// what an <img> would, and the caller decodes the photo instead.

const FIRST_READ_BYTES = 64 * 1024
// The header is longer than what was read.
const MORE = Symbol('more')

/**
 * @param {Blob} file
 * @returns {Promise<{ width: number, height: number } | null>}
 */
export async function readJpegSize(file) {
  // Large APP segments (an EXIF thumbnail, XMP, an ICC profile, MPF) come before the
  // frame header: the slice grows until the header is in it.
  for (let length = FIRST_READ_BYTES; ; length *= 4) {
    const size = parseHeader(new Uint8Array(await file.slice(0, length).arrayBuffer()))
    if (size !== MORE) return size
    if (length >= file.size) return null
  }
}

const u16 = (b, at) => (b[at] << 8) | b[at + 1]
// SOF0…SOF15; DHT, JPG and DAC share the range and are no frame headers.
const isFrame = (marker) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc

// Walk the marker segments up to the first scan, as a decoder reads a header. MORE when
// `b` ends first.
function parseHeader(b) {
  if (b.length < 2) return MORE
  if (b[0] !== 0xff || b[1] !== 0xd8) return null
  let frame = null
  let exif = null
  let at = 2
  for (;;) {
    if (at + 2 > b.length) return MORE
    if (b[at] !== 0xff) return null
    const marker = b[at + 1]
    if (marker === 0xff) {
      at++ // a fill byte
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2 // a marker with no segment
      continue
    }
    if (marker === 0x00 || marker === 0xd8 || marker === 0xd9) return null
    if (at + 4 > b.length) return MORE
    const length = u16(b, at + 2)
    const end = at + 2 + length
    if (length < 2) return null
    if (end > b.length) return MORE
    if (marker === 0xda) return frame && shownSize(frame, exif ?? {})
    if (isFrame(marker)) {
      // Baseline, extended and progressive 8-bit frames; anything else is the decoder's.
      if (frame || marker > 0xc2 || length < 8 || b[at + 4] !== 8) return null
      const components = b[at + 9]
      frame = { height: u16(b, at + 5), width: u16(b, at + 7) }
      // A height of 0 is given after the first scan (DNL).
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components || !frame.width || !frame.height) return null
    } else if (marker === 0xe1 && !exif && String.fromCharCode(...b.subarray(at + 4, at + 9)) === 'Exif\0') {
      // Browsers take the first EXIF block, whatever it holds.
      exif = readExif(b.subarray(at + 10, end))
    }
    at = end
  }
}

function shownSize({ width, height }, { orientation = 1, unit, xRes, yRes, pixelX, pixelY }) {
  // A browser may report EXIF's pixel dimensions instead of the frame's, when they agree
  // with a resolution other than 72 dpi (the "density-corrected" size). Left to the decoder.
  const agrees = (pixels, stored, res) => res > 0 && Math.abs((stored * 72) / res - pixels) < 0.51
  if (
    unit !== 3 &&
    (pixelX !== width || pixelY !== height) &&
    agrees(pixelX, width, xRes) &&
    agrees(pixelY, height, yRes)
  )
    return null
  return orientation >= 5 ? { width: height, height: width } : { width, height }
}

// The few tags of an EXIF (TIFF) block that decide the shown size. An entry that does not
// fit in the block is left out, as browsers leave it.
function readExif(t) {
  const out = {}
  const little = t[0] === 0x49 && t[1] === 0x49
  if (t.length < 8 || (!little && !(t[0] === 0x4d && t[1] === 0x4d))) return out
  const view = new DataView(t.buffer, t.byteOffset, t.byteLength)
  const short = (at) => view.getUint16(at, little)
  const long = (at) => view.getUint32(at, little)
  if (short(2) !== 42) return out

  function eachEntry(ifd, visit) {
    if (ifd + 2 > t.length) return
    for (let i = 0, at = ifd + 2; i < short(ifd) && at + 12 <= t.length; i++, at += 12)
      visit({ tag: short(at), type: short(at + 2), count: long(at + 4), value: at + 8 })
  }
  // A SHORT (3) or LONG (4) value, and a RATIONAL (5), of one item.
  const integer = ({ type, count, value }) =>
    count !== 1 ? undefined : type === 3 ? short(value) : type === 4 ? long(value) : undefined
  const rational = ({ type, count, value }) => {
    if (type !== 5 || count !== 1) return undefined
    const at = long(value)
    return at + 8 <= t.length ? long(at) / long(at + 4) : undefined
  }

  let exifIfd
  eachEntry(long(4), (e) => {
    // Browsers honour the orientation only as one SHORT from 1 to 8.
    if (e.tag === 0x112 && e.type === 3 && e.count === 1) {
      const v = short(e.value)
      if (v >= 1 && v <= 8) out.orientation ??= v
    } else if (e.tag === 0x11a) out.xRes = rational(e)
    else if (e.tag === 0x11b) out.yRes = rational(e)
    else if (e.tag === 0x128) out.unit = integer(e)
    else if (e.tag === 0x8769) exifIfd = integer(e)
  })
  if (exifIfd !== undefined)
    eachEntry(exifIfd, (e) => {
      if (e.tag === 0xa002) out.pixelX = integer(e)
      else if (e.tag === 0xa003) out.pixelY = integer(e)
    })
  return out
}
