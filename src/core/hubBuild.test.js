// What the Hub build (buildFlags.js) offers. The flag is read when a module loads, so it
// is set before the modules under test are imported.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { REMOVED_DOCS, omitForHub } from '../../scripts/hub/vite-plugin.mjs'
import { hubDistProblems } from '../../scripts/hub/check-dist.mjs'

let ribbon, workflow, preferences, guide, glossary, basemaps, choice

beforeAll(async () => {
  vi.stubGlobal('__HUB_BUILD__', true)
  vi.resetModules()
  ribbon = await import('./help/ribbonTabs.js')
  workflow = await import('./workflow.js')
  preferences = await import('./preferences.js')
  guide = await import('./help/guide.js')
  glossary = await import('./help/glossary.js')
  basemaps = await import('./basemaps.js')
  choice = await import('./basemapChoice.js')
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

const root = new URL('../../', import.meta.url)

/** The help documents as the Hub build bundles them: { file, text }. */
async function hubDocs() {
  const docs = []
  for (const folder of ['src/guide', 'src/guideHub', 'src/glossary']) {
    for (const name of await readdir(new URL(folder, root), { recursive: true })) {
      const file = `${folder}/${name}`
      if (!name.endsWith('.md') || REMOVED_DOCS.includes(file)) continue
      docs.push({ file, source: await readFile(new URL(file, root), 'utf8') })
    }
  }
  return docs.map((d) => ({ ...d, text: omitForHub(d.source) }))
}

describe('the Hub build', () => {
  it('links no help article or entry it leaves out', async () => {
    const docs = await hubDocs()
    // What a reader sees of each document: not the schema notes in its header comment.
    const ids = { guide: new Set(), help: new Set() }
    const shown = docs.map(({ file, text }) => {
      if (/^src\/guide(Hub)?\//.test(file)) {
        const doc = guide.parseGuideDoc(text, file)
        ids.guide.add(doc.id)
        return { file, body: [doc.intro, ...[...doc.params.values()].map((p) => p.body), doc.experts?.body].join('\n') }
      }
      const entry = glossary.parseGlossaryEntry(text, file)
      ids.help.add(entry.id)
      return { file, body: entry.body }
    })
    const broken = []
    for (const { file, body } of shown)
      for (const [, scheme, id] of body.matchAll(/\]\((guide|help):([\w-]+)\)/g))
        if (!ids[scheme].has(id)) broken.push(`${file}: ${scheme}:${id}`)
    for (const { cmd } of ribbon.ribbonEntries())
      if (cmd.guide && !ids.guide.has(cmd.guide)) broken.push(`ribbon ${cmd.id}: guide:${cmd.guide}`)
    expect(broken).toEqual([])
  })

  it('marks omitted passages so the upstream help renders them unchanged', async () => {
    const wrong = []
    for (const { file, source, text } of await hubDocs()) {
      // A marker that starts a line of text would turn the whole line into raw HTML.
      if (/^<!-- \/?hub:omit -->(?!$)/m.test(source)) wrong.push(`${file}: a marker starts a line of text`)
      if (text.includes('hub:omit')) wrong.push(`${file}: a marker without its partner`)
    }
    expect(wrong).toEqual([])
  })

  it('offers no command, stage or setting that needs weights or another service', () => {
    const ids = ribbon.ribbonEntries().map((e) => e.cmd.id)
    expect(ids).toContain('publish-dronedb')
    for (const removed of ['read-text', 'toggle-assistant', 'open-whats-new']) expect(ids).not.toContain(removed)
    const keys = (type) => {
      const block = workflow.WORKFLOW_BLOCKS.find((b) => b.id === type)
      return new Map([...block.fields, ...block.advanced].map((f) => [f.key, f.options]))
    }
    expect(keys('detect-features').get('detector')).toEqual(['sift'])
    expect(keys('match-features').get('matcher')).toEqual(['bruteforce'])
    expect([...keys('match-features').keys()].filter((k) => /^(lg|fg)/.test(k))).toEqual([])
    expect([...keys('mask-rules').keys()].filter((k) => /^(text|object)/.test(k))).toEqual([])
  })

  it('answers every call that a step still makes on the store of the models', async () => {
    setActivePinia(createPinia())
    const { useModelsStore } = await import('../stubs/modelsStore.js')
    const called = new Set()
    for (const folder of ['src/stores', 'src/composables'])
      for (const name of await readdir(new URL(folder, root), { recursive: true })) {
        if (!/\.js$/.test(name) || /\.test\.js$/.test(name)) continue
        const source = await readFile(new URL(`${folder}/${name}`, root), 'utf8')
        for (const [, call] of source.matchAll(/\b(?:useModelsStore\(\)|modelsStore)\.(\w+)\(/g)) called.add(call)
      }
    expect(called.size).toBeGreaterThan(1)
    expect([...called].filter((name) => typeof useModelsStore()[name] !== 'function')).toEqual([])
  })

  it('draws maps of OpenStreetMap and Google only', () => {
    expect(basemaps.BASEMAP_VALUES).toEqual(['auto', 'streets', 'satellite', 'none'])
    expect(basemaps.SATELLITE.url).toMatch(/^https:\/\/mt0\.google\.com\/vt\//)
    expect(basemaps.SATELLITE.attributions).toContain('Google')
    expect(choice.chooseBasemap('auto', { basemap: 'osm' }, false).kind).toBe('osm')
    expect(choice.chooseBasemap('auto', { basemap: 'gibs' }, false)).toEqual({ kind: null, note: '' })
    expect(choice.chooseBasemap('satellite', { basemap: 'gibs' }, false).kind).toBeNull()
  })

  it('takes no tile server from an imported settings file', () => {
    const read = preferences.readSettingsFile({
      ...preferences.SETTINGS_FILE,
      preferences: { mapSatelliteUrl: 'https://tiles.example.org/{z}/{x}/{y}', mapBasemap: 'satellite' },
    })
    expect(read.preferences).toEqual({ mapBasemap: 'satellite' })
  })
})

describe('hubDistProblems', () => {
  let dist
  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), 'websfm-hub-dist-'))
    await mkdir(join(dist, 'assets'))
  })
  afterAll(() => rm(dist, { recursive: true, force: true }))

  it('reports a service worker, a host that is not allowed and removed code', async () => {
    await writeFile(join(dist, 'assets', 'app.js'), "fetch('https://tile.openstreetmap.org/0/0/0.png')")
    expect(await hubDistProblems(dist)).toEqual([])
    await writeFile(join(dist, 'sw.js'), '')
    await writeFile(join(dist, 'assets', 'search.js'), "const u = 'https://nominatim.openstreetmap.org/search'")
    await writeFile(join(dist, 'assets', 'model.js'), 'ort.InferenceSession.create(bytes)')
    expect((await hubDistProblems(dist)).map((p) => p.split(':')[0])).toEqual([
      'assets/model.js',
      'assets/search.js',
      'sw.js',
    ])
  })
})
