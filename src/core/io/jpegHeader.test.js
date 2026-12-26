import { describe, expect, it } from 'vitest'
import { readJpegSize } from './jpegHeader.js'

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'number' ? [p] : [...p])))
const u16 = (v) => [v >> 8, v & 0xff]
const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0))
const segment = (marker, payload) => bytes(0xff, marker, u16(payload.length + 2), payload)

const SOI = [0xff, 0xd8]
const frame = (marker = 0xc0, { width = 80, height = 48, precision = 8, components = 3 } = {}) =>
  segment(marker, bytes(precision, u16(height), u16(width), components, new Uint8Array(3 * components)))
const scanStart = segment(0xda, bytes(1, 1, 0, 0, 63, 0))
const scan = bytes(scanStart, 1, 2, 0xff, 0xd0, 3, 0xff, 0xd1, 4, 0xff, 0xd9)
const jpeg = (...segments) => bytes(SOI, ...segments, scan)

// A TIFF block of IFD0 and, after it, an EXIF IFD. Entries are [tag, type, value];
// a RATIONAL's value is a whole number.
function exif(ifd0, { little = true, exifIfd = null } = {}) {
  const t = new Uint8Array(256)
  const view = new DataView(t.buffer)
  t.set(ascii(little ? 'II' : 'MM'))
  view.setUint16(2, 42, little)
  view.setUint32(4, 8, little)
  let data = 160
  const write = (at, entries) => {
    view.setUint16(at, entries.length, little)
    entries.forEach(([tag, type, value], i) => {
      const e = at + 2 + 12 * i
      view.setUint16(e, tag, little)
      view.setUint16(e + 2, type, little)
      view.setUint32(e + 4, 1, little)
      if (type === 3) view.setUint16(e + 8, value, little)
      else if (type === 4) view.setUint32(e + 8, value, little)
      else {
        view.setUint32(e + 8, data, little)
        view.setUint32(data, value, little)
        view.setUint32(data + 4, 1, little)
        data += 8
      }
    })
  }
  write(8, exifIfd ? [...ifd0, [0x8769, 4, 100]] : ifd0)
  if (exifIfd) write(100, exifIfd)
  return segment(0xe1, bytes(ascii('Exif'), 0, 0, t))
}
const oriented = (o, options) => exif([[0x112, 3, o]], options)
const density = (dpi, pixelX, pixelY, extra = []) =>
  exif([[0x11a, 5, dpi], [0x11b, 5, dpi], [0x128, 3, 2], ...extra], {
    exifIfd: [
      [0xa002, 4, pixelX],
      [0xa003, 3, pixelY],
    ],
  })
// Three full APP2 segments (an ICC profile, say) push what follows past the first read.
const large = Array.from({ length: 3 }, () => segment(0xe2, new Uint8Array(65533)))

const AS_STORED = { width: 80, height: 48 }
const TURNED = { width: 48, height: 80 }

// What an <img> in Chrome reports for each of these, except the rows marked null where
// the reader leaves the answer to the decoder.
const CASES = [
  ['a frame with no EXIF', jpeg(frame()), AS_STORED],
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((o) => [`orientation ${o}`, jpeg(oriented(o), frame()), o < 5 ? AS_STORED : TURNED]),
  ['a big-endian EXIF block', jpeg(oriented(6, { little: false }), frame()), TURNED],
  ['orientation 9', jpeg(oriented(9), frame()), AS_STORED],
  ['an orientation written as LONG', jpeg(exif([[0x112, 4, 6]]), frame()), AS_STORED],
  ['EXIF after the frame header', jpeg(frame(), oriented(6)), TURNED],
  ['only the first EXIF block counts', jpeg(exif([]), oriented(6), frame()), AS_STORED],
  ['another APP1 before EXIF', jpeg(segment(0xe1, ascii('http://ns.adobe.com/xap')), oriented(6), frame()), TURNED],
  ['a progressive frame', jpeg(frame(0xc2)), AS_STORED],
  ['a greyscale frame', jpeg(frame(0xc0, { components: 1 })), AS_STORED],
  ['restart interval, tables and restart markers', jpeg(segment(0xdd, u16(4)), segment(0xc4, [0]), frame()), AS_STORED],
  ['fill bytes before a marker', jpeg([0xff, 0xff, 0xff], frame()), AS_STORED],
  ['a frame header after 64 KB', jpeg(oriented(6), ...large, frame()), TURNED],
  ['EXIF and frame header after 64 KB', jpeg(...large, oriented(8), frame()), TURNED],
  ['a density-corrected size', jpeg(density(144, 40, 24), frame()), null],
  ['stale EXIF pixel dimensions at 72 dpi', jpeg(density(72, 40, 24), frame()), AS_STORED],
  ['EXIF pixel dimensions that match the frame', jpeg(density(300, 80, 48), frame()), AS_STORED],
  ['a file cut in its scan', jpeg(frame()).slice(0, -8), AS_STORED],
  ['a file cut before its scan', bytes(SOI, frame()), null],
  ['a file cut in its frame header', jpeg(frame()).slice(0, 10), null],
  ['a long segment that the file does not hold', bytes(SOI, 0xff, 0xe2, 0xff, 0xff, 1, 2, 3), null],
  ['no frame header', jpeg(), null],
  ['two frame headers', jpeg(frame(), frame()), null],
  ['a height given after the scan (DNL)', jpeg(frame(0xc0, { height: 0 })), null],
  ['a lossless frame', jpeg(frame(0xc3)), null],
  ['a 12-bit frame', jpeg(frame(0xc1, { precision: 12 })), null],
  ['bytes that are no marker', jpeg([0, 17], frame()), null],
  ['a PNG', bytes(0x89, ascii('PNG\r\n'), 0x1a, 0x0a), null],
  ['an empty file', new Uint8Array(0), null],
]

describe('readJpegSize', () => {
  it.each(CASES)('%s', async (_name, content, expected) => {
    expect(await readJpegSize(new Blob([content]))).toEqual(expected)
  })

  it('reads only the start of the file', async () => {
    const blob = new Blob([jpeg(frame()), new Uint8Array(1_000_000)])
    const slices = []
    const file = {
      size: blob.size,
      slice: (from, to) => (slices.push(to - from), blob.slice(from, to)),
    }
    expect(await readJpegSize(file)).toEqual(AS_STORED)
    expect(slices).toEqual([64 * 1024])
  })
})
