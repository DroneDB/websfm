// A variant of a photo set, as a campaign gives it to a run: the photos it takes
// (`include`) or leaves out (`exclude`), by file name. Plain Node.

/**
 * The files of a variant. A name that is not among the files is an error: a variant that
 * leaves out nothing by a slip would pass as one that does.
 * @param {string[]} files
 * @param {{ name?: string, include?: string[], exclude?: string[] }} variant
 * @param {(file: string) => string} [nameOf]
 */
export function applyPhotoVariant(files, { name, include, exclude }, nameOf = (f) => f) {
  const names = new Set(files.map(nameOf))
  const unknown = [...(include ?? []), ...(exclude ?? [])].filter((n) => !names.has(n))
  if (unknown.length) throw new Error(`variant ${name}: no photo ${unknown.slice(0, 5).join(', ')}`)
  const taken = include && new Set(include)
  const left = new Set(exclude ?? [])
  return files.filter((f) => (!taken || taken.has(nameOf(f))) && !left.has(nameOf(f)))
}
