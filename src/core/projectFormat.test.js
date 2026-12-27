import { describe, it, expect } from 'vitest'
import { PROJECT_FORMAT_VERSION, projectFormatProblem, stampNewestVersion } from './projectFormat.js'

describe('projectFormat', () => {
  it('opens the current format', () => {
    expect(projectFormatProblem({ formatVersion: PROJECT_FORMAT_VERSION })).toBeNull()
  })

  // Upstream's (5, and 1 without the field), a newer build's and no version at all.
  it.each([
    [{ name: 'no field' }, '1'],
    [{ formatVersion: 5 }, '5'],
    [{ formatVersion: PROJECT_FORMAT_VERSION + 1 }, String(PROJECT_FORMAT_VERSION + 1)],
    [{ formatVersion: 'x' }, 'x'],
    [{ formatVersion: 0 }, '0'],
  ])('refuses a project of another format: %j', (data, format) => {
    expect(projectFormatProblem(data)).toEqual({ key: 'projectFormat.unknown', params: { format } })
  })

  it('refuses a project a newer WebSfM opened, even in the same format', () => {
    const data = { formatVersion: PROJECT_FORMAT_VERSION, newestAppVersion: '0.10.0' }
    // 0.10.0 > 0.9.0 by number, not by text.
    const key = (app) => projectFormatProblem(data, app)?.key
    expect(key({ appVersion: '0.9.0' })).toBe('projectFormat.newerApp')
    // A pinned copy points to the newest version instead of a reload, which would not help.
    expect(key({ appVersion: '0.9.0', pinned: true })).toBe('projectFormat.newerAppPinned')
    // The same or an older version opened it: fine, and so is a project without the field.
    expect(projectFormatProblem(data, { appVersion: '0.10.0' })).toBeNull()
    expect(projectFormatProblem(data, { appVersion: '0.11.0' })).toBeNull()
    expect(projectFormatProblem({ formatVersion: PROJECT_FORMAT_VERSION }, { appVersion: '0.9.0' })).toBeNull()
    // A pre-release comes before its release.
    const released = { ...data, newestAppVersion: '1.0.0' }
    expect(projectFormatProblem(released, { appVersion: '1.0.0-beta.1' })?.key).toBe('projectFormat.newerApp')
  })

  it('stamps the newest version that opened a project, never lowering it', () => {
    expect(stampNewestVersion({ name: 'p' }, '0.9.0')).toEqual({ name: 'p', newestAppVersion: '0.9.0' })
    expect(stampNewestVersion({ newestAppVersion: '0.9.0' }, '0.10.0')).toEqual({ newestAppVersion: '0.10.0' })
    expect(stampNewestVersion({ newestAppVersion: '0.10.0' }, '0.10.0')).toBeNull()
    expect(stampNewestVersion({ newestAppVersion: '0.10.0' }, '0.9.0')).toBeNull()
    // A value that is not a version is replaced.
    expect(stampNewestVersion({ newestAppVersion: 'junk' }, '0.9.0')).toEqual({ newestAppVersion: '0.9.0' })
  })
})
