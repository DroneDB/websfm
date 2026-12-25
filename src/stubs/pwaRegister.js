// The Hub build registers no service worker: the Registry serving it decides the version.
export const registerSW = () => () => Promise.resolve()
