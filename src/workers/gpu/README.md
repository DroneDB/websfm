# workers/gpu — WebGPU backends (depth maps, brute-force matching)

Automatically preferred when WebGPU is exposed, with a persisted user opt-out.
PatchMatch runs at ~0.1 s/img here versus minutes on the WASM CPU path. Worker-only:
everything here touches
`navigator.gpu`, so **never import from `core/*`** (which stays pure/DOM-free).

- `device.js` — lazy device singleton (`ensureDevice()`), mirrors the wasm
  `siftReady ??= initSift()` pattern. Returns `null` when GPU is unavailable so
  callers fall back to WASM.
- `depthMapGpu.js` — `computeDepthMapGPU`; slanted-plane init, red-black
  checkerboard sweeps (in-place, one dispatch per parity), decaying random
  refinement (PCG RNG), best-K aggregation. Sources packed into a
  `texture_2d_array` + per-source pose storage buffer; one `main` entry driven
  by `ctrl` (mode/parity/iter).
- `patchmatch.wgsl` — the kernel.

## Invariants (read before touching the math)

- A driver can cancel queued work without an error (`workQueue.js` names one that does after
  20 s), so results show that they were computed: a number of the call in every record of the
  matcher, of each band of a depth map, and of each view of the texture. An upload is such work
  too: each leaves a mark (`upload.js`), which the first pair, map or view that reads the upload
  checks. No number is used twice, as a new buffer can hold what an old one left.
- **A write of the CPU proves no work of the GPU.** Dawn puts a `writeBuffer` straight into an idle
  buffer that the computer can reach, in no submit, and Chrome hands a write of 64 KiB and more to
  the driver in a submit of its own, so neither what is submitted before nor after it says that it
  arrived. A mark is therefore copied by the same commands as what it stands for: `markedSubmit` is the one
  way to upload or to copy a plane, and a buffer written without it (a band's control block, a
  pair's parameters, a view's uniforms) carries its number inside, which its own work copies out.
- The matcher gives the GPU 5 s of work ahead at most, in pieces of 0.2 s, by the speed that its
  answers show, and one piece at a time after a loss; a GPU that gets slower than that takes longer. That
  protects the computer too: a driver resets a GPU that was flooded, and a failed reset can hang
  the machine. So the marks are proven with a fake device only: never provoke this on a real one.
- **Two kernels, one algorithm.** `patchmatch.wgsl` and
  `crates/reconstruction/src/mvs.rs` implement the *same* PatchMatch (cost, best-K,
  propagation, ACMH, prior, geometric pass). Change both in lockstep or not at all.
  The Rust cost is the reference: `mvs.rs` `plane_costs` (JS `planeCosts` in
  `core/sfm/reconstruction.js`) is what the A/B check and `core/dense/planeCost.test.js`
  score against, so there is no third copy to keep in step.
- **Plane homography is `R + t·nᵀ/d`** for plane `n·X = d`, `d = n·P`. The `+` is
  load-bearing — a `−` (the Hartley–Zisserman convention for `n·X + d = 0`)
  mirrors the warp across the epipolar line and the cost never bottoms out at the
  true depth (the 2026-07 "freckle" bug).
- **The A/B check catches a broken GPU, not drift.** On a run's first map the worker
  scores the GPU's final planes with the Rust cost (`GPU validate: …`) and judges the
  **median** difference: over `DENSE_TUNING.gpuCheckWarn` the line warns, over
  `gpuCheckMax` the run (and later runs in the session) moves to WASM. The RMS is no
  guide: a hardware sampler's 8-bit filter weights put a correct kernel's RMS near 7e-3.
  The thresholds sit far above hardware rounding, so smaller drift between the kernels
  is the nightly suite's to catch (below).
- **Agreeing is not being right.** The check proves the kernels compute the same cost,
  not that the warp is correct; `tests/bench/patchmatchCases.js` holds both to the
  truth on synthetic scenes.
- Per-image fallback to WASM on any GPU error, of a map whose work was left out after one more try
  on the GPU; sample coords are clamped to each
  array layer's valid `(w, h)`.

## Brute-force matcher (`matchGpu.js` + `match.wgsl`)

Drop-in for the WASM `match_descriptors`, selected by the same "Use GPU" setting.

