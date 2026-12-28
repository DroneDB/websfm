// Compute worker: runs the heavy wasm (SIFT detection, descriptor matching,
// geometric verification) off the main thread so the UI stays responsive while
// a batch runs. Driven by computeClient.js via a tiny request/response protocol:
//   in:  { id, op, args, stoppable? }, { stop: id } (gives a stoppable job up)
//   out: { id, ok: true, result } | { id, ok: false, error }
// ArrayBuffers in the result are transferred (see each op's `transfer`).
//
// The op handlers live in ./ops/<domain>.js, each a factory returning
// { opName: handler }; this file keeps the message loop and the merged op registry, and
// injects the OffscreenCanvas pixel decoder (./rasterize.js) into the ops that read
// photos. Matching reuses the pure (DOM-free) core modules unchanged;
// SIFT needs pixel rasterisation, which on a worker uses OffscreenCanvas +
// createImageBitmap instead of the DOM <canvas>/<img> path — hence rasterize.js.

import { installBrowserCoreIo } from '../utils/installCoreIo.js'
import { transferList } from '../core/bigArray.js'
import { makeDetectOps } from './ops/detect.js'
import { makeGpuOps } from './ops/gpu.js'
import { makeMatchOps } from './ops/match.js'
import { makeSfmOps } from './ops/sfm.js'
import { makeDenseOps } from './ops/dense.js'
import { makeProductsOps } from './ops/products.js'
import { makeMeshOps } from './ops/mesh.js'
import { makeTextureOps } from './ops/texture.js'
import { makeCloudOps } from './ops/cloud.js'
import { makeTiffOps } from './ops/tiff.js'
import { makeSegmentOps } from './ops/segment.js'
import { makeOcrOps } from './ops/ocr.js'
import { makeMaskOps } from './ops/mask.js'
import { makeIoOps } from './ops/io.js'
import { makeReferenceGcpOps } from './ops/referenceGcps.js'
import { makeUndistortOps } from './ops/undistort.js'
import { makeLazCodec } from './ops/laz.js'
import { makeExportOps } from './ops/export.js'
import { makeLodOps } from './ops/lod.js'
import { makeTiles3dOps } from './ops/tiles3d.js'
import { makeWebTilesOps } from './ops/webTiles.js'
import { makeReflectanceOps } from './ops/reflectance.js'
import { meterWasmMemory } from './wasmMeter.js'
import { setDeviceCaps } from './gpu/device.js'
import { rasterize } from './rasterize.js'

// What this worker's WebAssembly memories take, told with every answer (computeClient.js).
const wasmMeter = meterWasmMemory()

// Whether this worker has asked for a GPU device, for a kernel of the engine or a model
// session (both ask the adapter for it): told with every answer (computeClient.js).
let holdsGpu = false
if (typeof GPUAdapter !== 'undefined') {
  const { requestDevice } = GPUAdapter.prototype
  GPUAdapter.prototype.requestDevice = function (...args) {
    holdsGpu = true
    return requestDevice.apply(this, args)
  }
}

// The network and app storage for the core modules that need them (core/coreIo.js).
installBrowserCoreIo()

// Merge every domain's op registry. rasterize is the only worker-local helper the
// ops need; the rest of each domain's helpers live in its own module.
// One LAZ codec instance, shared by the import parser and the cloud export op.
const lazCodec = makeLazCodec()

const ops = {
  ...makeDetectOps({ rasterize }),
  ...makeGpuOps(),
  ...makeMatchOps({ rasterize }),
  ...makeSfmOps(),
  ...makeDenseOps({ rasterize }),
  ...makeProductsOps({ rasterize }),
  ...makeMeshOps(),
  ...makeTextureOps({ rasterize }),
  ...makeCloudOps(),
  ...makeTiffOps(),
  ...makeSegmentOps({ rasterize }),
  ...makeOcrOps({ rasterize }),
  ...makeMaskOps({ rasterize }),
  ...makeIoOps({ lazCodec }),
  ...makeReferenceGcpOps({ rasterize }),
  ...makeExportOps({ lazCodec }),
  ...makeUndistortOps({ rasterize }),
  ...makeLodOps({ lazCodec }),
  ...makeTiles3dOps({ lazCodec }),
  ...makeWebTilesOps(),
  ...makeReflectanceOps(),
}

// A job that could not be deserialized has no readable id: say so, and the client fails
// this worker's jobs instead of leaving one waiting forever (computeClient.js).
self.onmessageerror = () => self.postMessage({ messageError: true })

// The stoppable jobs going on, id → AbortController. Such an op gets its `signal`, looks at
// it between its parts, and rejects once its files are closed: its answer is the event the
// page waits for.
const stoppable = new Map()

self.onmessage = async (e) => {
  if (e.data.stop) return void stoppable.get(e.data.stop)?.abort()
  const { id, op, args, gpuCaps } = e.data
  if (gpuCaps !== undefined) setDeviceCaps(gpuCaps)
  const handler = ops[op]
  if (!handler) {
    self.postMessage({ id, ok: false, error: `Unknown op: ${op}` })
    return
  }
  // Intermediate events for streaming ops, tagged with the request id. `transfer`
  // hands buffers over without a copy (Stage A streams each finished depth map); a
  // shared one (core/bigArray.js) is left out of the list, as it crosses uncopied anyway.
  const emit = (ev, evArgs, transfer) => self.postMessage({ id, ev, args: evArgs }, transferList(transfer))
  if (e.data.stoppable) stoppable.set(id, new AbortController())
  const signal = stoppable.get(id)?.signal
  try {
    const started = performance.now()
    const { result, transfer } = await handler(args, { emit, heapElsewhere: wasmMeter.elsewhere, signal })
    self.postMessage(
      {
        id,
        ok: true,
        result,
        workerMs: performance.now() - started,
        wasmBytes: wasmMeter.takePeak(),
        gpu: holdsGpu,
      },
      transferList(transfer),
    )
  } catch (err) {
    // A WebAssembly trap (a Rust panic: the crates build with panic = "abort") leaves the
    // instance undefined (stack pointer not restored, borrows held), so the pool must not
    // send this worker anything more: `fatal` has it replaced (computeClient.js).
    // The error names the operation, and the console keeps the stack (the WASM function):
    // a bare "memory access out of bounds" from a job nobody awaited said neither.
    const fatal = err instanceof WebAssembly.RuntimeError
    const message = err?.message ?? String(err)
    if (fatal) console.error(`WebAssembly trap in ${op}:`, err?.stack ?? message)
    // A userError carries its message (err.msg): the client renders it (computeClient.js).
    // A `code` tells the caller which failure it was.
    self.postMessage({
      id,
      ok: false,
      error: fatal ? `${message} (WebAssembly trap in ${op})` : message,
      errorMsg: err?.msg ?? null,
      errorCode: err?.code ?? null,
      wasmBytes: wasmMeter.takePeak(),
      gpu: holdsGpu,
      fatal,
    })
  } finally {
    stoppable.delete(id)
  }
}

// The module loaded: from here on an error of this worker is a crash, not a missing or
// broken script (computeClient.js onWorkerLoadError, which reloads the tab for that).
self.postMessage({ ready: true })
