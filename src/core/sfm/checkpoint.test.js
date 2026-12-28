import { describe, it, expect } from 'vitest'
import { modelCheckpoint } from './checkpoint.js'
import { createTrackStore } from './trackStore.js'
import { createSelfCalFold } from './selfCalFold.js'
import { gcpObservationMover } from './ingest.js'
import { keypointSetFrom } from './keypointSet.js'

// What a registration, a fold and a solve with a new lens change in a run's model.
describe('modelCheckpoint', () => {
  it.each(['typed', 'map'])('puts back the cameras, tracks, K, views, marks and lens (%s track store)', (impl) => {
    const K = { fx: 1000, fy: 1000, cx: 640, cy: 480 }
    const kp = keypointSetFrom([
      { x: 100, y: 120 },
      { x: 900, y: 700 },
    ])
    const img = { uuid: 'a', sensorId: 's', width: 1280, height: 960, kp }
    const gcps = [{ observations: [{ uuid: 'a', px: 200, py: 150 }] }]
    const Kmap = new Map([['a', { ...K }]])
    const cameras = new Map([['a', { K }]])
    const registered = new Set(['a'])
    const tracks = createTrackStore([2, 2], { impl })
    const first = tracks.addPoint(1, 2, 3)
    tracks.addView(first, 0, 0)
    tracks.addView(first, 1, 0)
    const lens = createSelfCalFold({
      imgs: [img],
      cameras,
      Kmap,
      moveGcpObs: gcpObservationMover(gcps),
      sensorIntByUuid: new Map([['a', 0]]),
      fiducialTransforms: new Map(),
      log: () => {},
    })
    const added = []
    const model = () => ({
      cameras: [...cameras],
      registered: [...registered],
      K: [...Kmap],
      views: [...img.kp.xy],
      marks: structuredClone(gcps),
      points: [...tracks.liveIds()].map((p) => [tracks.x(p), tracks.viewCount(p), tracks.pointAt(0, 0)]),
      free: tracks.pointAt(0, 1),
      lens: lens.baLensOf('a'),
      summary: lens.distortionSummary(),
      added: added.length,
    })
    const before = structuredClone(model())
    const restore = modelCheckpoint({
      tracks,
      images: [img],
      gcps,
      collections: [cameras, registered, Kmap],
      lists: [added],
      parts: [lens, null],
    })

    cameras.set('b', { K })
    registered.add('b')
    added.push('b')
    tracks.setPosition(first, 9, 9, 9)
    tracks.addView(tracks.addPoint(4, 5, 6), 0, 1)
    lens.fold({
      label: 'test',
      solvedGroups: new Map([['sensor:0', 0]]),
      refined: [{ ...K, cx: 650, k1: -0.1, k2: 0.02 }],
      kList: [{ ...K }],
      camIdxOf: new Map([['a', 0]]),
    })
    expect(model()).not.toEqual(before)

    restore()
    expect(model()).toEqual(before)
  })
})
