// When a run may be timed: at night, on a machine that is idle and cool. The runner waits
// for that and says why it waits; it never stops another program.

export const LIMITS = { load1: 3, psiCpuSome10: 1, cpuTempC: 60, gpuTempC: 45 }

const WHAT = {
  load1: '1-minute load',
  psiCpuSome10: 'CPU pressure (some avg10)',
  cpuTempC: 'CPU temperature',
  gpuTempC: 'GPU temperature',
}

/** The conditions a reading of the sensors does not meet. A value that cannot be read is one. */
export function unmet(reading) {
  const out = []
  for (const [key, limit] of Object.entries(LIMITS)) {
    const v = reading[key]
    if (v == null) out.push({ key, text: `${WHAT[key]} cannot be read` })
    else if (!(v < limit)) out.push({ key, text: `${WHAT[key]} ${v}, not below ${limit}` })
  }
  if (reading.gpuBusy == null) out.push({ key: 'gpuBusy', text: 'GPU use cannot be read' })
  else if (reading.gpuBusy.length) {
    const who = reading.gpuBusy.map((p) => `${p.name} (pid ${p.pid})`).join(', ')
    out.push({ key: 'gpuBusy', text: `GPU used by ${who}` })
  }
  return out
}

const atTime = (ms, hhmm, days) => {
  const [h, m] = hhmm.split(':').map(Number)
  const d = new Date(ms)
  d.setDate(d.getDate() + days)
  d.setHours(h, m, 0, 0)
  return d.getTime()
}

/** The night `now` is in, else the next one, in local time. It may pass midnight. */
export function nightWindow(now, { start, end }) {
  for (let day = -1; ; day++) {
    const startMs = atTime(now, start, day)
    let endMs = atTime(now, end, day)
    if (endMs <= startMs) endMs = atTime(now, end, day + 1)
    if (now < endMs) return { startMs, endMs }
  }
}

const REPEAT_MS = 10 * 60_000
const POLL_MS = 30_000

/**
 * Wait until a run of `runMs` may start in `night`. Returns the reading that allowed it, or
 * null when the night ends first.
 * @param {object} p
 * @param {{ now: () => number, sleep: (ms: number) => Promise<void> }} p.clock
 * @param {{ read: () => Promise<object> }} p.sensors
 */
export async function waitForQuiet({ clock, sensors, night, runMs = 0, log }) {
  let said = ''
  let saidAt = -Infinity
  const say = (key, text) => {
    if (key === said && clock.now() - saidAt < REPEAT_MS) return
    said = key
    saidAt = clock.now()
    log(`waiting: ${text}`)
  }
  const tooLate = () => clock.now() + runMs >= night.endMs
  while (!tooLate()) {
    const early = night.startMs - clock.now()
    if (early > 0) {
      say('night', `for the night, from ${new Date(night.startMs).toLocaleString()}`)
      await clock.sleep(Math.min(early, REPEAT_MS))
      continue
    }
    const reading = await sensors.read()
    const why = unmet(reading)
    if (!why.length) return tooLate() ? null : reading
    say(why.map((w) => w.key).join(), why.map((w) => w.text).join('; '))
    await clock.sleep(POLL_MS)
  }
  return null
}
