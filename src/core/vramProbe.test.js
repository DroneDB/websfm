import { describe, it, expect } from 'vitest'
import { walkVram } from './vramProbe.js'

// A card of `card` pieces: `past` is the speed with more held (null: the piece is refused).
// `speeds`: what the first measurements read in place of the card's own 100.
async function walk({ card, past = null, ceiling = 8, speeds = [], slow = [], busyFrom = Infinity, msPerPiece = 0 }) {
  let held = 0,
    asked = 0,
    at = 0
  const { usableBytes, atLeast } = await walkVram({
    add: async () => {
      at += msPerPiece
      if (past == null && held === card) return false
      held++
      return true
    },
    drop: async () => void held--,
    speed: async () => {
      const n = ++asked
      if (n > busyFrom || slow.includes(n)) return 10
      return speeds[n - 1] ?? (held > card ? past : 100)
    },
    pieceBytes: 1,
    ceilingBytes: ceiling,
    limitMs: 1000,
    now: () => at,
  })
  return [usableBytes, atLeast]
}

describe('walkVram', () => {
  it.each([
    ['stops before the piece that makes the copies slower than half', { card: 3, past: 40 }, 3, false],
    ['goes on where they are only a little slower', { card: 3, past: 60 }, 8, true],
    ['stops at a piece that is refused', { card: 5 }, 5, false],
    ['says that there may be more at the ceiling', { card: 100 }, 8, true],
    ['and at the time limit', { card: 100, msPerPiece: 400 }, 3, true],
    ['asks once more after one slow measurement', { card: 100, slow: [4] }, 8, true],
    // Another program's work under both measurements, over before the last piece is given back.
    ['takes the piece again before it calls the card full', { card: 100, slow: [4, 5] }, 8, true],
    // The clocks of an idle GPU: as slow at first as the memory past the card.
    ['compares with the best speed so far, not with the first', { card: 3, past: 40, speeds: [40, 80] }, 3, false],
    ['also where the clocks rise after the start', { card: 5, past: 40, speeds: [40, 40, 60] }, 5, false],
    ['says nothing of a GPU that gets busy: as slow without the last piece', { card: 100, busyFrom: 4 }, null, false],
    ['nor where it ends at the first piece', { card: 1, past: 40 }, null, false],
    ['nor where none is to be had', { card: 0 }, null, false],
  ])('%s', async (_, card, usable, atLeast) => {
    expect(await walk(card)).toEqual([usable, atLeast])
  })
})
