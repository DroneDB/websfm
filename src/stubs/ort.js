// The Hub build has no model weights, so it carries no ONNX Runtime either. Nothing
// offers a learned function there; a project made elsewhere that asks for one is told.
const unavailable = () => Promise.reject(new Error('This build has no learned models'))

export const getOrt = unavailable
export const createSession = unavailable
export const tensor = unavailable
export const resolveBackend = () => Promise.resolve('wasm')
