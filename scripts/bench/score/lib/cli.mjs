// What every scorer's command line shares: its arguments, `--out`, and the rule that a
// result never holds a number that is not one. A missing input is an error with a reason,
// not a zero.

import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

export function resultJson(result) {
  return JSON.stringify(
    result,
    (key, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`the result "${key}" is not a number`)
      return v
    },
    2,
  )
}

/** Runs `run(values)` when `url` (a scorer's import.meta.url) is the script node was given. */
export async function runScorer(url, { usage, options, run }) {
  if (!process.argv[1] || pathToFileURL(resolve(process.argv[1])).href !== url) return
  try {
    const spec = Object.fromEntries(
      [...options, 'out'].map((o) => (o.endsWith('!') ? [o.slice(0, -1), 'boolean'] : [o, 'string'])),
    )
    const { values } = parseArgs({
      options: Object.fromEntries(Object.entries(spec).map(([k, type]) => [k, { type }])),
      strict: true,
    })
    const text = resultJson(await run(values))
    if (values.out) await writeFile(values.out, text + '\n')
    console.log(text)
  } catch (e) {
    console.error(`error: ${e.message}\n\nusage: ${usage}`)
    process.exitCode = 1
  }
}

export function required(values, ...names) {
  for (const n of names) if (values[n] == null) throw new Error(`--${n} is required`)
}

/** What the scores are against: `truth` (exact) or `reference` (another run, a survey), and its path. */
export function againstArg(values) {
  if (!values.truth === !values.reference) throw new Error('give one of --truth and --reference')
  return values.truth ? { against: 'truth', path: values.truth } : { against: 'reference', path: values.reference }
}

export function numberArg(values, name, fallback) {
  if (values[name] == null) return fallback
  const v = Number(values[name])
  if (!Number.isFinite(v)) throw new Error(`--${name} is not a number: ${values[name]}`)
  return v
}

export const listArg = (values, name, fallback) =>
  values[name] == null
    ? fallback
    : values[name].split(',').map((s) => {
        const v = Number(s)
        if (!Number.isFinite(v)) throw new Error(`--${name} is not a list of numbers: ${values[name]}`)
        return v
      })
