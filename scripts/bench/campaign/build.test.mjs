// A frozen build says what it was made from, or it is no side of a campaign.
import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkSamePage, describeBuild } from './build.mjs'

describe('describeBuild', () => {
  it('refuses a build that does not name its commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-'))
    expect(() => describeBuild(dir)).toThrow(/no build/)
    writeFileSync(join(dir, 'index.js'), 'x')
    expect(() => describeBuild(dir)).toThrow(/which commit/)
    const frozen = (made) => writeFileSync(join(dir, 'frozen.json'), JSON.stringify(made))
    frozen({ commit: null, dirty: null })
    expect(() => describeBuild(dir)).toThrow(/which commit/)
    frozen({ commit: 'abc', dirty: false })
    expect(describeBuild(dir)).toMatchObject({ commit: 'abc', dirty: false, wasmSha256: null })
  })
  it('compares two builds only when they measure themselves in the same way', () => {
    const build = (pageSha256) => ({ pageSha256 })
    expect(() => checkSamePage({ A: build('x'), B: build('x') })).not.toThrow()
    for (const other of ['y', null])
      expect(() => checkSamePage({ A: build('x'), B: build(other) })).toThrow(/bench page/)
    expect(() => checkSamePage({ A: build(null), B: build(null) })).toThrow(/freeze them again/)
  })
})
