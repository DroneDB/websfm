import { describe, it, expect } from 'vitest'
import { walkVram } from './vramProbe.js'

// A card of `card` pieces: `past` is the speed with more held (null: the piece is refused).
async function walk({ card, past = null, ceiling = 8, slow = [], msPerPiece = 0 }) {
  let held = 0,
    asked = 0,
    at = 0
  const res = await walkVram({
    add: async () => {
      at += msPerPiece
      if (past == null && held === card) return false
      held++
      return true
    },
    speed: async () => (slow.includes(++asked) ? 10 : held > card ? past : 100),
    pieceBytes: 1,
    ceilingBytes: ceiling,
    limitMs: 1000,
    now: () => at,
  })
  return res.usableBytes
}

describe('walkVram', () => {
  it.each([
    ['stops before the piece that makes the copies slower than half', { card: 3, past: 40 }, 3],
    ['goes on where they are only a little slower', { card: 3, past: 60 }, 8],
    ['stops at a piece that is refused', { card: 5 }, 5],
    ['takes no more than the ceiling', { card: 100 }, 8],
    ['asks once more after one slow measurement', { card: 100, slow: [3] }, 8],
    ['takes no piece after the time limit', { card: 100, msPerPiece: 400 }, 3],
    ['gives none where the first piece is refused', { card: 0 }, null],
  ])('%s', async (_, card, expected) => {
    expect(await walk(card)).toBe(expected)
  })
})
