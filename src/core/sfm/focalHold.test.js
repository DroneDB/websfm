import { describe, expect, it } from 'vitest'
import { focalWeakness, heldFocal } from './focalHold.js'
import { resolveK } from './reconstruction.js'

describe('focalWeakness', () => {
  it('takes the observation count and the residual size out of the stated deviation', () => {
    const residualsPx = [0.2, 0.5, 0.9, 0.5]
    const weakness = focalWeakness({ sigmaPx: 10, residualsPx })
    expect(weakness).toBeCloseTo((10 * 2) / 0.5, 10)
    // The same photos at twice the pixels: the same number.
    expect(focalWeakness({ sigmaPx: 20, residualsPx: residualsPx.map((r) => 2 * r) })).toBeCloseTo(weakness, 10)
    expect(focalWeakness({ sigmaPx: 0, residualsPx })).toBeNull()
    expect(focalWeakness({ sigmaPx: 10, residualsPx: [] })).toBeNull()
  })
})

describe('heldFocal', () => {
  // A 1/2.3-inch drone camera that writes 3.61 mm and "20 mm" on every shape of photo.
  const meta = (o = {}) => ({
    model: 'FC300S',
    width: 4000,
    height: 3000,
    focalLength: 3.61,
    focalLength35: 20,
    ...o,
  })
  const fromSensorWidth = (3.61 / 6.17) * 4000
  const held = (m, sensor = null, K = resolveK(m, sensor)) => heldFocal({ K, meta: m, sensor })

  it.each([
    ['the whole sensor', {}, fromSensorWidth],
    ['a 16:9 crop at full width', { height: 2250 }, fromSensorWidth],
    ['a square crop, the height whole', { width: 3000 }, (3.61 / 4.63) * 3000],
    ['a photo resized to half', { width: 2000, height: 1500 }, fromSensorWidth / 2],
    ['a portrait photo', { width: 3000, height: 4000 }, fromSensorWidth],
    ['no 35 mm equivalent', { focalLength35: null }, fromSensorWidth],
    ['a photo at a digital zoom of 2', { digitalZoomRatio: 2 }, 2 * fromSensorWidth],
  ])("takes the camera model's sensor width for %s", (_, o, fx) => {
    const h = held(meta(o))
    expect(h.from).toBe('format')
    expect(h.fx).toBeCloseTo(fx, 6)
  })

  it('puts what the user gave first', () => {
    const sensor = { focal: 2500, focalUnit: 'px' }
    expect(held(meta(), sensor)).toEqual({ fx: 2500, from: 'user' })
    const mm = { focal: 4, focalUnit: 'mm' }
    expect(held(meta(), mm).fx).toBeCloseTo((4 / 6.17) * 4000, 6)
  })

  it("keeps the metadata's focal for a camera the table does not have, and nothing for a guess", () => {
    const other = meta({ model: 'Other' })
    expect(held(other)).toEqual({ fx: resolveK(other).fx, from: 'metadata' })
    expect(held(meta({ model: 'Other', focalLength: null, focalLength35: null }))).toBeNull()
  })
})
