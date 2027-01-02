# Notes for agents: Rust crates

Read [README.md](README.md) ▸ *The build ritual* before the first change here.

- After any change under `crates/`, run `npm run build:wasm` and commit `src/wasm/` in
  the same commit (CI's `check:wasm` compares the stamp). It also rebuilds the threaded
  (`src/wasm/reconstruction-mt`) and Memory64 builds and rewrites the crate list of the
  third-party notices.
- `cargo test --manifest-path crates/Cargo.toml --workspace --release` and clippy
  (`Cargo.toml` lists the allowed lints) before calling it done.
- A change that can change results runs the regression gate (`npm run gate`, ~5 min
  GPU) and quotes its lines in the commit; a change to `sift`, `matching` or
  `reconstruction` also runs the gate's extra sets (`gate-extra-sets.json`) where their
  photos are. A faster version of a step counts as a change in results until the gate
  says otherwise (aed1dc2, a speed fix, halved ETH3D playground's cameras).
- PatchMatch (`reconstruction/src/mvs.rs`) has a WGSL twin in `src/workers/gpu/`:
  change both.
- wasm32 has a 4 GB memory: a solver whose memory grows with the camera count needs a
  plan for large blocks (README ▸ *Memory64*).
- `mesh`: `src/core/products/meshHeap.js` replays what the solver allocates to plan its
  memory. A change to its tables, arrays or their order changes the replay too, and the
  heaps measured in `mesh.test.js` with it.
- After a change to `sift` or `matching`, run their tests as wasm too (README): a native
  build compares nothing with the SIMD path. Keep constants that reach `exp` or `powi` as
  written bits: inlining decides who evaluates them, and the last bit differs.
- `mesh`: a parallel loop keeps the order of the plain loop in every sum. A thread of the
  pool that fails must trap, so that its worker can report it, and never wait.
- Every kernel of `ortho` has a JavaScript twin that gives the same bits: change both
  (`src/core/products/orthoKernel.test.js` compares them).
- `mesh`: the committed modules rebuild byte for byte only with the nightly toolchain installed under the
  name `nightly`: the panic messages hold the name of its folder (crates/README.md).
