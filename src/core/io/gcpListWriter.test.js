import { describe, expect, it } from 'vitest'
import { writeGcpList, GcpListError } from './gcpListWriter.js'
import { parseOdmGcp } from './odmGcp.js'

const images = [
  { id: 'a', name: 'north', originalName: 'DJI_0001.JPG' },
  { id: 'b', name: 'my photo.jpg' },
  { id: 'c', name: 'DJI_0001 (2).JPG', originalName: 'DJI_0001.JPG', datasetPath: 'south/DJI_0001.JPG' },
]
const point = (name, extra = {}) => ({
  name,
  role: 'control',
  x: 500000.12345678,
  y: 4600000,
  z: 12.3,
  observations: [{ imageId: 'a', imageName: 'north', px: 100.04, py: 2000.96 }],
  ...extra,
})

describe('writeGcpList', () => {
  it('writes a list that reads back with the same places, marks and roles', () => {
    const gcps = [
      point('GCP 1'),
      point('P2', {
        role: 'check',
        observations: [
          { imageId: 'b', px: 1.25, py: 2 },
          { imageId: 'gone', px: 3, py: 4 },
        ],
      }),
      point('CHK-3', { pendingMarks: [{ id: 'm' }] }),
      point('M', { role: 'marker', x: null, y: null, z: null }),
      point('off', { enabled: false }),
    ]
    const out = writeGcpList({ gcps, images, crs: 'EPSG:32617' })
    const read = parseOdmGcp(out.text)
    expect(read.errors).toEqual([])
    expect(read.crs).toBe('EPSG:32617')
    expect(read.gcps.map((g) => [g.name, g.role, g.x, g.y, g.z])).toEqual([
      ['GCP_1', 'control', 500000.1235, 4600000, 12.3],
      ['CHK-P2', 'check', 500000.1235, 4600000, 12.3],
      // A control point must not read back as a check point.
      ['3', 'control', 500000.1235, 4600000, 12.3],
    ])
    expect(read.gcps.map((g) => g.observations)).toEqual([
      [{ imageName: 'DJI_0001.JPG', px: 100.04, py: 2000.96 }],
      [{ imageName: 'my photo.jpg', px: 1.25, py: 2 }],
      [{ imageName: 'DJI_0001.JPG', px: 100.04, py: 2000.96 }],
    ])
    expect(out).toMatchObject({
      points: 3,
      marks: 3,
      unassigned: 2,
      skipped: [
        { name: 'M', reason: 'noPosition' },
        { name: 'off', reason: 'disabled' },
      ],
      renamed: [
        { from: 'GCP 1', to: 'GCP_1' },
        { from: 'CHK-3', to: '3' },
      ],
      spacedPhotoNames: ['my photo.jpg'],
    })
  })

  it('keeps nine decimals of degrees', () => {
    const { text } = writeGcpList({ gcps: [point('P', { x: 11.1234567894, y: -46 })], images, crs: 'EPSG:4326' })
    expect(text.split('\n')[1].split('\t').slice(0, 2)).toEqual(['11.123456789', '-46'])
  })

  it('writes nothing when two photos with marks share a file name, and names them', () => {
    const gcps = [point('P'), point('Q', { observations: [{ imageId: 'c', px: 1, py: 1 }] })]
    let error
    try {
      writeGcpList({ gcps, images, crs: 'EPSG:32617' })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(GcpListError)
    expect(error.code).toBe('sameOriginalName')
    expect(error.photos).toEqual([
      {
        originalName: 'DJI_0001.JPG',
        photos: [
          { id: 'a', name: 'north', datasetPath: null },
          { id: 'c', name: 'DJI_0001 (2).JPG', datasetPath: 'south/DJI_0001.JPG' },
        ],
      },
    ])
  })
})
