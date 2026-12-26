// Probes what this browser offers, for core/browserSupport.js. Once per page: the
// answers do not change while it is open. The GPU's is the exception (hasWebGpu).
import { bigArrayCaps } from '../core/bigArray.js'
import { folderStorageSupported } from '../core/io/folderProject.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'

// The smallest module with a SIMD instruction: a function returning v128.const 0.
const SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03, 0x02, 0x01, 0x00,
  0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x0b,
])

export function wasmSimdSupported() {
  try {
    return WebAssembly.validate(SIMD_PROBE)
  } catch {
    return false
  }
}

async function hasStorage() {
  try {
    await navigator.storage.getDirectory()
    return true
  } catch {
    return false
  }
}

// Whether WebGPU gives a GPU to compute on (a software adapter is none). A found one is
// kept; "none" is asked again as workers/gpu/deviceAdapter.js allows.
let gpu = false
export async function hasWebGpu() {
  gpu ||= !!(await requestGpuAdapter())
  return gpu
}

// The probe's context is released at once: a page holds only a few live WebGL contexts,
// and the 3D view and image tabs need them.
function hasWebGl2() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return !!gl
  } catch {
    return false
  }
}

let probe = null

/** @returns {Promise<object>} the caps core/browserSupport.js reads */
export async function browserCaps() {
  probe ??= (async () => {
    const mem = bigArrayCaps()
    const deviceMemoryGB = Number(navigator.deviceMemory)
    return {
      storage: await hasStorage(),
      webgl2: hasWebGl2(),
      isolated: globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined',
      sharedMemory: mem.shared,
      simd: wasmSimdSupported(),
      memory64: mem.memory64,
      folderAccess: folderStorageSupported(),
      savePicker: typeof window.showSaveFilePicker === 'function',
      deviceMemoryGB: Number.isFinite(deviceMemoryGB) && deviceMemoryGB > 0 ? deviceMemoryGB : null,
    }
  })()
  const [caps, webgpu] = await Promise.all([probe, hasWebGpu()])
  return { ...caps, webgpu }
}
