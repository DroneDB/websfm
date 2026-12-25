// What WebSfM asks a dataset and its organization about.

import { baseName, parentFolder } from '../../core/dronedb/paths.js'
import { organizationUrl, searchUrl, userStorageUrl } from '../../core/dronedb/urls.js'
import { jsonOf } from './http.js'

/**
 * @param {object} options
 * @param {Function} options.api from createApi()
 * @param {string} options.org
 * @param {string} options.ds
 */
export function createDatasetClient({ api, org, ds }) {
  const get = async (url, init) => jsonOf(await api(url, init))

  /** The entries whose name matches `query` (`*` is any) in a folder ('' for the root). */
  async function search({ query = '*', folder = '', recursive = true, type, signal } = {}) {
    const form = new FormData()
    form.append('query', query)
    form.append('path', folder)
    form.append('recursive', String(recursive))
    if (type !== undefined) form.append('type', String(type))
    return get(searchUrl(org, ds), { method: 'POST', body: form, signal })
  }

  /** The entry at a path (`{ path, hash, size, type }`), or null when there is none. */
  async function entry(path, { signal } = {}) {
    // The name is a pattern to the server, which can match other names too.
    const found = await search({ query: baseName(path), folder: parentFolder(path), recursive: false, signal })
    return found.find((e) => e.path === path) ?? null
  }

  /** What is directly in a folder; nothing for a folder that is not there. */
  async function list(folder, { signal } = {}) {
    try {
      return await search({ folder, recursive: false, signal })
    } catch (error) {
      if (error.kind !== 'notFound') throw error
      return []
    }
  }

  /** The entries at `paths` → Map path → entry; a path with no entry is not in it. */
  async function entries(paths, { signal } = {}) {
    const wanted = new Set(paths)
    const found = new Map()
    for (const folder of new Set(paths.map(parentFolder))) {
      for (const e of await list(folder, { signal })) if (wanted.has(e.path)) found.set(e.path, e)
    }
    return found
  }

  /**
   * The free storage that counts for an upload is that of the organization's owner, and the
   * server only tells a user their own. → `{ known: false }` for another owner, else
   * `{ known: true, free }` with `free` null when there is no limit.
   */
  async function freeQuota(userId, { signal } = {}) {
    const answer = await get(organizationUrl(org), { signal })
    // The address of an organization named "public" answers the public list.
    const organization = Array.isArray(answer) ? answer.find((o) => o.slug === org) : answer
    if (!userId || organization?.owner !== userId) return { known: false }
    const { total, used } = await get(userStorageUrl(), { signal })
    return { known: true, free: total === null || total === undefined ? null : Math.max(0, total - used) }
  }

  return { search, list, entry, entries, freeQuota }
}
