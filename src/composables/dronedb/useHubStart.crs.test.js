// The coordinate system chosen for a project that the Hub starts.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryDirectory, storageNavigator } from '../../stores/testOpfs.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { usePosesStore } from '../../stores/usePosesStore.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { launchCrs, NEW_PROJECT_CRS, setLaunchCrs } from './useHubStart.crs.js'

afterEach(() => vi.unstubAllGlobals())

const at = (...places) => places.map(([lat, lon]) => ({ meta: { gpsLat: lat, gpsLon: lon } }))
const list = (crs) => `${crs}\n500000 5000000 10 10 12 a.jpg P1\n`
const ZONE_17 = at([41.3, -81.75], [41.31, -81.76])

describe('launchCrs', () => {
  it.each([
    ['one zone', { photos: ZONE_17 }, 'EPSG:32617', 'gps'],
    ['two zones, most of them west of the border', { photos: at([45, 5.9], [45, 5.95], [45, 6.01]) }, 'EPSG:32631'],
    ['two zones, the centre east of the border', { photos: at([45, 5.98], [45, 6.01], [45, 6.05]) }, 'EPSG:32632'],
    ['the southern hemisphere', { photos: at([-33.9, 18.4]) }, 'EPSG:32734'],
    ['a polar area', { photos: at([-82.5, 160]) }, 'EPSG:3031'],
    ['one photo with GPS among others', { photos: [{ meta: {} }, {}, ...at([0, 0], [48, 9])] }, 'EPSG:32632'],
    ['no GPS', { photos: [{ meta: {} }, {}] }, null],
    ['a projected GCP list', { photos: ZONE_17, gcpText: list('EPSG:32632') }, 'EPSG:32632', 'gcps'],
    ['a projected GCP list and no GPS', { photos: [{}], gcpText: list('WGS84 UTM 33S') }, 'EPSG:32733', 'gcps'],
    ['a GCP list in degrees', { photos: ZONE_17, gcpText: list('EPSG:4326') }, 'EPSG:32617', 'gps'],
    ['a GCP list without a code', { photos: ZONE_17, gcpText: list('+proj=utm +zone=16') }, 'EPSG:32617', 'gps'],
    ['a system of the user', { photos: ZONE_17, gcpText: list('EPSG:32632'), current: 'EPSG:3857' }, null],
  ])('%s', async (_, { current = 'EPSG:4326', ...project }, code, source) => {
    const chosen = await launchCrs({ current, ...project })
    expect(chosen?.code ?? null).toBe(code)
    if (source) expect(chosen.source).toBe(source)
  })
})

it('setLaunchCrs moves the camera positions of the photos into the system', async () => {
  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  await projects.createProject('test', 'aerial', NEW_PROJECT_CRS)
  const poses = usePosesStore()
  useImagesStore().images = [{ id: 'a', uuid: 'a', name: 'a.jpg', meta: { gpsLat: 48, gpsLon: 9, gpsAlt: 120 } }]
  await poses.syncExifPoses()
  expect(poses.poses[0].x).toBe(9)

  await setLaunchCrs(projects, 'EPSG:32632')

  expect(projects.currentCrs).toBe('EPSG:32632')
  expect(poses.poses).toHaveLength(1)
  expect(poses.poses[0].x).toBeCloseTo(500000, 3)
  expect(poses.poses[0]).toMatchObject({ lon: 9, lat: 48, z: 120 })
})
