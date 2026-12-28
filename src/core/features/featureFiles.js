// Which files hold a photo's features (keypoints, colours, descriptors). Each detection
// writes files of its own, named by the photo and the detection's ID (`featuresId`), and the
// photo's record names the detection: a record that is on disk says at one moment of all of
// them that they are the photo's, and files of two detections never stand side by side. The
// matches say of which detections they number the keypoints. A record without an ID has its
// features under the photo's name alone, as from before there were IDs.

/** The name of a photo's feature files, without their endings. `photo`: a record. */
export const featureStem = ({ uuid, featuresId }) => (featuresId ? `${uuid}.${featuresId}` : uuid)

/** The photo of a feature file's name. */
export const photoOfStem = (stem) => stem.split('.')[0]

/** The ID of a new detection. */
export const newFeaturesId = () => crypto.randomUUID().slice(0, 8)

/** What a record says of the photo's features. */
const FEATURE_FIELDS = [
  'kpStatus',
  'kpCount',
  'kpMs',
  'detector',
  'descDim',
  'descNorm',
  'detectScale',
  'detectSettings',
  'featuresId',
]
export const featureRecord = (photo) => Object.fromEntries(FEATURE_FIELDS.map((k) => [k, photo[k]]))
