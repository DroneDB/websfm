// The DroneDB build of this fork, apart from the application version (which stays
// upstream's, so upstream opens the project files). It is written into every project
// file kept in a dataset (data/dronedb.json); a build refuses a file with a higher
// number, as written by a newer version. Raise it when such a file holds something an
// older build would lose.
export const HUB_BUILD_NUMBER = 1
