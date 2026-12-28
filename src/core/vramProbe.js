// How much GPU memory a program may hold before the card is full: taken a piece at a
// time, with the speed of copies from all that is held measured after each. Past the
// card's memory, Windows gives no error and moves it to shared memory, where the copies
// are much slower; elsewhere the piece is refused. Pure: workers/gpu/vramProbe.js holds
// the pieces.

const UNKNOWN = { usableBytes: null, atLeast: false }
// Rounds at the start until one is no faster than the best before it by this share.
const WARM_GAIN = 0.1

/**
 * @param {object} a
 * @param {() => Promise<boolean>} a.add  take one more piece; false: none to be had
 * @param {() => Promise<void>} a.drop  give the last piece back
 * @param {() => Promise<number>} a.speed  bytes a second of copies from every piece held
 * @param {number} a.pieceBytes
 * @param {number} a.ceilingBytes  no more than this is taken
 * @param {number} a.limitMs  no piece is taken after this long
 * @param {number} [a.stopShare]  stop when the speed is under this share of the best so far
 * @returns {Promise<{usableBytes: number|null, atLeast: boolean}>} the pieces held before
 *   the speed fell or one was refused; `atLeast`: neither happened, so there may be more.
 *   Null where that says nothing of the card: it ended at the first piece, or the copies
 *   were as slow without the last one, so that something else kept the GPU busy. A piece
 *   counts as past the card only when the copies are slow with it, fast without it and slow
 *   with it again: work of another program can end between two of these
 */
export async function walkVram({
  add,
  drop,
  speed,
  pieceBytes,
  ceilingBytes,
  limitMs,
  stopShare = 0.5,
  now = Date.now,
}) {
  const from = now()
  const inTime = () => now() - from < limitMs
  // The best speed so far: the clocks of an idle GPU rise while it works.
  let best = 0
  const warmUp = async () => {
    for (let faster = true; faster && inTime();) {
      const bps = await speed()
      faster = bps > (1 + WARM_GAIN) * best
      best = Math.max(best, bps)
    }
  }
  const isSlow = async () => {
    const bps = await speed()
    best = Math.max(best, bps)
    return bps < stopShare * best
  }
  // Another program's work on the GPU also slows one measurement: ask once more.
  const staysSlow = async () => (await isSlow()) && (await isSlow())

  let held = 0,
    full = false
  while (!full && (held + 1) * pieceBytes <= ceilingBytes && inTime()) {
    if (!(await add())) full = true
    else if (!held) {
      await warmUp()
      held++
    } else if (await staysSlow()) {
      await drop()
      if (await staysSlow()) return UNKNOWN
      full = !(await add()) || (await staysSlow())
      if (!full) held++
    } else held++
  }
  return held > 1 ? { usableBytes: held * pieceBytes, atLeast: !full } : UNKNOWN
}
