// The two frames of a synthetic survey, both in double precision. The model and the rasters
// live in a UTM zone (easting, northing, height); cameras and rays live in east-north-up
// metres about a declared origin. Heights are ellipsoidal heights as they are: the number
// in a photo's EXIF is the number in the truth, with no geoid in between.

import proj4 from 'proj4'
import { geodeticToEcef, makeEnuFrame } from '../../../../src/core/eval/positionCheck.js'

/** The proj4 definition of an `EPSG:326nn` / `EPSG:327nn` code. */
export function utmDefinition(crs) {
  const m = /^EPSG:(326|327)(\d\d)$/.exec(crs)
  if (!m) throw new Error(`not a WGS 84 UTM code: ${crs}`)
  return `+proj=utm +zone=${Number(m[2])}${m[1] === '327' ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`
}

/**
 * @param {{crs: string, origin: {e: number, n: number}}} opts  `origin` is a point of the
 *   UTM zone; the ENU origin is that place at height 0.
 */
export function makeSurveyFrame({ crs, origin }) {
  const utm = proj4(utmDefinition(crs), 'EPSG:4326')
  /** @returns {[number, number]} latitude, longitude in degrees */
  const toGeodetic = (e, n) => {
    const [lon, lat] = utm.forward([e, n])
    return [lat, lon]
  }
  const [lat, lon] = toGeodetic(origin.e, origin.n)
  const ecefToEnu = makeEnuFrame(lat, lon, 0)
  const geodeticToEnu = (la, lo, h) => ecefToEnu(geodeticToEcef(la, lo, h))
  return {
    crs,
    origin: { lat, lon, h: 0 },
    toGeodetic,
    geodeticToEnu,
    utmToEnu(e, n, h) {
      const [la, lo] = toGeodetic(e, n)
      return geodeticToEnu(la, lo, h)
    },
  }
}
