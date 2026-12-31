// What the Hub has to agree with for a launch, packed beside the application for its tests
// (scripts/hub/launch-contract.mjs): the reader of the launch record, and how many features
// a project takes. The Hub keeps the results of the latter as numbers of its own.
import { DETECT_SIFT_DEFAULTS } from '../defaults.user.js'
import { FEATURE_FORECAST, mostKeypoints } from '../sfm/featureForecast.js'

export { parseLaunchRecord } from './launchRecord.js'

/** The keypoints a photo is forecast to have at the default settings. */
export const KEYPOINTS_PER_PHOTO = DETECT_SIFT_DEFAULTS.maxKeypoints * FEATURE_FORECAST.capShare

/** The most keypoints of a project that starts with a tab budget of `memBudgetGb`. `knowsHeap`:
 *  false for a browser that does not tell its heap (Firefox, Safari), where they are fewer. */
export const mostKeypointsFor = (memBudgetGb, { knowsHeap = true } = {}) =>
  mostKeypoints({ memBudgetGb, perPhoto: KEYPOINTS_PER_PHOTO, knowsHeap })
