// The computers whose GPU no run may use: "noGpuRuns" of scripts/bench/paths.local.json,
// { "<host as ssh takes it>": "<why>" }.

import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { promisify } from 'node:util'
import { local } from '../lib/paths.mjs'

const call = promisify(execFile)

/**
 * Which computer `host` is, as ssh would reach it: the names it has here and its addresses.
 * `ssh -G` only prints what its configuration makes of a host. Nothing connects.
 */
async function whichComputer(host, ssh) {
  const [exe, ...options] = ssh
  const { stdout } = await call(exe, [...options, '-G', '--', host])
  const name = /^hostname (.+)$/m.exec(stdout)?.[1].toLowerCase()
  if (!name) throw new Error('ssh names no address')
  const addresses = await lookup(name, { all: true })
  return new Set([name, ...addresses.map((a) => a.address)])
}

/**
 * Throws when a run would go to a marked computer, by whatever alias, name or user, and also when
 * it cannot be told which computer one of them is: a browser uses the GPU even in a run whose app
 * does not. (A port forwarded to a marked computer is not seen.)
 * @param {string} host as ssh takes it
 */
export async function refuseGpuRun(host, { marked = local.noGpuRuns ?? {}, ssh = ['ssh'] } = {}) {
  const which = (of) =>
    whichComputer(of, ssh).catch((e) => {
      throw new Error(
        `cannot tell whether this computer is one without GPU runs: ${e.message.trim().split('\n').at(-1)}`,
        { cause: e },
      )
    })
  if (!Object.keys(marked).length) return
  const asked = await which(host)
  for (const [other, why] of Object.entries(marked))
    if ([...(await which(other))].some((one) => asked.has(one)))
      throw new Error(`no run may use the GPU of this computer: ${why}`)
}
