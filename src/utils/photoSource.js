// A photo from the page to its decoder: the stored file itself. A blob: URL alone would do,
// but reading one (`fetch(url)`, then `blob()`) makes a new Blob of all the bytes for each
// decode, and Chrome writes those to the disk of the browser profile until a collection comes:
// a run over a few hundred photos left more than half a gigabyte there. So the page remembers
// which file each photo URL stands for and gives a worker the File: a handle, not the bytes.

const files = new Map() // blob: URL → its Blob or File

/** A blob: URL of a photo, for the viewers; photoAt finds the file behind it. */
export function photoUrl(blob) {
  const url = URL.createObjectURL(blob)
  files.set(url, blob)
  return url
}

export function releasePhotoUrl(url) {
  files.delete(url)
  URL.revokeObjectURL(url)
}

/** What a worker decodes for a photo's URL: the file behind it, else the URL (not one of photoUrl's). */
export const photoAt = (url) => files.get(url) ?? url

/**
 * Whether the file behind a blob can still be read. Reading one byte forces the browser to
 * validate it (a File handle is re-checked on every read), so a moved or deleted file shows up
 * here. Chromium does not throw for a deleted file's slice: the read comes back empty, so the
 * byte has to actually arrive.
 */
export async function blobReadable(blob) {
  if (!blob?.size) return false
  try {
    return (await blob.slice(0, 1).arrayBuffer()).byteLength === 1
  } catch {
    return false
  }
}

/**
 * The bytes of a photo for `createImageBitmap`, from what the page gave: a Blob as it is, a URL
 * read. Throws when it cannot be read any more, which a failed decode would not tell.
 */
export async function photoBlob(source) {
  if (source instanceof Blob) {
    if (!(await blobReadable(source))) throw new Error('the file can no longer be read')
    return source
  }
  const resp = await fetch(source)
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  return resp.blob()
}