- **Stored SIFT stays bytes.** A keypoint takes 128 B and 4 B of norm on the GPU; its
  dot products are integers (`dot4U8Packed`, or shifts in a browser without
  `packed_4x8_integer_dot_product`), and every distance is below 2²⁴, so the top-2 are
  those of the float kernel bit for bit. Float descriptors (learned ones, an older
  project's SIFT), and a pair with one side of each, take the float kernel. Both are
  `match.wgsl` behind the element part that `matchShaderSource` puts in front.
- **The GPU produces only top-2 arrays.** Pass `nn2Tile` streams B past 64-row
  A blocks and keeps the per-row best/second (s-space, like the crate) plus one
  column partial per (row block, column); `colReduce` folds those into the
  per-column top-2. The ratio test and mutual filter run in JS —
  `core/features/nnSelect.js` `selectMatches` — so the decision rule exists once
  and is unit-tested against the crate. Readback is 16 B per keypoint.
- **Tie rule:** every reduction uses (s, index) lexicographic order with a
  multiset second (`merge` in the shader, `mergeTop2` in JS). That reproduces the
  crate's ascending strict-`<` scan in any reduction order; on integer
  descriptors (exact arithmetic) GPU and WASM agree bit for bit.
- **Indices are u32, floats are bitcast *into* u32** — never the reverse: a small
  index as f32 bits is a denormal, and drivers may flush denormals to zero.
- **One pinned worker** (`GPU_MATCH_WORKER`): each worker would otherwise get its
  own device and its own copy of the per-run descriptor cache (by image uuid; full,
  it drops what the run's pair list uses furthest ahead, `evictionVictim` of the page's
  cache; a miss answers `{ needs }` and the caller resends). Cached calls interleave
  without awaiting from cache lookup to the last `submit`, but for a call that has the
  GPU for itself, which may wait between its chunks (`workQueue.js`); uncached uploads
  larger than one 4 MiB staging slice drain the queue first (`upload.js`).
- **One set of working buffers a run** (row results, column partials, column
  results), however many pairs are in flight: the queue runs a call's submits,
  and the copy of its results into its own readback buffer, before the next
  call's. They count against the cache's budget.
- Pairs are split into row-block chunks of about 0.2 s by the measured speed of the
  kernel, and of ≤ 2³³ multiply-adds, to stay far from the OS GPU watchdog. The bytes'
  and the floats' kernel each have a speed of their own and are not on the GPU at once, so a
  project with both kinds of descriptors empties the queue where the pairs change kind.
- The store-side router (`stores/matching/gpuMatchRun.js`) validates the first
  full and first subset-gate match of each run against WASM, moves the run to
  WASM on a failed check, and falls back per pair on any error (the worker tries a
  pair that a GPU error ended once more first).

## Which processor matches

Brute force starts on the GPU and asks the decision function (`core/computeDecision.js`)
as depth maps and the texture do, but keeps nothing for another run: every GPU run checks
its first pairs on both processors anyway, so each weighs them itself (`compute.force.match`
forces one). Only full matches of byte descriptors count and move, as only those are the
same bit for bit on both. The CPU's rate is that of the checked pair's worker times the
workers, no more of them than half the computer's threads; the GPU's, what it answered
after the check over the time from the first such answer to the last
(`core/rateProbe.js` `rateOfChecks`, which also says how many answers and how long a
time it takes). An answer counts only while the GPU still has as many full matches of
byte descriptors to answer as there are workers counted; where it has fewer, the time
starts again, so a GPU that the run does not keep busy is never read as a slow one. That
count and the time are the GPU worker's own, which a page that is held up does not
stretch. The pairs not yet sent move only to a CPU faster by
`compute.switchMargin`, the GPU's worker then matching too; what the GPU has answered or
holds is used, so no pair is matched again. The runs inside a matching run go where it was
weighed to. A run that has lost a device weighs nothing, nor does a pool of one worker.
The check's CPU match is timed, so the CPU's matcher is started ahead of it
(`warmMatcher`): a worker's first call runs unoptimised WebAssembly for all of it.

## GPU memory and a lost device

Each step works out its GPU memory and largest buffer before it starts
(`core/vramPlan.js`): smaller tiles, then fewer items in flight, then the CPU. The limits
are the device's and the usable GPU memory of the machine profile. Depth maps take smaller
tiles, which changes the maps, so the run says it, and _Keep valid depth maps_ compares the
tile; matching takes a smaller descriptor cache and the texture fewer copies of the mesh,
both with the same results. The texture's z-buffer has no smaller tile: its size is part of
the result. The learned detectors and matchers run in ONNX Runtime, which does not tell what
it holds: they have no plan, and the log says so.

`vramProbe.js` measures the usable memory once for a computer, in one tab at a time and
without what idle workers hold (`core/vramProbe.js`: pieces are taken until copies slow to
half the best speed so far, the sign of memory moved out of the card). It takes up to 8 GiB
of a GPU that surely has its own memory and 2 GiB of any other. A walk that ends there
without slowing says "at least", which limits no plan (after a lost device, half of it
does); one that says nothing (a busy GPU, a browser whose waits hide the copies) is not
kept, and is not tried again before the next session. Any size is the word of one moment, in
which another program may have held the memory: before a plan gives other maps or goes to
the CPU because of it, it is measured again, once a session, and the larger one counts
(`stores/gpuStep.js` `plan`).

The GPU of a processor takes its memory from the computer's: what a step plans there counts
in the memory ledger, and gets no more than the step's own memory leaves.

A tile's sources are crops, as large as the poses and the depth range make them. The plan
counts them roughly, and each map cuts its tiles smaller until what a call really holds fits
(`core/dense/depthTiles.js` `planSourceTiles`).

A lost device halves the step's limit for the rest of its run, on a new device
(`core/vramPlan.js` `afterLoss`); a depth or matching journal keeps the lower limit (and a
depth journal the tile), the machine profile does not. After a second loss within two minutes,
depth maps and matching go on on the CPU and ask for a GPU again after each unit, with no
timer that decides when: depth maps between their maps, in the worker that would compute them
(`workers/ops/depthBackend.js` `gpuIsBack`), which waits for the answer so that a GPU that is
given costs no map; matching after each pair (`stores/matching/gpuMatchRun.js`), which goes on
meanwhile. A browser that gives no new device after a first loss makes them wait the same way,
with the limit halved once: a refused or failed request is no loss. Once a GPU is given the
run goes back within its limit, and one more loss keeps it on the CPU. The texture starts
again on the CPU. After a loss no request is waited for longer than `ANSWER_LIMIT_MS`
(`device.js` `ensureDevice`, `again`). A depth-map plan belongs to one device (`opts.plan` of
`depthMapGpu.js`): after a loss each map under way is computed again from its start with the
new plan, and no call of the old one reaches the new device.

To test a small GPU on a large one, set `compute.gpuBindingMiB`, `gpuBufferMiB` and
`gpuVramMiB` (Debug ▸ Flags, or `"flags"` in a bench config). A bench config's `crashGpu`
ends the GPU process at a log line.

## Testing

WGSL runs only in a browser with WebGPU — Vitest/`tsc` can't exercise it.

- **PatchMatch**: `tests/bench/patchmatchCases.js` holds six synthetic scenes with a
  known depth (best-K, ACMH, a shallow plane, the sparse window, the planar prior on a
  textureless strip, the geometric pass) and the depth accuracy both kernels must reach.
  `core/dense/patchmatchQuality.test.js` runs them on the Rust kernel with every
  `npm test`; `tests/browser/gpu-depth.spec.js` runs them on this kernel in the nightly
  browser suite, on Chrome's software WebGPU (SwiftShader, `--use-webgpu-adapter=swiftshader`,
  no GPU needed), where texture filtering is exact f32 and the cost must match the Rust
  cost to a median of 1e-5. `node scripts/bench/checks/gpu-depth-check.mjs` runs the same cases
  on this machine's GPU (`--swiftshader` for the software one); run it after a kernel
  change, since a hardware sampler rounds differently.
- **Matcher**: `tests/bench/gpuMatchCheck.js` holds planted pairs that the kernel must match
  as the WASM crate does, stored bytes to the last distance, with the packed dot product
  and with its shifts, the last of them in several chunks and those of a kernel all at once
  (unless they are more than the GPU does in some seconds).
  `tests/browser/gpu-match.spec.js` runs them on SwiftShader in the
  browser suite; `node scripts/bench/checks/gpu-match-check.mjs` runs the same cases, the
  large ones too, on this machine's GPU (`--firefox` in Firefox).

For kernel work before that browser run, the `webgpu` npm package (Dawn's Node
bindings — the same D3D12/Vulkan/Metal backends Chrome uses) runs these modules
headless on the local GPU: install it *outside* the repo, assign its `globals` and
a `navigator.gpu` from `create([])` to `globalThis`, and resolve `?raw` imports with
a two-line Node loader hook. The matcher was checked that way against the WASM crate
(2026-10-05); it is not a project dependency and proves nothing about other GPUs.
