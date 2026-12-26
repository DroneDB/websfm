// Decodes the 8-bit, non-interlaced RGB or RGBA PNG of a texture page to packed RGB.

import { inflateSync } from 'node:zlib'

const SIGNATURE = '89504e470d0a1a0a'

/** Width, height and channels from the first bytes of the file. */
export function pngHeader(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== SIGNATURE) throw new Error('not a PNG')
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20)
  const [depth, colour, , , interlace] = bytes.subarray(24, 29)
  if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace)
    throw new Error(`PNG of depth ${depth}, colour type ${colour}, interlace ${interlace} is not read here`)
  return { width, height, channels: colour === 2 ? 3 : 4 }
}

/** Decodes into `out` (width × height × 3 bytes). */
export function decodePng(bytes, out) {
  const { width, height, channels } = pngHeader(bytes)
  const data = []
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString('latin1', at + 4, at + 8)
    if (type === 'IDAT') data.push(bytes.subarray(at + 8, at + 8 + length))
    if (type === 'IEND') break
    at += 12 + length
  }
  const row = width * channels
  const raw = inflateSync(Buffer.concat(data), { maxOutputLength: (row + 1) * height })
  let prior = new Uint8Array(row),
    line = new Uint8Array(row)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)]
    const src = raw.subarray(y * (row + 1) + 1, (y + 1) * (row + 1))
    for (let i = 0; i < row; i++) {
      const a = i >= channels ? line[i - channels] : 0,
        b = prior[i],
        c = i >= channels ? prior[i - channels] : 0
      let p = 0
      if (filter === 1) p = a
      else if (filter === 2) p = b
      else if (filter === 3) p = (a + b) >> 1
      else if (filter === 4) {
        const pa = Math.abs(b - c),
          pb = Math.abs(a - c),
          pc = Math.abs(a + b - 2 * c)
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      line[i] = src[i] + p
    }
    if (channels === 3) out.set(line, y * row)
    else
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 3
        out[o] = line[x * 4]
        out[o + 1] = line[x * 4 + 1]
        out[o + 2] = line[x * 4 + 2]
      }
    ;[prior, line] = [line, prior]
  }
  return out
}
