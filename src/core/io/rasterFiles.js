// The files of a reference raster in external/ (utils/opfs/external.js), by their names:
// its original (`<id>.src`), its tiled display (`<id>.cog`) and its pixels (`<id>.bin`, or
// `<id>-<uuid>.bin` once they were written again). Pure.

const REWRITTEN = /^-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.bin$/

/** Whether the file `name` is one of the raster `id`. */
export const isFileOfRaster = (name, id) =>
  name.startsWith(id) && (/^\.(src|cog|bin)$/.test(name.slice(id.length)) || REWRITTEN.test(name.slice(id.length)))

/** The file of a raster's pixels. */
export const planeFileOf = (raster) => raster.planeFile ?? `${raster.id}.bin`

/**
 * Whether the file `name` may go without asking: pixels that a raster of the list wrote again,
 * or any file of one that was removed (`gone`: the ids). The original is the user's data, and
 * without it the pixels are the only copy: a file of a raster that nobody knows stays, whatever
 * the list says, as the list can be the thing that was lost.
 * @param {{ id: string, planeFile?: string }[]} rasters
 */
export function isSpentRasterFile(name, rasters, gone) {
  const own = rasters.filter((r) => isFileOfRaster(name, r.id))
  if (own.length) return name.endsWith('.bin') && !own.some((r) => planeFileOf(r) === name)
  return [...gone].some((id) => isFileOfRaster(name, id))
}
