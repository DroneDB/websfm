// Settings saved by an earlier version: a workflow's blocks, a project's last dialog
// settings (dialogs.json) and this browser's dialog presets (dialog-presets.json). Some of
// their values are there only because they were the defaults then (the mesh's leaf, the
// texture's pages), or because a card wrote its values out; those count as unset, or as the
// card's values of today. A value that a file left out because it was the default then is
// written in again. Any other value is the user's and stays. Pure.

import { MESH_PRESETS } from './defaults.user.js'

/** The version of the dialog files written now; one without it is read as an earlier one. */
export const SETTINGS_VERSION = 3

// Per kind of settings: the version that ended them (`until`), the earlier defaults (`any`),
// each card's earlier values, and what was left out for being the default (`unset`).
const EARLIER = {
  'mesh': {
    until: 2,
    any: { leafSpacings: 8 },
    low: { leafSpacings: 16, maxTriangles: 250_000 },
    high: { leafSpacings: 4, maxTriangles: 4_000_000 },
  },
  'texture-mesh': { until: 2, any: { maxPages: 8 } },
  // A dialog's file keeps what differs from the defaults: without a quality it ran at Medium.
  'depth-maps': { until: 3, unset: { quality: 'medium' } },
}
const CARDS_NOW = { mesh: MESH_PRESETS }

/** The version of the dialog files whose defaults a workflow saved with `version` had. */
export const settingsVersionOf = (version) => version - 2

/**
 * `settings` of an earlier version, of the dialog `kind` ('mesh', 'texture-mesh' or
 * 'depth-maps'; those of others come back as they are). `preset`: the card they name (a
 * workflow block's), else they are a card's where they hold every value it had. `version`:
 * that of their file, where it says one.
 */
export function fromEarlierDefaults(kind, settings, preset, version = 0) {
  const earlier = EARLIER[kind]
  if (!earlier || version >= earlier.until) return settings
  if (earlier.unset) return { ...earlier.unset, ...settings }
  const holds = (values) => Object.entries(values).every(([key, v]) => settings[key] === v)
  const card = preset ?? Object.keys(earlier).find((id) => id !== 'any' && id !== 'until' && holds(earlier[id]))
  const today = CARDS_NOW[kind]?.[card] ?? {}
  const out = { ...settings }
  for (const old of [earlier.any, earlier[card]])
    for (const [key, v] of Object.entries(old ?? {})) {
      if (settings[key] !== v) continue
      if (key in today) out[key] = today[key]
      else delete out[key]
    }
  return out
}

/** dialogs.json ({ dialog: settings }) as read: without its version, an earlier one brought up. */
export function readLastSettings(file) {
  const { version, ...dialogs } = file ?? {}
  if (version >= SETTINGS_VERSION) return dialogs
  return Object.fromEntries(
    Object.entries(dialogs).map(([op, s]) => [op, fromEarlierDefaults(op, s, undefined, version)]),
  )
}

/** dialog-presets.json ({ dialog: [{ name, settings }] }) as read, the same way. */
export function readPresets(file) {
  const { version, ...dialogs } = file ?? {}
  if (version >= SETTINGS_VERSION) return dialogs
  const earlier = (op, p) =>
    p?.settings ? { ...p, settings: fromEarlierDefaults(op, p.settings, undefined, version) } : p
  return Object.fromEntries(
    Object.entries(dialogs).map(([op, list]) => [op, Array.isArray(list) ? list.map((p) => earlier(op, p)) : list]),
  )
}

/** A dialog file's content as it is written. */
export const stamped = (dialogs) => ({ version: SETTINGS_VERSION, ...dialogs })
