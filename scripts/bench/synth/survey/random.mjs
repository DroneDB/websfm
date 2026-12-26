// Seeded numbers that depend only on a seed and a counter, so a pixel's noise is the same
// whichever worker draws it and in whatever order.

/** A 32-bit seed from a text (FNV-1a). */
export function seedOf(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}

// A bijection of the 32-bit numbers that looks random (the finaliser of splitmix32).
function hash(z) {
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad)
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97)
  return z ^ (z >>> 15)
}

// A standard normal number from two hashes (Box–Muller).
function normalOf(a, b) {
  const u = ((a >>> 0) + 0.5) / 4294967296,
    v = ((b >>> 0) + 0.5) / 4294967296
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/**
 * A standard normal number from a seed and a counter, for the few numbers of a station (its
 * place, attitude and measured positions). All seeds walk one sequence, each from its own
 * start, so two long runs can overlap: the noise of a photo is `pixelNormalAt`. The flights
 * depend on this one: a change to it moves every camera.
 */
export function normalAt(seed, counter) {
  const at = (k) => hash((seed + Math.imul(k + 1, 0x9e3779b9)) | 0)
  return normalOf(at(2 * counter), at(2 * counter + 1))
}

/**
 * A standard normal number from a seed and a counter, for the millions of values of a
 * photo. The counter is hashed before it meets the seed, so no seed's numbers are another's
 * shifted.
 */
export function pixelNormalAt(seed, counter) {
  return normalOf(hash(hash(2 * counter) ^ seed), hash(hash(2 * counter + 1) ^ seed))
}
