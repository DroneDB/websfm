/* tslint:disable */
/* eslint-disable */

/**
 * Staged, JS-driven wrapper around the screened-Poisson solve. Exposes the phases the
 * worker steps through so it can paint per-layer progress (the whole solve is a single
 * blocking wasm call otherwise — the "stuck at Poisson solve" symptom) and keep the
 * largest uninterruptible unit of work down to one multigrid layer:
 *
 * ```text
 *   let m = PoissonMesher.build(pos, nrm, wgt, depth, screening) // octree + field
 *   for _ in 0..m.num_layers() { m.solve_step() }                 // solve, report progress
 *   let bytes = m.finish(trim, densityRatio, holeRatio, minShare, median) // extract + clean + encode
 *   let stats = m.stats()                                          // MeshStats::to_vec
 *   m.free()
 * ```
 */
export class PoissonMesher {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Build the multigrid octree + vector field (no layer solved yet). `pos`/`nrm` are
     * flat `3·N` f32 (world-space; `nrm` unit); `wgt` is one support weight per sample
     * (raw points it stands for) or empty for all-1; `max_depth`/`screening` as in
     * [`poisson_mesh`]. An empty / degenerate input yields a mesher with zero layers
     * whose `finish` returns an empty mesh.
     */
    static build(pos: Float32Array, nrm: Float32Array, wgt: Float32Array, max_depth: number, screening: number): PoissonMesher;
    /**
     * As [`Self::build`], on a given leaf grid `grid = [ox, oy, oz, leaf]` rather than the
     * samples' own bounding box: a tile of a larger scene, solved on the scene's grid so
     * neighbouring tiles' vertices fall on the same lattice edges. `max_depth` is the
     * number of coarser layers above the leaf. A grid that is not 4 finite numbers with a
     * positive leaf builds an empty mesher.
     */
    static build_on_grid(pos: Float32Array, nrm: Float32Array, wgt: Float32Array, max_depth: number, screening: number, grid: Float64Array): PoissonMesher;
    /**
     * Solve any remaining layers, then extract, clean up (see [`MeshOptions`]; each
     * argument ≤ 0 disables its stage) and encode the mesh to the little-endian wire
     * buffer described on [`poisson_mesh`]. Consumes the internal builder — call once.
     */
    finish(trim_dist: number, density_ratio: number, hole_area_ratio: number, min_component_share: number, median_support: number, near_keep: number, up: Float64Array, seam: Float64Array): Uint8Array;
    /**
     * Number of multigrid layers to solve (`== max_depth + 1`, or 0 for a degenerate
     * build). Drives the caller's progress denominator.
     */
    num_layers(): number;
    /**
     * Solve the next multigrid layer (coarsest first). Returns `true` while more layers
     * remain. A no-op (`false`) once every layer is solved or on a degenerate build.
     */
    solve_step(): boolean;
    /**
     * What the last `finish` did, in [`MeshStats::to_vec`] order.
     */
    stats(): Float64Array;
}

/**
 * The trim's hole filling over a surface joined from several solves: of the triangles with a
 * `mark` (without support: as a tile left or filled them, or of a band), those that fill a
 * hole of that surface are kept, as in one solve's [`PoissonMesher::finish`]. A hole is
 * filled whole or not at all, also where two tiles judged it differently: a tile does not
 * see a large hole whole, and what it left open of one stays open where that is most of
 * what the tiles saw of it. Returns `[u32 holes filled]` and one byte a triangle, 1 where
 * it stays.
 */
export function fill_holes(pos: Float32Array, idx: Uint32Array, mark: Uint8Array, ratio: number): Uint8Array;

/**
 * Why the solver last panicked ("" if it never did), for the error the caller reports.
 */
export function last_panic(): string;

/**
 * The surface through leaf cells of the grid `[ox, oy, oz, leaf]` from the values at their
 * corners: `cells` three indices a cell, `values` eight a cell. Each triangle is judged by the
 * trim of [`PoissonMesher::finish`] against the samples around the cells (`pos`, `nrm`, `wgt`),
 * with `trim = [trimDist, densityRatio, medianSupport, nearKeep, upX, upY, upZ]`. Returns the
 * mesh, less what the distance trim drops, as [`poisson_mesh`] encodes it, followed by the
 * grid edge of each vertex (four i32)
 * and, of each triangle, its mark for [`fill_holes`] (u8).
 */
export function march_cells(cells: Int32Array, values: Float64Array, grid: Float64Array, pos: Float32Array, nrm: Float32Array, wgt: Float32Array, trim: Float64Array): Uint8Array;

/**
 * Screened Poisson mesh from oriented points, distance trim only. `pos`/`nrm` are flat
 * `3·N` f32 (world-space; `nrm` unit). `max_depth` is the octree depth (detail vs cost),
 * `screening` the point-fitting weight (0 disables), `trim_dist` the world-unit radius
 * past which a triangle entirely far from the input cloud is culled (≤0 disables).
 * Returns ONE byte buffer, little-endian:
 *   header  [u32 nVerts, u32 nTris]
 *   f32     positions  (3·nVerts)
 *   u32     indices    (3·nTris)
 * An empty / degenerate result returns a header of zeros.
 */
export function poisson_mesh(pos: Float32Array, nrm: Float32Array, max_depth: number, screening: number, trim_dist: number): Uint8Array;

/**
 * Tell the threads to end. It does not wait for them.
 */
export function pool_end(): void;

/**
 * A pool of `n` threads, on which the solves after this run.
 */
export function pool_new(n: number): void;

/**
 * Run one thread of the pool on the calling worker, until `pool_end`.
 */
export function pool_thread(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly __wbg_poissonmesher_free: (a: number, b: number) => void;
    readonly fill_holes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly last_panic: () => [number, number];
    readonly march_cells: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => [number, number];
    readonly poisson_mesh: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly poissonmesher_build: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly poissonmesher_build_on_grid: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => number;
    readonly poissonmesher_finish: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number];
    readonly poissonmesher_num_layers: (a: number) => number;
    readonly poissonmesher_solve_step: (a: number) => number;
    readonly poissonmesher_stats: (a: number) => [number, number];
    readonly pool_end: () => void;
    readonly pool_new: (a: number) => void;
    readonly pool_thread: () => void;
    readonly memory: WebAssembly.Memory;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_thread_destroy: (a?: number, b?: number, c?: number) => void;
    readonly __wbindgen_start: (a: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number }} module - Passing `SyncInitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number } | SyncInitInput, memory?: WebAssembly.Memory): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number }} module_or_path - Passing `InitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number } | InitInput | Promise<InitInput>, memory?: WebAssembly.Memory): Promise<InitOutput>;
