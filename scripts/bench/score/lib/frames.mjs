// The frames the scorers meet: east-north-up metres about a declared origin (the truth),
// WGS 84 geodetic with ellipsoidal heights (EXIF, RTK) and the projected CRS of the
// rasters (and of what a georeferenced run exports). Heights are never converted: a height
// is the same number in the CRS and in geodetic.

import proj4 from 'proj4'
import { geodeticToEcef, makeEnuFrame } from '../../../../src/core/eval/positionCheck.js'
import { WGS84_A, WGS84_E2 } from '../../../../src/core/constants.js'

const RAD = Math.PI / 180

/** The proj4 definition of a WGS 84 UTM or geographic EPSG code; a proj4 string as is. */
export function crsDefinition(crs) {
  if (typeof crs === 'string' && crs.startsWith('+proj=')) return crs
  if (crs === 'EPSG:4326') return '+proj=longlat +datum=WGS84 +no_defs'
  const m = /^EPSG:(326|327)(\d\d)$/.exec(crs ?? '')
  if (!m) throw new Error(`unknown CRS "${crs}": give a WGS 84 UTM code or a +proj= string`)
  return `+proj=utm +zone=${Number(m[2])}${m[1] === '327' ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`
}

export function ecefToGeodetic([x, y, z]) {
  const p = Math.hypot(x, y)
  let lat = Math.atan2(z, p * (1 - WGS84_E2)),
    h = 0
  for (let i = 0; i < 8; i++) {
    const s = Math.sin(lat),
      n = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s)
    h = p / Math.cos(lat) - n
    lat = Math.atan2(z, p * (1 - (WGS84_E2 * n) / (n + h)))
  }
  return { lat: lat / RAD, lon: Math.atan2(y, x) / RAD, h }
}

/** East-north-up metres about `origin` {lat, lon, h}, to and from geodetic. */
export function enuFrame({ lat, lon, h }) {
  const toEnu = makeEnuFrame(lat, lon, h)
  const o = geodeticToEcef(lat, lon, h)
  // The columns of the ECEF → ENU rotation: where one metre along each ECEF axis goes.
  const cols = [0, 1, 2].map((k) => toEnu(o.map((v, i) => v + (i === k ? 1 : 0))))
  return {
    fromGeodetic: (g) => toEnu(geodeticToEcef(g.lat, g.lon, g.h)),
    toGeodetic: (p) => ecefToGeodetic(o.map((v, i) => v + cols[i][0] * p[0] + cols[i][1] * p[1] + cols[i][2] * p[2])),
  }
}

/** Points of the projected `crs` [E, N, h], to and from geodetic. */
export function crsFrame(crs) {
  const conv = proj4(crsDefinition(crs), crsDefinition('EPSG:4326'))
  return {
    toGeodetic: (p) => {
      const [lon, lat] = conv.forward([p[0], p[1]])
      return { lat, lon, h: p[2] }
    },
    fromGeodetic: (g) => {
      const [e, n] = conv.inverse([g.lon, g.lat])
      return [e, n, g.h]
    },
  }
}

/** A point converter from one frame to another (each from enuFrame or crsFrame). */
export const between = (from, to) => (p) => to.fromGeodetic(from.toGeodetic(p))
