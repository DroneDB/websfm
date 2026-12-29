// When a computer that belongs to others is not free for a run. What cannot be read counts as
// not free: a limit that nobody watches is none.

// The sampler writes a line every half second; older than this, nobody reads the temperature.
const SILENT_MS = 10_000

/** The warmest of the processor and the GPU, or null when the processor's cannot be read. */
const warmest = (readings) =>
  readings?.cpuTempC == null ? null : Math.max(readings.cpuTempC, readings.gpuTempC ?? -Infinity)

/**
 * Why no run may begin, or null.
 * @param {object} o
 * @param {number | null} o.startBelowC
 * @param {{ cpuTempC: number | null, gpuTempC: number | null } | null} o.readings
 * @param {string[]} o.work what of the owner's goes on
 */
export function notNow({ startBelowC, readings, work }) {
  if (work.length) return `the owner's work goes on (${work.join(', ')})`
  if (!startBelowC) return null
  const now = warmest(readings)
  if (now === null) return 'the temperature cannot be read'
  return now < startBelowC ? null : `the computer is at ${now.toFixed(0)} °C: a run begins below ${startBelowC}`
}

/**
 * Why a run must end for the temperature, or null.
 * @param {object} o
 * @param {number} o.endAboveC
 * @param {{ t: number, cpuTempC: number | null, gpuTempC: number | null } | null} o.sample the sampler's last line
 * @param {number} o.sinceMs when the run began
 * @param {number} o.now
 */
export function tooWarm({ endAboveC, sample, sinceMs, now }) {
  if (now - (sample?.t ?? sinceMs) > SILENT_MS) return 'the temperature is not read any more'
  if (!sample) return null
  const degrees = warmest(sample)
  if (degrees === null) return 'the temperature cannot be read'
  return degrees > endAboveC ? `the computer is at ${degrees.toFixed(0)} °C, more than ${endAboveC}` : null
}
