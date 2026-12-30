// One run of the bench for this tool: its config, console and products in one folder.

import { spawn } from 'node:child_process'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RUNNER = fileURLToPath(new URL('../websfm/run-bench.mjs', import.meta.url))

/** Runs `config` in `dir` (config.json, console.txt, run.*); the browser profile is removed. */
export async function runBench(dir, config) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n')
  const log = await open(join(dir, 'console.txt'), 'w')
  const args = ['--config', join(dir, 'config.json'), '--out', join(dir, 'run'), '--profile', join(dir, 'profile')]
  const code = await new Promise((done, fail) => {
    const child = spawn(process.execPath, [RUNNER, ...args], { stdio: ['ignore', log.fd, log.fd] })
    child.on('error', fail)
    child.on('close', done)
  })
  await log.close()
  if (code !== 0) {
    const tail = (await readFile(join(dir, 'console.txt'), 'utf8')).split('\n').slice(-25).join('\n')
    throw new Error(`the run in ${dir} ended with ${code}:\n${tail}`)
  }
  await rm(join(dir, 'profile'), { recursive: true, force: true })
}
