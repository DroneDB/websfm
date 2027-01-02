# crates — Rust → WASM compute

Cargo workspace; every member compiles to WASM and runs **off the main thread**
in the compute worker. Members (see `Cargo.toml`):

- `sift/` (`lib.rs`) — SIFT detection → keypoints (+colours) + 128-d descriptors.
  Suppresses near-duplicate keypoints at detection; output carries **two**
  trailing sentinels (`raw_found`, `suppressed`), so parse
  `kept = floor((len − 2) / STRIDE)`.
- `matching/` (`lib.rs`) — Lowe ratio test + RANSAC fundamental-matrix
  verification.
- `ortho/` — the orthophoto mosaic's per-cell kernels (label pass, what is read of each
  photo, colour and ring samples, multiband pyramids), **each with the bits of its
  JavaScript** in `src/core/products/`: change both, `orthoKernel.test.js` compares them.
  Doubles where the JavaScript computes, f32 where it stores; no allocation inside a
  kernel (the caller's views would detach).
- `reconstruction/` — the big one:
  - `pose.rs` — incremental PnP registration (P3P + MSAC + Gauss-Newton polish).
  - `bundle.rs` — LM bundle adjustment (Schur complement, analytic Jacobians,
    adaptive Huber; optional shared per-sensor intrinsics refinement): the wasm entry
    points and the LM loop. Its parts in `bundle/`: `problem.rs` (the inputs parsed),
    `layout.rs` (the reduced system's variables and sparsity), `model.rs` (projection,
    costs, one observation's Jacobian), `normal.rs` (the solve plan, assembly, Schur
    elimination, back-substitution), `implicit.rs` (S·x without S), `sigma.rs` (the
    lens σ), `camera.rs` (lens models), `schur.rs` (coupling blocks, `RangePlan`),
    `solve.rs` (the reduced solves).
  - `mvs.rs` — dense PatchMatch depth maps (one of the **three lockstep
    kernels** — see `src/workers/gpu/README.md`).
  - `linalg.rs`, `lib.rs` — glue + linear algebra.

## The build ritual (don't skip)

The compiled artifacts in `src/wasm/*` are **committed to the repo** — the app
imports them directly and does not build Rust at runtime. So after *any* change
under `crates/`:

```
npm run build:wasm        # needs wasm-pack; writes src/wasm/{detection,matching,reconstruction}
```

then **commit `src/wasm/*` together with the `crates/` source change** in the
same commit. A source edit without the rebuilt wasm is a silent no-op at runtime.

`build:wasm` runs `wasm-pack build … --target web` for all three crates and
strips the generated `.gitignore` files so the output stays tracked.

Clippy runs in CI (▸ `audit`, reported, not gating):
`cargo clippy --manifest-path crates/Cargo.toml --workspace --all-targets --locked`.
It is clean. The lints that flag this code's own idioms are allowed once, with the
reason, in `crates/Cargo.toml` ▸ `[workspace.lints.clippy]`; fix anything else it reports.

## SIMD paths and their tests

`sift` does four samples or columns at a time, `matching` four queries and `ortho` two
cells (all in `lanes.rs`); they must give the bits of the scalar code. A native build has no SIMD path, so `cargo test` compares nothing there; run
those tests as wasm too:

```
CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUNNER="node $PWD/crates/wasm-test.mjs" \
cargo test --manifest-path crates/Cargo.toml -p sift -p matching -p ortho --release --lib --target wasm32-unknown-unknown
```

`sift`'s `lanes.rs` holds the libm routines of `atan2` and `exp` with selects for
branches: after a Rust upgrade run the tests once over every float (its test says how).
The blur taps of `sift` are written out as bits (`BLUR_TAPS`): `powi` and `exp` of a
constant are evaluated by the compiler or by the program, as it inlines, to another last
bit. `src/core/features/sift.test.js` holds a hash of the detector's output.

## Threads

`reconstruction` is built twice. `src/wasm/reconstruction` is the plain build;
`src/wasm/reconstruction-mt` is the same crate with `--features threads`
(`scripts/build-wasm-mt.mjs`, run by `build:wasm`): wasm atomics, a shared memory of
up to 4 GiB, and a rayon pool that `initThreadPool(n)` starts as Web Workers sharing
that memory (wasm-bindgen-rayon). The bundle adjustment's assembly, Schur step, cost,
back-substitution and sparse Cholesky run on it (`par.rs`). The Cholesky is
left-looking: a supernode gathers its sources' updates in ascending order, the same
subtractions a right-looking factor makes; disjoint subtrees of the elimination tree
factor side by side, the supernodes above them in waves, and a big one is cut into row
chunks (`sparse_chol.rs`; a test holds every schedule to the old right-looking factor
bit for bit). Spreading a right-looking supernode's updates over its targets instead was
slower; running the triangular solves by the tree gained nothing. A small bundle
adjustment (under 64,000 observations with the dense solve, 32,000 with the sparse one)
runs on the calling thread alone (`par.rs` `Inline`): below that the pool cost more than
it saved.

Besides the bundle adjustment, the pose hypotheses of PnP RANSAC (`pose.rs`), the
Brown undistortion of the self-calibration fold (`distort.rs`) and guided track
extension's per-camera search (`guided.rs`) run on the same pool once it has started.

`core/sfm/reconstruction.js` uses the threaded build for `bundleAdjust` only in a
worker of a cross-origin isolated page (shared memory, and a thread may block in
`Atomics.wait`, which a page's main thread may not), up to `SFM_TUNING.baSolver.threads`
threads; anywhere else, Node tests included, it uses the plain build. Both give the
**same bits**, whatever the thread count: the work is cut into ranges fixed by the
camera count alone, every element of the reduced system has one writing range and gets
its terms in a fixed order (`bundle/schur.rs` `RangePlan`), and every sum over observations
is taken in index order. Keep it that way: a parallel reduction whose order depends on
the thread count would make a reconstruction differ between machines. (Against the
single loop before threads: the same bits without self-calibration; with it, the
shared intrinsics blocks are summed range by range and may round differently.)
`tests/browser/ba-scale.spec.js` (opt-in, `BA_SCALE=40`) checks the bits and times
both builds on 1,600 synthetic cameras.

`mesh` is built a second time too, into `src/wasm/mesh-mt` (`--features threads`, the same
script). Its pool runs the matrix assembly, the right-hand side, the coarse subtraction, the
conjugate gradient, the prolongation and the per-sample and per-corner evaluations of a
screened Poisson solve; the octree and the walk of the surface stay on one thread. It gives
the **same bytes** as the plain build for any thread count: every output has one writer and
every sum keeps the order of the plain loop
(`mesh/vendor/poisson_reconstruction/src/par.rs`). A cargo test with the feature compares 1,
2, 4 and 8 threads, and `tests/browser/browser-memory.spec.js` the shipped modules.
The pool is the module's own (`pool_new`, `pool_end`), as rayon's global one never ends: its
threads return with the solve, and none of their workers is left blocked in a wait, which
Chrome ends only after 2 s, with the heap standing until then.
The mesh op runs it for a 32-bit solve over the whole cloud, in a worker of its own that
ends with the solve (`workers/ops/meshThreads.js`): a thread that traps, or a pool that
does not start, ends those workers, and the plain build solves in a fresh worker
(`stores/reconstruction/meshRun.js`). There is no threaded
Memory64 mesh: wasm-bindgen 0.2.125 prepares no Memory64 module for threads.

The threaded build needs **nightly** Rust (it rebuilds `std` with atomics):

```
rustup toolchain install nightly
rustup component add rust-src --toolchain nightly
rustup target add wasm32-unknown-unknown --toolchain nightly
```

The committed `reconstruction-mt` was built with `rustc 1.101.0-nightly (2026-10-20)`, and
`mesh-mt` and `mesh-64` with `rustc 1.103.0-nightly (2026-12-26)`, the toolchain
`nightly-2026-12-27`. Their panic messages hold the toolchain's folder name, so only a
toolchain installed as `nightly` gives the same bytes. The link flags (shared, imported
memory; the TLS and heap symbols) are in the script because recent Rust no longer adds
them for `+atomics`, and wasm-bindgen refuses the module without them.

## Memory64

`mesh` is also built for `wasm64-unknown-unknown` (`scripts/build-wasm64.mjs`, run by
`build:wasm`) into `src/wasm/mesh-64`: the same solver with a heap of up to 16 GiB instead
of 4. A Poisson solve's heap follows the nodes and the matrix entries of its octree, about
four times as many a level: under 1 GB at depth 8 over a terrain and 3 to 4 GB at depth 9,
which the 32-bit build can just hold; an object or a depth-10 solve takes far more. The matrix
is allocated once, at its size, which the solver counts first
(`poisson_layer.rs` `matrix_entries`). wasm64 has no prebuilt standard library, so this too needs
nightly with `rust-src` (`-Z build-std`), and wasm-pack does not take the target, so the
script runs cargo and the `wasm-bindgen` CLI of the `Cargo.lock` version (on `PATH`, or the
copy wasm-pack downloaded). It is built without `simd128`: `wide` 0.7 (under nalgebra)
imports `core::arch::wasm32` whenever SIMD is on, and the solver doesn't gain from it.

The 64-bit build is about 17 % slower (Poisson, 100 k points, Chrome 156), so the mesh op
(`workers/ops/mesh.js`) counts the octree before a solve and runs it only for one the 32-bit
heap is not sure to hold, where the browser has Memory64. Should the 32-bit one run out all
the same, the solve starts again on the 64-bit one in a fresh worker, once the memory for that
is reserved. The two give the same mesh, byte for byte. The
threaded `reconstruction` cannot be built for wasm64 yet: `js-sys`'s threaded futures
call `core::arch::wasm32` atomics.

## Profiles

Release profile (`opt-level=3`, `lto`, `codegen-units=1`, `panic="abort"`) lives
in this workspace root `Cargo.toml` — Cargo ignores `[profile.*]` in member
manifests, so keep it here.

## Adding a crate

Create `crates/<name>/`, add it to `members` in `Cargo.toml`, and add a
`wasm-pack build` step + `src/wasm/<name>` out-dir to the `build:wasm` script in
`package.json`.
