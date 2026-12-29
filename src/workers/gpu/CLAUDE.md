# Notes for agents: WebGPU kernels

Read [README.md](README.md) ▸ *Invariants* before touching the maths.

- PatchMatch exists twice, in WGSL here and in Rust (`crates/reconstruction`, `mvs.rs`).
  A change to one is a change to both; `tests/bench/patchmatchCases.js` holds both to
  the same accuracy.
- The app takes a software adapter (SwiftShader) for no GPU, so on a machine without a GPU
  the Playwright suite runs the processor's paths. Only the depth check
  (`tests/browser/gpu-depth.spec.js`) asks for SwiftShader itself (`allowSoftware`): it
  checks results, never speed. Time a kernel headed, on the real GPU
  (`scripts/bench/checks/gpu-depth-check.mjs`, or the bench).
- A read in `planeCost`'s tap loop is paid per window sample, per source, per hypothesis:
  four mask loads a tap doubled depth-map time on every lens photo (2026-12-04). Make such
  a test once per texel on the CPU (`maskTexels.js`), and time a kernel change on a real
  block (the bench, 40 quarry photos, ~4 min): the synthetic cases have no masks.
- Firefox answers `onSubmittedWorkDone()` and `mapAsync` on a 100 ms timer. A loop that
  waits once per item, or times work by those waits, is 100 ms per item slower there;
  the depth-map band timing subtracts the wait.
- Firefox's `wgpu` stages `queue.writeBuffer` and `queue.writeTexture` in the Vulkan
  BAR1 heap without falling back to host RAM, and loses the device with `Out of memory`
  when live staging crosses `VK_EXT_memory_budget` (~25 MiB on a 256 MiB non-ReBAR
  NVIDIA card). Send large uploads through `upload.js` (`writeBufferChunked`,
  `writeR8TextureLayerChunked`) while the GPU queue is idle, never queued behind an
  in-flight compute dispatch.
- Firefox's WGSL compiler (naga) keeps a `var` array indexed by a loop counter in
  bounds-checked function memory: `match.wgsl`'s 4×4 micro-tile as `array<array<f32,4>,4>`
  ran ~6× slower there than in Chrome. Hold per-thread tiles in named `vec4` registers,
  and time a kernel change in Firefox too (`gpu-match-check.mjs --firefox` for results).
- `match.wgsl` does not compile alone: `matchGpu.js` puts the element part (bytes or floats)
  before it. Distances of byte descriptors stay below 2²⁴, so they are exact as `f32`; keep
  that bound when a descriptor or its scale changes.
- `computeDepthMapGPU` gives up its turn before the readback only where the browser reports
  finished work at once. Uploads and error scopes stay before that point, and a call that
  failed is repeated alone.
- A new buffer of a kernel also goes into that step's need in `src/core/vramPlan.js`: the plan
  decides about tiles, and about the processor, by it.
- A message to a worker that computes on the CPU waits until its current map ends, which can
  be minutes: what a run asks during a CPU pass is asked inside the worker's own loop.
- Queue GPU work for a few seconds at most, in short pieces.
- Each result carries a mark that shows it was computed.
- Never provoke a cancellation or reset of the GPU on a real computer.
- Judge a change of the random starts, the steps or the depth range of PatchMatch on a real wood with few photos, not only on the synthetic roofs: these stay found while the wood is lost.
