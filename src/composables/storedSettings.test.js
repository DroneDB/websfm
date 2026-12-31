// The dialog settings a browser and a project keep, as they are read: those of an earlier
// version hold its defaults and card values, which count as unset or as today's card.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SETTINGS_VERSION } from '../core/earlierDefaults.js'

const stored = vi.hoisted(() => ({ file: null, project: null }))
vi.mock('../utils/opfs.js', () => ({
  getProjectFile: async () => ({ text: async () => JSON.stringify(stored.file) }),
  readAppJson: async () => structuredClone(stored.file),
  writeAppJson: async (_name, data) => (stored.file = data),
}))
vi.mock('../stores/useProjectsStore.js', () => ({ useProjectsStore: () => ({ currentProjectId: stored.project }) }))
vi.mock('./useComputeSettings.js', () => ({ projectLimits: () => null }))

beforeEach(() => vi.resetModules())

// Over the dialog's defaults, the Coarse card as it is today.
const coarse = { leafSpacings: 2, maxTriangles: 350_000 }
const rows = [
  ['the values the Coarse card had', 'mesh', { leafSpacings: 16, maxTriangles: 250_000 }, coarse],
  ['the earlier default leaf, the rest kept', 'mesh', { leafSpacings: 8, trim: 'strong' }, { trim: 'strong' }],
  ['a leaf of its own', 'mesh', { leafSpacings: 16 }, { leafSpacings: 16 }],
  ['the earlier default page cap', 'texture-mesh', { maxPages: 8 }, {}],
]

describe.each(rows)('settings saved with %s', (_name, op, saved, read) => {
  it('are read from a project’s last dialog settings', async () => {
    stored.project = `p-${_name}`
    stored.file = { [op]: saved }
    const { savedDialogSettings } = await import('./useDialogSettings.js')
    expect(await savedDialogSettings()).toEqual({ [op]: read })
    // What this version wrote is as written.
    stored.project += ' again'
    stored.file = { version: 2, [op]: saved }
    expect(await savedDialogSettings()).toEqual({ [op]: saved })
  })

  it('are read from the dialog presets, and written with this version', async () => {
    stored.file = { [op]: [{ name: 'Mine', settings: saved }] }
    const presets = await import('./dialogPresets.js')
    const all = await presets.loadDialogPresets()
    expect(all).toEqual({ [op]: [{ name: 'Mine', settings: read }] })
    await presets.writeDialogPresets(all)
    expect(stored.file).toEqual({ version: SETTINGS_VERSION, ...all })
  })
})

it('a settings file of an earlier version brings its presets up as they are imported', async () => {
  const { readSettingsFile, settingsExport } = await import('../core/preferences.js')
  const presets = { mesh: [{ name: 'Mine', settings: { leafSpacings: 8 } }] }
  const earlier = { app: 'WebSfM', kind: 'settings', version: 1, dialogPresets: presets }
  expect(readSettingsFile(earlier).dialogPresets).toEqual({ mesh: [{ name: 'Mine', settings: {} }] })
  expect(readSettingsFile(settingsExport({ stored: {}, dialogPresets: presets })).dialogPresets).toEqual(presets)
})
