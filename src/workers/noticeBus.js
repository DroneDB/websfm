// Where a worker's 'notice' event goes on the page (computeClient.js hands every job's
// here). Its own module, so a listener does not need the client itself.
export const workerNotices = { handler: null }
