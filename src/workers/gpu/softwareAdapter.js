// Recognises a WebGPU adapter that renders in software, from what `adapter.info` says:
// Chrome's SwiftShader, Mesa's llvmpipe / lavapipe / softpipe and Microsoft's WARP
// ("Microsoft Basic Render Driver"). Such an adapter answers like a GPU and runs on the
// processor. Pure (no `navigator`), so plain Node can load it too.

const SOFTWARE = [/swiftshader/i, /llvmpipe/i, /lavapipe/i, /softpipe/i, /microsoft basic render/i, /\bwarp\b/i]
// GPUAdapterInfo's text fields. Its getters sit on the prototype, so they are named here;
// whatever else a browser adds is picked up by the `for in` below.
const FIELDS = ['vendor', 'architecture', 'device', 'description', 'driver']

/** The adapter's non-empty text fields as a plain object (it crosses postMessage). */
export function adapterFields(info) {
  const out = {}
  const keys = new Set(FIELDS)
  for (const k in info ?? {}) keys.add(k)
  for (const k of keys) if (typeof info?.[k] === 'string' && info[k]) out[k] = info[k]
  return out
}

/** Whether any field of `adapter.info` names a software renderer. */
export function isSoftwareAdapter(info) {
  return Object.values(adapterFields(info)).some((v) => SOFTWARE.some((re) => re.test(v)))
}

/**
 * Whether a GPUAdapter runs on the processor: the browser's own flag
 * (`info.isFallbackAdapter`, on the adapter itself in older browsers) or a name above.
 */
export function isSoftwareRenderer(adapter) {
  return !!(adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter || isSoftwareAdapter(adapter.info))
}
