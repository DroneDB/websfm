// Whether a worker has asked for a GPU device, for a kernel of the engine or a model
// session: both ask the adapter for it. → a function that says so, true from the first
// request on, also where the request is refused.
export function watchDeviceRequests(Adapter = globalThis.GPUAdapter) {
  let asked = false
  if (Adapter) {
    const { requestDevice } = Adapter.prototype
    Adapter.prototype.requestDevice = function (...args) {
      asked = true
      return requestDevice.apply(this, args)
    }
  }
  return () => asked
}
