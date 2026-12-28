// How much GPU memory a program may hold before the card is full: taken a piece at a
// time, with the speed of copies from all that is held measured after each. Past the
// card's memory, Windows gives no error and moves it to shared memory, where the copies
// are much slower; elsewhere the piece is refused. Pure: workers/gpu/vramProbe.js holds
// the pieces.

/**
 * @param {object} a
 * @param {() => Promise<boolean>} a.add  take one more piece; false: none to be had
 * @param {() => Promise<number>} a.speed  bytes a second of copies from every piece held
 * @param {number} a.pieceBytes
 * @param {number} a.ceilingBytes  no more than this is taken
 * @param {number} a.limitMs  no piece is taken after this long
 * @param {number} [a.stopShare]  stop when the speed is under this share of the first piece's
 * @returns {Promise<{usableBytes: number|null, copyBps: number|null}>} the pieces held
 *   before the speed fell, and the speed with one piece; null: not even one was to be had
 */
export async function walkVram({ add, speed, pieceBytes, ceilingBytes, limitMs, stopShare = 0.5, now = Date.now }) {
  const from = now()
  let held = 0,
    first = null
  while ((held + 1) * pieceBytes <= ceilingBytes && now() - from < limitMs) {
    if (!(await add())) break
    let bps = await speed()
    // Another program's work on the GPU also slows one measurement: ask once more.
    if (first != null && bps < stopShare * first) bps = await speed()
    if (first == null) first = bps
    else if (bps < stopShare * first) break
    held++
  }
  return { usableBytes: held ? held * pieceBytes : null, copyBps: first }
}
