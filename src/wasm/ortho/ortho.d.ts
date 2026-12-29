/* tslint:disable */
/* eslint-disable */

/**
 * Memory for the caller's arrays: one block a worker, in which the caller lays them out,
 * grown by `release` and `alloc`. → 16-byte aligned, or null where there is none of that
 * size (`bytes` is not 0).
 */
export function alloc(bytes: number): number;

/**
 * multibandAdd: photo j's correction over its box; `d` holds its colour differences,
 * 3 floats a box cell.
 *
 * # Safety
 *
 * As `blend_begin`, with the window of that call; `d` must hold the box.
 */
export function blend_add(buffers: number, labels: number, d: number, ew: number, eh: number, levels: number, bx0: number, by0: number, bw: number, bh: number, j: number): void;

/**
 * multibandBegin: the validity pyramid of a window of ew × eh cells and its expansions.
 *
 * # Safety
 *
 * `buffers` must point at the 9 arrays of a multiband buffer for a window at least this
 * large, `labels` at the window's.
 */
export function blend_begin(buffers: number, labels: number, ew: number, eh: number, levels: number): void;

/**
 * multibandFinish: collapse the corrections and add them to `base` (4 floats a window
 * cell) on the labelled cells.
 *
 * # Safety
 *
 * As `blend_begin`, with the window of that call; `base` must hold the window.
 */
export function blend_finish(buffers: number, base: number, ew: number, eh: number, levels: number): void;

/**
 * orthoMosaic.js chamferTo: the 3-4 chamfer distance to the cells labelled `target` over
 * the box [x0, x1) × [y0, y1) of a window of width `w`.
 *
 * # Safety
 *
 * `labels` and `dist` must hold the window.
 */
export function chamfer(labels: number, w: number, x0: number, y0: number, x1: number, y1: number, target: number, dist: number): void;

/**
 * orthoMosaic.js blendFromMap over the box [x0, x1) × [y0, y1) of a window, for a map with
 * no matching cost limit: its cells and the cells of its seam band into `sums`, the cells
 * it stands in for into `fallback`. → 1 where a sample fell outside the photo's cut.
 *
 * # Safety
 *
 * Every pointer must point at what the JavaScript side lays out for the window.
 */
export function colour(map: number, win: number, lens: number, photo: number, bx0: number, by0: number, bx1: number, by1: number, seam3: number, mi: number, g0: number, g1: number, g2: number, raw: number, label: number, dist: number, sums: number, fallback: number, flags: number): number;

/**
 * The blended window: each cell's label and, where it has one, its colour as sRGB bytes
 * (colourGains.js encodeLinear: the highlight shoulder, then linearToSrgb's table of
 * 65,537 steps).
 *
 * # Safety
 *
 * Every array must hold `n` cells.
 */
export function compose(eff: number, base: number, table: number, n: number, knee: number, white: number, top: number, labels: number, rgba: number): void;

/**
 * orthoMosaic.js labelFromMap over `n` rectangles (c0, r0, c1, r1), each inside a tile:
 * map `mi` takes a cell where its foreshortened footprint is the finest so far.
 *
 * # Safety
 *
 * Every pointer must point at what the JavaScript side lays out: the map, the window, the
 * rectangles, and the window's `raw` and `score`.
 */
export function label(map: number, win: number, rects: number, n: number, raw: number, score: number, mi: number): void;

/**
 * orthoCrops.js collectNeeds, its cells: each cell of the `n` spans (row, first, last)
 * marks the 8 × 8 tile of the depth map it falls in, `across` tiles a row.
 *
 * # Safety
 *
 * As `label`; `marked` must hold the map's tiles.
 */
export function needs(map: number, win: number, spans: number, n: number, marked: number, across: number): void;

/**
 * Give the block of `alloc(bytes)` back.
 *
 * # Safety
 *
 * `at` and `bytes` must be those of an `alloc` not yet released.
 */
export function release(at: number, bytes: number): void;

/**
 * orthoPaint.js add, its ring: over `n` rectangles, each inside a tile, the map's colour
 * difference to the base of the cells within the ring of its own, into the box's `d`
 * (3 floats a cell, box [x0, y0, bw]). → 1 where a sample fell outside the photo's cut.
 *
 * # Safety
 *
 * As `colour`.
 */
export function ring(map: number, win: number, lens: number, photo: number, rects: number, n: number, x0: number, y0: number, bw: number, ring3: number, g0: number, g1: number, g2: number, eff: number, dist: number, base: number, d: number): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly alloc: (a: number) => number;
    readonly blend_add: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
    readonly blend_begin: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly blend_finish: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly chamfer: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly colour: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => number;
    readonly compose: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly label: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly needs: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly release: (a: number, b: number) => void;
    readonly ring: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
