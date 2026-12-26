// Seeded numbers that depend only on a seed and a counter, so a pixel's noise is the same
// whichever worker draws it and in whatever order.

/** A 32-bit seed from a text (FNV-1a). */
export function seedOf(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}

// A uniform number in (0, 1) from a seed and a counter (the finaliser of splitmix32).
export function uniformAt(seed, counter) {
  let z = (seed + Math.imul(counter + 1, 0x9e3779b9)) | 0
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad)
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97)
  z ^= z >>> 15
  return ((z >>> 0) + 0.5) / 4294967296
}

/** A standard normal number from a seed and a counter (Box–Muller). */
export function normalAt(seed, counter) {
  const u = uniformAt(seed, 2 * counter)
  const v = uniformAt(seed, 2 * counter + 1)
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}
