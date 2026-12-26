import { expect, it } from 'vitest'
import { positionsInSolve, solveRecord, UNKNOWN_POSITIONS } from './positions.js'

const images = [{ id: 1 }]
const exif = { source: 'exif', enabled: true, imageId: 1, x: 1, y: 2, z: 3 }
const file = { ...exif, source: undefined }
const off = (p) => ({ ...p, enabled: false })

it.each([
  ['the photos and a file', [exif, exif, file], true, [true, 3, 'EXIF 2 + reference file 1']],
  ['one source', [exif, off(file)], true, [true, 1, 'EXIF']],
  [
    'photos that are not in the project',
    [exif, { ...file, imageId: 2 }, { ...file, imageId: null }],
    true,
    [true, 1, 'EXIF'],
  ],
  ['a position without its height', [{ ...exif, z: null }], true, [true, 0, 'none']],
  ['positions kept out', [off(exif), off(file)], false, [false, 0, 'none']],
  // The setting alone does not say that there were any.
  ['no positions', [], true, [true, 0, 'none']],
])('positions in the solve: %s', (_, poses, setting, [posePriors, posePriorsCount, label]) => {
  const told = positionsInSolve(poses, images, setting)
  expect(told).toEqual({ posePriors, posePriorsCount, positionsInSolve: label })
})

it('keeps what it said when the positions are turned on afterwards', () => {
  const poses = [off(exif)]
  const told = positionsInSolve(poses, images, false)
  poses[0].enabled = true
  expect(told).toEqual({ posePriors: false, posePriorsCount: 0, positionsInSolve: 'none' })
})

const [held, free, empty] = [
  [[exif], true],
  [[off(exif)], false],
  [[], true],
].map(([poses, setting]) => positionsInSolve(poses, images, setting))

it.each([
  ['a first model', null, 'm1', null, free, free],
  ['a new model', 'm1', 'm2', { model: 'm1', positions: held }, free, free],
  ['a model extended with the same setting', 'm1', 'm1', { model: 'm1', positions: held }, held, held],
  ['a model extended with another setting', 'm1', 'm1', { model: 'm1', positions: held }, free, UNKNOWN_POSITIONS],
  [
    'a model extended once there were positions',
    'm1',
    'm1',
    { model: 'm1', positions: empty },
    held,
    UNKNOWN_POSITIONS,
  ],
  ['a model this run did not make', 'm1', 'm1', null, free, UNKNOWN_POSITIONS],
  ['a model changed since', 'm2', 'm2', { model: 'm1', positions: free }, free, UNKNOWN_POSITIONS],
  ['a model unknown already', 'm1', 'm1', { model: 'm1', positions: UNKNOWN_POSITIONS }, free, UNKNOWN_POSITIONS],
])('remembers the positions of %s', (_, before, after, earlier, positions, told) => {
  expect(solveRecord({ before, after, earlier, positions })).toEqual({ model: after, positions: told })
})
