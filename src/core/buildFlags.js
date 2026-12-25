// Which build of WebSfM this is. The Hub build is the one DroneDB Registry hosts below
// /websfm/: VITE_HUB_BUILD=1 (vite.config.js), for functions it must not carry, because
// its host has no weights, no example photos and a Content-Security-Policy that stops
// requests to other services. The `typeof` keeps plain Node scripts, which have no Vite
// define, importing this as the upstream build.

import { HUB_BUILD_NUMBER } from './dronedb/hubBuild.js'

/* global __HUB_BUILD__ */
export const HUB_BUILD = typeof __HUB_BUILD__ !== 'undefined' && __HUB_BUILD__

export { HUB_BUILD_NUMBER }

export const HUB_SOURCE_URL = 'https://github.com/DroneDB/websfm'

/** The version of a Hub build's release and package. */
export const hubReleaseVersion = (appVersion) => `${appVersion}-dronedb.${HUB_BUILD_NUMBER}`
