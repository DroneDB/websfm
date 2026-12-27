// The machine profile (core/machineProfile.js) in this browser's storage. It stays there:
// nothing sends it anywhere.

import { readProfile, withRates } from '../core/machineProfile.js'
import { prefGet, prefRemove, prefSet } from '../utils/localPrefs.js'

const PROFILE_KEY = 'websfm.compute.machineProfile'

/** The kept profile when it is one for `key`, else null. One that cannot be read goes. */
export function loadProfile(key) {
  const { profile, broken } = readProfile(prefGet(PROFILE_KEY), key)
  if (broken) prefRemove(PROFILE_KEY)
  return profile
}

/** Keep the measured rates of `step` under `key`. → the profile with them. */
export function saveRates(key, step, rates) {
  const profile = withRates(loadProfile(key), key, step, rates, new Date().toISOString())
  prefSet(PROFILE_KEY, JSON.stringify(profile))
  return profile
}
