// What this worker's WebGPU device can take: its limits, and the GPU memory, measured
// once for a computer (stores/gpuStep.js).

import { ensureDevice } from '../gpu/device.js'
import { adapterFields } from '../gpu/softwareAdapter.js'
import { probeVram } from '../gpu/vramProbe.js'

export function makeGpuOps() {
  // → null without a GPU, else { vendor, architecture, engine, bufferBytes, bindingBytes,
  // maxBufferBytes }: the device's limits and, past any artificial one, the adapter's
  // largest buffer. `engine`: the build of the workers.
  // `again`: of a run that lost a device (gpu/device.js).
  async function gpuDescribe([{ again = false } = {}] = []) {
    const state = await ensureDevice({ again })
    if (!state) return { result: null }
    const { vendor, architecture } = adapterFields(state.info)
    const { maxBufferSize, maxStorageBufferBindingSize } = state.device.limits
    return {
      result: {
        vendor,
        architecture,
        engine: globalThis.location?.pathname ?? '',
        bufferBytes: maxBufferSize,
        bindingBytes: maxStorageBufferBindingSize,
        maxBufferBytes: state.adapter?.limits?.maxBufferSize ?? maxBufferSize,
      },
    }
  }

  async function gpuProbeVram([limits]) {
    const state = await ensureDevice()
    return { result: state ? await probeVram(state.device, limits) : null }
  }

  return { gpuDescribe, gpuProbeVram }
}
