// Which other computers no run may use the GPU of (paths.local.json, `noGpuRuns`).

import { local } from './paths.mjs'

const address = (host) => host.split('@').at(-1).toLowerCase()

/**
 * Throws when a run would go to a computer that is marked `"noGpuRuns": "<why>"`, under whatever
 * name or user: a browser uses the GPU even in a run whose app does not.
 * @param {string} host [user@]address, as ssh takes it
 */
export function refuseGpuRun(host, { hosts = {}, windows = {}, laptop = {} } = local) {
  const marked = [...Object.values(hosts), ...Object.values(windows), laptop].find(
    (c) => (c.noGpuRuns ?? false) !== false && c.host && address(c.host) === address(host),
  )
  if (marked) throw new Error(`no run may use the GPU of this computer: ${marked.noGpuRuns}`)
}
