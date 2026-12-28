import { expect, it } from 'vitest'
import { backendName, leftGpuNotice } from './leftGpu.js'
import { loadLanguage, render } from './i18n/index.js'
import en from './i18n/en/leftGpu.js'

// Every case the messages choose between renders in every language.
it('words every step and cause in every language, with a known time and without', async () => {
  await loadLanguage('de')
  const cases = Object.keys(en.cause).flatMap((cause) => [
    { step: 'depth', cause, method: 'full', seconds: 90 },
    { step: 'depth', cause, method: 'fast', seconds: null },
    { step: 'match', cause, seconds: 90, atLeast: true },
    { step: 'match', cause, seconds: null },
    { step: 'texture', cause, again: 'yes', seconds: 90 },
    { step: 'texture', cause, again: 'no', seconds: null },
  ])
  for (const lang of ['en', 'de']) {
    const texts = cases.map((c) => Object.values(leftGpuNotice(c)).map((m) => render(m, lang)))
    for (const text of texts.flat()) expect(text).not.toMatch(/[{}]|leftGpu\.|runTime\./)
    expect(new Set(texts.map(([, message]) => message)).size).toBe(cases.length)
  }
})

it.each([
  [{ gpu: 6, cpu: 0 }, 0, 'gpu'],
  [{ gpu: 0, cpu: 6 }, 6, 'wasm'],
  [{ gpu: 4, cpu: 2 }, 2, 'gpu→wasm'],
  // Begun on one processor and continued on the other, with no failure.
  [{ gpu: 4, cpu: 2 }, 0, 'gpu+wasm'],
])('names what computed the units %o', (made, fallbacks, name) => expect(backendName(made, fallbacks)).toBe(name))
