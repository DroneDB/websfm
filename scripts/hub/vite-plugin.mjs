// What the Hub build (src/core/buildFlags.js) leaves out of the bundle. A flag in a Vue
// template is not folded by Rollup, so whole modules are swapped for stand-ins under
// src/stubs/, help documents of removed functions are emptied, and the passages between
// `<!-- hub:omit -->` and `<!-- /hub:omit -->` in the others are cut.
import { existsSync } from 'node:fs'
import { cp, readFile, rm } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

const COMPONENT = 'component.js'
const EMPTY_AREA = 'catalogue.js'

// Replaced module (from the repository root) → its stand-in in src/stubs/.
export const STUBS = {
  'src/composables/useAssistant.js': 'assistant.js',
  'src/composables/useCopernicusDem.js': 'copernicusDem.js',
  'src/composables/useWhatsNew.js': 'whatsNew.js',
  'src/core/examples.js': 'examples.js',
  'src/core/features/ort.js': 'ort.js',
  'src/core/i18n/de/assistant.js': EMPTY_AREA,
  'src/core/i18n/de/sentinel2.js': EMPTY_AREA,
  'src/core/i18n/de/whatsNew.js': EMPTY_AREA,
  'src/core/i18n/en/assistant.js': EMPTY_AREA,
  'src/core/i18n/en/sentinel2.js': EMPTY_AREA,
  'src/core/i18n/en/whatsNew.js': EMPTY_AREA,
  'src/stores/useModelsStore.js': 'modelsStore.js',
  'src/components/layout/AssistantPanel.vue': COMPONENT,
  'src/components/modals/app/AssistantSettingsTab.vue': COMPONENT,
  'src/components/modals/app/ModelDownloadModal.vue': COMPONENT,
  'src/components/modals/app/VersionsPanel.vue': COMPONENT,
  'src/components/modals/app/WhatsNewModal.vue': COMPONENT,
  'src/components/modals/georef/Sentinel2Modal.vue': COMPONENT,
  'src/components/modals/ui/SuggestSettings.vue': COMPONENT,
}

// Modules a plugin of the upstream build provides, which the Hub build does not run.
const VIRTUAL_STUBS = { 'virtual:pwa-register': 'pwaRegister.js' }

// Help documents whose whole subject is a removed function.
export const REMOVED_DOCS = [
  'src/glossary/algorithms/flexglue.md',
  'src/glossary/algorithms/matching-density.md',
  'src/glossary/algorithms/text-recognition.md',
  'src/glossary/georeferencing/copernicus-dem.md',
  'src/glossary/georeferencing/sentinel-2.md',
  'src/guide/assistant.md',
  'src/guide/offline.md',
  'src/guide/tutorial.md',
]

// Help articles only the Hub build has: src/guideHub/ joins the Guide's folder, which the
// upstream build reads alone.
const GUIDE_LOADER = 'src/core/help/guide.js'
const GUIDE_FILES = "'/src/guide/**/*.md'"
const WITH_HUB_GUIDE = `[${GUIDE_FILES}, '/src/guideHub/*.md']`

// Files `public/` or a developer's checkout puts in dist that the Hub build does not use.
const UNUSED_OUTPUT = ['_headers', 'examples', 'icons', 'models']

// Marker lines around whole paragraphs take their line breaks with them; markers inside a
// line leave the line's.
const OMITTED_BLOCK = /^<!-- hub:omit -->\n[\s\S]*?^<!-- \/hub:omit -->\n+/gm
const OMITTED_TEXT = /<!-- hub:omit -->[\s\S]*?<!-- \/hub:omit -->/g
export const omitForHub = (markdown) => markdown.replace(OMITTED_BLOCK, '').replace(OMITTED_TEXT, '')

/** The Vite plugin, for the app's build and for each worker build. */
export function hubBuild({ root }) {
  const fromRoot = (file) => relative(root, file).split(sep).join('/')
  const stub = (name) => resolve(root, 'src/stubs', name)
  let outDir

  return {
    name: 'websfm:hub-build',
    enforce: 'pre',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    buildStart() {
      // A module upstream renamed or moved would otherwise slip back into the build.
      const gone = [...Object.keys(STUBS), ...REMOVED_DOCS].filter((file) => !existsSync(resolve(root, file)))
      if (gone.length) this.error(`The Hub build replaces files that do not exist: ${gone.join(', ')}`)
    },
    async resolveId(source, importer, options) {
      if (source in VIRTUAL_STUBS) return stub(VIRTUAL_STUBS[source])
      if (!importer) return null
      const found = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (!found) return null
      const name = STUBS[fromRoot(found.id.split('?')[0])]
      return name ? stub(name) : found
    },
    transform(code, id) {
      if (fromRoot(id.split('?')[0]) !== GUIDE_LOADER) return null
      if (!code.includes(GUIDE_FILES)) this.error(`${GUIDE_LOADER} no longer reads ${GUIDE_FILES}`)
      return { code: code.replace(GUIDE_FILES, WITH_HUB_GUIDE), map: null }
    },
    async load(id) {
      const [path, query] = id.split('?')
      if (query !== 'raw' || !path.endsWith('.md')) return null
      const file = fromRoot(path)
      if (!/^src\/(guide|glossary)\//.test(file)) return null
      const text = REMOVED_DOCS.includes(file) ? '' : omitForHub(await readFile(path, 'utf8'))
      return `export default ${JSON.stringify(text)}`
    },
    async writeBundle() {
      for (const name of UNUSED_OUTPUT) await rm(join(outDir, name), { recursive: true, force: true })
      // The hosts that serve the build point to these texts, beside the generated notices.
      await cp(resolve(root, 'licenses'), join(outDir, 'licenses'), { recursive: true })
    },
  }
}
