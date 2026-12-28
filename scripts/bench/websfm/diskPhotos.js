// Gives the page a run's photos (and masks) as Files on disk, as a user's picked photos are.
// The page asks for them by URL (tests/bench/bench.js); a downloaded file is a Blob that the
// browser process holds in memory for as long as the app holds the photo, up to 2 GiB, which a
// memory figure of a run must not contain. Works with every frozen build: the page is not changed.

/**
 * In the page: the fetch of each of `list`'s URLs answers with the file at the same place in the
 * file input `id`, under `type`; a slice of a file on disk stays on disk. Self-contained, as
 * page.evaluate sends its source.
 * @param {{ id: string, list: { url: string, type: string }[] }} o
 */
export function answerFromInput({ id, list }, win = window) {
  const { files } = win.document.getElementById(id)
  if (files.length !== list.length) throw new Error(`the page has ${files.length} of ${list.length} files`)
  const byUrl = new Map(list.map(({ url, type }, i) => [url, files[i].slice(0, files[i].size, type)]))
  const download = win.fetch.bind(win)
  win.fetch = async (url, options) => {
    const blob = byUrl.get(String(url))
    return blob ? { ok: true, status: 200, blob: async () => blob } : download(url, options)
  }
}

/**
 * @param {import('playwright').Page} page
 * @param {string} id of the file input that is made for these files
 * @param {{ url: string, path: string, type: string }[]} list
 * @returns {Promise<{ source: 'disk' } | { source: 'download', reason: string }>} `download`:
 * the browser did not take the files, and the page downloads them
 */
export async function filesFromDisk(page, id, list) {
  try {
    await page.evaluate(
      (inputId) =>
        document.body.append(
          Object.assign(document.createElement('input'), { type: 'file', multiple: true, id: inputId }),
        ),
      id,
    )
    await page.setInputFiles(
      `#${id}`,
      list.map((f) => f.path),
    )
    await page.evaluate(answerFromInput, { id, list: list.map(({ url, type }) => ({ url, type })) })
    return { source: 'disk' }
  } catch (err) {
    return { source: 'download', reason: String(err?.message ?? err).split('\n')[0] }
  }
}
