import { describe, it, expect } from 'vitest'
import { cleanFolder, isPublishFolder, probedFiles, replacingLeavesSidecar, variantFile } from './publishRules.js'

const MESH = ['websfm_model/model.geo.json', 'websfm_model/model.obj']
const LOCAL_MESH = ['websfm_model/model.obj']

describe('publish folder', () => {
  it.each([
    ['/results/july/', 'results/july', true],
    ['results/../secret', 'results/../secret', false],
    ['results//july', 'results//july', false],
    ['  ', '', false],
  ])('reads "%s" as "%s", valid: %s', (typed, folder, valid) => {
    expect(cleanFolder(typed)).toBe(folder)
    expect(isPublishFolder(folder)).toBe(valid)
  })
})

describe('new names', () => {
  it.each([
    ['dsm.tif', 0, 'dsm.tif'],
    ['dsm.tif', 2, 'dsm_2.tif'],
    ['gcp_list.txt', 3, 'gcp_list_3.txt'],
    ['websfm_model/model.obj', 2, 'mesh_2/websfm_model/model.obj'],
  ])('%s under name %i is %s', (file, n, expected) => {
    expect(variantFile(file, n)).toBe(expected)
  })

  it('looks for the sidecar of an older mesh, which a mesh without one cannot replace', () => {
    expect(probedFiles(MESH)).toEqual(MESH)
    expect(probedFiles(LOCAL_MESH)).toContain('websfm_model/model.geo.json')
    expect(probedFiles(['dsm.tif'])).toEqual(['dsm.tif'])
    expect(replacingLeavesSidecar(LOCAL_MESH, ['websfm_model/model.geo.json'])).toBe(true)
    expect(replacingLeavesSidecar(MESH, ['websfm_model/model.geo.json'])).toBe(false)
  })
})
