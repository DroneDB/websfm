// A survey flight: a nadir grid flown in alternating directions, then obliques from the
// four sides of the grid looking inwards, each photo with a small seeded error of place
// and attitude. Positions are UTM, the height ellipsoidal.

import { normalAt, seedOf } from './random.mjs'

const RAD = Math.PI / 180

/**
 * @param {string} name  of the survey: the seed of the jitter
 * @param {object} flight  centre {e, n}; heading (degrees clockwise from north of the
 *   lines); lines, perLine, lineSpacing, photoSpacing (metres); obliquesPerSide,
 *   obliqueTilt; jitter {horizontal, vertical, tilt, yaw} (standard deviations)
 * @param {number} altitude  height of the flight
 * @returns {{ name: string, e: number, n: number, h: number, yaw: number, tilt: number, roll: number }[]}
 */
export function planFlight(name, flight, altitude) {
  const { centre, heading = 0, lines, perLine, lineSpacing, photoSpacing, obliquesPerSide, obliqueTilt } = flight
  const { horizontal, vertical, tilt: tiltSigma, yaw: yawSigma } = flight.jitter
  const halfAcross = ((lines - 1) / 2) * lineSpacing,
    halfAlong = ((perLine - 1) / 2) * photoSpacing
  // [across, along] in the grid's own axes; yaw relative to its lines.
  const stations = []
  for (let line = 0; line < lines; line++)
    for (let k = 0; k < perLine; k++) {
      const back = line % 2 === 1
      const along = -halfAlong + (back ? perLine - 1 - k : k) * photoSpacing
      stations.push({ across: -halfAcross + line * lineSpacing, along, yaw: back ? 180 : 0, tilt: 0 })
    }
  const sides = [
    { yaw: 90, at: (f) => [-halfAcross, f * halfAlong] },
    { yaw: 180, at: (f) => [f * halfAcross, halfAlong] },
    { yaw: 270, at: (f) => [halfAcross, -f * halfAlong] },
    { yaw: 0, at: (f) => [-f * halfAcross, -halfAlong] },
  ]
  for (const side of sides)
    for (let k = 0; k < obliquesPerSide; k++) {
      const [across, along] = side.at((2 * (k + 0.5)) / obliquesPerSide - 1)
      stations.push({ across, along, yaw: side.yaw, tilt: obliqueTilt })
    }
  const sh = Math.sin(heading * RAD),
    ch = Math.cos(heading * RAD)
  return stations.map((s, i) => {
    const photo = `syn_${String(i + 1).padStart(4, '0')}.jpg`
    const seed = seedOf(`${name}/${photo}/flight`)
    const jitter = (k, sigma) => sigma * normalAt(seed, k)
    return {
      name: photo,
      e: centre.e + s.across * ch + s.along * sh + jitter(0, horizontal),
      n: centre.n - s.across * sh + s.along * ch + jitter(1, horizontal),
      h: altitude + jitter(2, vertical),
      yaw: s.yaw + heading + jitter(3, yawSigma),
      tilt: s.tilt + jitter(4, tiltSigma),
      roll: jitter(5, tiltSigma),
    }
  })
}
