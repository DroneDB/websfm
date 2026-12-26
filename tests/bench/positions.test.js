import { expect, it } from 'vitest'
import { positionsInSolve } from './positions.js'

const exif = { source: 'exif', enabled: true }
const file = { enabled: true }
const off = (p) => ({ ...p, enabled: false })

it.each([
  ['the photos and a file', [exif, exif, file], true, [true, 3, 'EXIF 2 + reference file 1']],
  ['one source', [exif, off(file)], true, [true, 1, 'EXIF']],
  ['positions kept out', [off(exif), off(file)], false, [false, 0, 'none']],
  // The setting alone does not say that there were any.
  ['no positions', [], true, [true, 0, 'none']],
])('positions in the solve: %s', (_, poses, setting, [posePriors, posePriorsCount, label]) => {
  const told = positionsInSolve(poses, setting)
  expect(told).toEqual({ posePriors, posePriorsCount, positionsInSolve: label })
})

it('keeps what it said when the positions are turned on afterwards', () => {
  const poses = [off(exif)]
  const told = positionsInSolve(poses, false)
  poses[0].enabled = true
  expect(told).toEqual({ posePriors: false, posePriorsCount: 0, positionsInSolve: 'none' })
})
