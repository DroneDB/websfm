// The numbers of the contract between WebSfM and a DroneDB Registry, which the Hub and
// the server share. They are facts of the protocol, not tuning: changing one alone breaks
// the exchange.

/** A launch record older than this is not opened: its photos may have changed since. */
export const LAUNCH_MAX_AGE_MS = 10 * 60 * 1000
/** A record dated further ahead than this was not written by this computer's clock. */
export const LAUNCH_FUTURE_TOLERANCE_MS = 60 * 1000

/** Downloads in flight at once, so one tab does not load the server. */
export const MAX_PARALLEL_DOWNLOADS = 4

/** Up to this size a file goes in one request; above it, in chunks. */
export const SINGLE_REQUEST_LIMIT = 256 * 1024 * 1024
export const CHUNK_BYTES = 64 * 1024 * 1024

/** While a task holds the dataset, a request is sent again this often, for this long. */
export const BUSY_WAIT_MS = 10 * 1000
export const BUSY_LIMIT_MS = 10 * 60 * 1000
/** The wait of a 429 that does not say how long. */
export const DEFAULT_RETRY_AFTER_MS = 10 * 1000
