// The files whose access handle is being opened. createSyncAccessHandle() does not keep the
// file handle it is called on: when that is collected before the browser has answered, Chrome
// never settles the promise, and the step waits for ever with no error (seen in Chrome 159).
// A local variable does not hold it either: optimised code lets go of one that is not read
// again, and the build folds one used once into the call.
const opening = new Set()

/** In a worker: `file.createSyncAccessHandle()`, which always answers. */
export async function openSyncAccess(file) {
  opening.add(file)
  try {
    // eslint-disable-next-line no-restricted-properties -- the one place that may
    return await file.createSyncAccessHandle()
  } finally {
    opening.delete(file)
  }
}
