import { describe, expect, it } from 'vitest'
import {
  canMakeDescriptorsAgain,
  completesWorkflow,
  filesInBoth,
  intermediateFiles,
  replayDetectSettings,
} from './intermediates.js'

const file = (relPath, bytes = 10) => ({ relPath, bytes })

describe('intermediateFiles', () => {
  it('takes the depth planes, their index and the descriptors, and nothing else', () => {
    const found = intermediateFiles(
      [
        file('depthmaps/index.json', 1),
        file('depthmaps/a.depth.bin', 100),
        file('depthmaps/a.cost.bin', 50),
        file('depthmaps/a.g.depth.bin', 100),
        file('depthmaps/b.rgb.bin', 30),
        file('depthmaps/a.png', 7), // the preview of the photo view
        file('descriptors/a.u8', 128),
        file('descriptors/b.bin', 512),
        file('descriptors/imported.u8', 999),
        file('keypoints/a.bin'),
        file('matches/matches.json'),
        file('images/a'),
        file('images-derived/a.compute'),
        file('masks/a.png'),
        file('products/dem.json'),
        file('reconstruction/reconstruction.json'),
        file('data/measurements.json'),
        file('external/x.cog'),
      ],
      new Set(['a', 'b']),
    )
    expect(found).toEqual({
      bytes: 281 + 640,
      depthBytes: 281,
      depthMaps: 2,
      descriptorBytes: 640,
      descriptorPhotos: ['a', 'b'],
      keptDescriptorPhotos: 1,
    })
  })
})

describe('filesInBoth', () => {
  const at = (relPath, modified = 1) => ({ ...file(relPath), modified })
  const asked = [at('depthmaps/a.depth.bin'), at('descriptors/a.u8'), at('descriptors/b.u8'), at('descriptors/c.u8')]
  it.each([
    ['the same files', asked, asked],
    [
      'a file that went, one that came and one written since',
      [asked[1], at('descriptors/c.u8', 2), at('descriptors/d.u8')],
      [asked[1]],
    ],
    ['a depth map that came: the set stays', [...asked, at('depthmaps/b.depth.bin', 2)], asked.slice(1)],
    ['a second file of a photo: both stay', [...asked, at('descriptors/a.bin', 2)], [asked[0], asked[2], asked[3]]],
  ])('%s', (_, now, expected) => {
    expect(filesInBoth(asked, now)).toEqual(expected)
  })
})

const detected = {
  kpStatus: 'done',
  kpCount: 5,
  detector: null,
  detectScale: 0.4,
  meta: { width: 6000, height: 4000 },
  detectSettings: {
    maxDim: 2400,
    maxDimMode: 'absolute',
    maxKeypoints: 8000,
    maxKeypointsEffective: 9000,
    maskKey: null,
  },
}

describe('canMakeDescriptorsAgain', () => {
  it.each([
    ['SIFT that WebSfM detected', {}, true],
    ['imported features', { detectSettings: { source: 'colmap' } }, false],
    ['a record with no settings', { detectSettings: null }, false],
    ['a learned detector', { detector: 'superpoint' }, false],
    ['a photo whose original is not here', { sourceMissing: true }, false],
    ['a photo that can no longer be read', { previewFailReason: 'source-lost' }, false],
    ['a record that says nothing of a mask', { detectSettings: { maxDim: 2400 } }, false],
    ['a mask set since', { mask: {}, maskHash: 'b' }, false],
    ['a mask removed since', { detectSettings: { ...detected.detectSettings, maskKey: 'a' } }, false],
    [
      'the mask it was detected under',
      { mask: {}, maskHash: 'a', detectSettings: { ...detected.detectSettings, maskKey: 'a' } },
      true,
    ],
    ['a photo of unknown size', { meta: null }, false],
    ['a photo that is not detected', { kpStatus: null }, false],
  ])('%s', (_, patch, expected) => {
    expect(canMakeDescriptorsAgain({ ...detected, ...patch })).toBe(expected)
  })
})

describe('replayDetectSettings', () => {
  it('asks for the working size and the cap the run resolved to', () => {
    expect(replayDetectSettings(detected)).toMatchObject({
      maxDim: 2400,
      maxDimMode: 'absolute',
      maxKeypoints: 9000,
      maxOrientations: 1,
      capRule: 'response',
      subpixel: false,
      turn: 0,
    })
    // What the record does not say is left to the detector's default, not passed as null.
    expect(replayDetectSettings(detected)).not.toHaveProperty('contrastThreshold')
    expect(replayDetectSettings(detected)).not.toHaveProperty('tiling')
  })
  it('tiles a photo too large for one pass, as detection did', () => {
    const large = { ...detected, detectScale: 1, meta: { width: 12000, height: 9000 } }
    expect(replayDetectSettings(large).tiling).toBe('auto')
  })
})

describe('completesWorkflow', () => {
  const run = (types, patch = {}) => ({
    outcome: 'completed',
    selection: false,
    blocks: types.map((t) => ({ type: t.replace('*', ''), status: t.endsWith('*') ? 'reused' : 'completed' })),
    ...patch,
  })
  it.each([
    ['a whole chain', run(['reconstruct', 'compute-depth', 'dense', 'gen-dem', 'gen-ortho']), true],
    ['a new product from reused maps', run(['reconstruct*', 'compute-depth*', 'dense*', 'gen-ortho']), true],
    ['maps that only reused products follow', run(['reconstruct*', 'compute-depth*', 'dense*']), false],
    ['one step alone', run(['dense']), false],
    ['steps without the maps they read', run(['dense', 'gen-dem']), false],
    ['a mesh from an earlier cloud', run(['gen-mesh', 'texture-mesh']), false],
    ['a failed run', run(['compute-depth', 'dense'], { outcome: 'failed' }), false],
    ['a stopped run', run(['compute-depth', 'dense'], { outcome: 'stopped' }), false],
    ['chosen blocks only', run(['dense'], { selection: true }), false],
    ['no product', run(['detect-features', 'match-features', 'reconstruct']), false],
    ['depth maps as the goal', run(['reconstruct', 'compute-depth']), false],
    ['depth maps computed after their users', run(['dense', 'compute-depth']), false],
  ])('%s', (_, lastOutcome, expected) => {
    expect(completesWorkflow(lastOutcome)).toBe(expected)
  })
})
