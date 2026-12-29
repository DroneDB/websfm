// What a run on the laptop is made of, without effects: what to copy, the bench config the
// laptop gets, and the words that go into a command line there.

import { basename, dirname } from 'node:path'

/** The only folder on the laptop that anything is written to. */
export const ROOT = 'C:\\websfm-bench'
export const GPUS = ['nvidia', 'amd', 'intel']

// Keys that name a file or folder on this computer, which the laptop would not have.
const LOCAL_PATH_KEYS = ['video', 'dev', 'hist', 'reference', 'openProject', 'colmap']
// Which GPU of a two-GPU Windows laptop Chrome's GPU process runs on, for this process only:
// no setting of Windows changes. WebGPU's own power preference does not do it there: it can
// only give the adapter the process is on, or none.
// An Intel GPU is the only one of its computer.
const GPU_SWITCH = { nvidia: '--force_high_performance_gpu', amd: '--force_low_power_gpu', intel: null }

/** Below `ROOT`, with backslashes. */
export const onLaptop = (...parts) => [ROOT, ...parts.flatMap((p) => p.split('/'))].join('\\')

/** The same place as SFTP names it. */
export const sftpPath = (windowsPath) => `/${windowsPath.replaceAll('\\', '/')}`

/**
 * A command line for the laptop's shell (cmd.exe): only words that need no quoting are
 * let through, so nothing there can read a part of one as its own syntax.
 */
export function remoteCommand(words) {
  for (const w of words) if (!/^[\w.:\\=-]+$/.test(w)) throw new Error(`"${w}" cannot go into a command for the laptop`)
  return words.join(' ')
}

/** A path as a word of an sftp batch line. */
export function sftpQuote(path) {
  if (/[\r\n]/.test(path)) throw new Error(`a file name with a line break: ${JSON.stringify(path)}`)
  return `"${path.replace(/["\\]/g, '\\$&')}"`
}

/**
 * What makes the laptop's folder equal to this one, from the manifests of both: the files
 * to send (not there, or another size or hash) and those to delete (not here any more).
 */
export function copyPlan(local, remote) {
  const same = (a, b) => a && b && a.size === b.size && a.sha256 === b.sha256
  return {
    put: Object.keys(local).filter((name) => !same(local[name], remote[name])),
    remove: Object.keys(remote).filter((name) => !local[name]),
  }
}

/** The sftp lines that send `names` from `from` to `to`, the folders made first. */
export function putBatch(from, to, names) {
  const folders = new Set()
  const parts = to.split('\\')
  for (let i = 2; i <= parts.length; i++) folders.add(parts.slice(0, i).join('\\'))
  for (const name of names) {
    const steps = name.split('/')
    for (let i = 1; i < steps.length; i++) folders.add([to, ...steps.slice(0, i)].join('\\'))
  }
  const remote = (path) => sftpQuote(sftpPath(path))
  return [
    // `-`: a folder that is there already is no failure.
    ...[...folders].sort().map((f) => `-mkdir ${remote(f)}`),
    ...names.map((n) => `put ${sftpQuote(`${from}/${n}`)} ${remote(`${to}\\${n.replaceAll('/', '\\')}`)}`),
  ]
}

/** A photo folder's name on the laptop: the set's, where the folder is just "images". */
export function datasetName(images) {
  const name = basename(images).toLowerCase() === 'images' ? basename(dirname(images)) : basename(images)
  return name.replace(/[^\w.-]+/g, '-')
}

/**
 * The bench config of the laptop's run, from one of this computer: its paths are the
 * laptop's, and Chrome's flags are those of Windows with the one that picks the GPU. The
 * switches of the Linux driver stack go.
 */
export function laptopConfig(cfg, { gpu, images, build, out, profile, headed = false, set = {} }) {
  if (!GPUS.includes(gpu)) throw new Error(`--gpu is one of ${GPUS.join(', ')}`)
  const local = LOCAL_PATH_KEYS.filter((k) => cfg[k] !== undefined)
  if (local.length) throw new Error(`a run on the laptop cannot take ${local.join(', ')} from the config`)
  const kept = (cfg.chromeArgs ?? [])
    .filter((a) => !/^--(use-angle|use-webgpu-power-preference|force[-_]\w+[-_]gpu)\b/.test(a))
    .flatMap((a) => {
      if (!a.startsWith('--enable-features=')) return [a]
      const features = a
        .slice(a.indexOf('=') + 1)
        .split(',')
        .filter((f) => f !== 'Vulkan')
      return features.length ? [`--enable-features=${features.join(',')}`] : []
    })
  const flags = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', GPU_SWITCH[gpu]].filter(Boolean)
  const { procTrace: _linuxOnly, keepBuild: _noBuildHere, ...rest } = cfg
  return {
    ...rest,
    ...set,
    images,
    build,
    out,
    profile,
    headed,
    chromeArgs: [...new Set([...kept, ...flags])],
  }
}
