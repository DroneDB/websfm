// What the reference runners read from the output files of an ODM or ODX project.

import { open } from 'node:fs/promises'

/** benchmark.txt has a line `<stage> runtime: <s> seconds` for each stage → { stage: seconds }. */
export const benchmarkSeconds = (text) =>
  Object.fromEntries(
    [...text.matchAll(/^(\w+) runtime: ([\d.e+-]+) seconds$/gm)].map((m) => [m[1], Math.round(Number(m[2]))]),
  )

/** The point count of a LAS or LAZ file, from its header (no unpacking); null when unreadable. */
export async function lasPointCount(path) {
  try {
    const fh = await open(path, 'r')
    const buf = Buffer.alloc(375)
    await fh.read(buf, 0, 375, 0)
    await fh.close()
    // LAS: the u32 count at 107; LAS 1.4 may leave it 0 with the u64 count at 247.
    const n32 = buf.readUInt32LE(107)
    return n32 || (buf[25] >= 4 ? Number(buf.readBigUInt64LE(247)) : null)
  } catch {
    return null
  }
}
