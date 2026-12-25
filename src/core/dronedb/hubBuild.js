// The DroneDB build of this fork, apart from the application version (which stays
// upstream's, so upstream opens the project files). It is written into every project
// file kept in a dataset (data/dronedb.json); a build refuses a file with a higher
// number, as written by a newer version. Raise it with every DroneDB release, and never
// start again at 1 for a new WebSfM version: the comparison would let an older build in.
export const HUB_BUILD_NUMBER = 1
