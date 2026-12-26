import { describe, expect, it } from 'vitest'
import { checkFollowApp, followsApp } from './follow.js'

describe('a run that follows the app', () => {
  it('is asked for by the config or the command line', () => {
    expect([true, 'true', false, 'false', undefined].map((followApp) => followsApp({ followApp }))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
  })

  it.each([
    [['detect', 'match', 'recon', 'depth', 'dense', 'dem', 'ortho', 'mesh', 'texture', 'export:las'], {}, null],
    [['reopen', 'depth:fine', 'dense'], {}, null],
    [['openproject', 'dense'], {}, null],
    [['detect', 'openproject'], {}, /openproject/],
    [['detect', 'reopen'], {}, /reopen/],
    [['dense:a', 'dense:b'], {}, /dense runs twice/],
    [['detect', 'pruneclouds'], {}, /pruneclouds/],
    [['detect'], { variants: [{}] }, /variants/],
  ])('%s', (stages, cfg, error) => {
    if (error) expect(() => checkFollowApp(stages, cfg)).toThrow(error)
    else expect(() => checkFollowApp(stages, cfg)).not.toThrow()
  })
})
