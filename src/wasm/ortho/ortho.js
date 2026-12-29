/* @ts-self-types="./ortho.d.ts" */

/**
 * Memory for the caller's arrays: one block a worker, in which the caller lays them out,
 * grown by `release` and `alloc`. → 16-byte aligned, or null where there is none of that
 * size (`bytes` is not 0).
 * @param {number} bytes
 * @returns {number}
 */
export function alloc(bytes) {
    const ret = wasm.alloc(bytes);
    return ret >>> 0;
}

/**
 * multibandAdd: photo j's correction over its box; `d` holds its colour differences,
 * 3 floats a box cell.
 *
 * # Safety
 *
 * As `blend_begin`, with the window of that call; `d` must hold the box.
 * @param {number} buffers
 * @param {number} labels
 * @param {number} d
 * @param {number} ew
 * @param {number} eh
 * @param {number} levels
 * @param {number} bx0
 * @param {number} by0
 * @param {number} bw
 * @param {number} bh
 * @param {number} j
 */
export function blend_add(buffers, labels, d, ew, eh, levels, bx0, by0, bw, bh, j) {
    wasm.blend_add(buffers, labels, d, ew, eh, levels, bx0, by0, bw, bh, j);
}

/**
 * multibandBegin: the validity pyramid of a window of ew × eh cells and its expansions.
 *
 * # Safety
 *
 * `buffers` must point at the 9 arrays of a multiband buffer for a window at least this
 * large, `labels` at the window's.
 * @param {number} buffers
 * @param {number} labels
 * @param {number} ew
 * @param {number} eh
 * @param {number} levels
 */
export function blend_begin(buffers, labels, ew, eh, levels) {
    wasm.blend_begin(buffers, labels, ew, eh, levels);
}

/**
 * multibandFinish: collapse the corrections and add them to `base` (4 floats a window
 * cell) on the labelled cells.
 *
 * # Safety
 *
 * As `blend_begin`, with the window of that call; `base` must hold the window.
 * @param {number} buffers
 * @param {number} base
 * @param {number} ew
 * @param {number} eh
 * @param {number} levels
 */
export function blend_finish(buffers, base, ew, eh, levels) {
    wasm.blend_finish(buffers, base, ew, eh, levels);
}

/**
 * orthoMosaic.js chamferTo: the 3-4 chamfer distance to the cells labelled `target` over
 * the box [x0, x1) × [y0, y1) of a window of width `w`.
 *
 * # Safety
 *
 * `labels` and `dist` must hold the window.
 * @param {number} labels
 * @param {number} w
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 * @param {number} target
 * @param {number} dist
 */
export function chamfer(labels, w, x0, y0, x1, y1, target, dist) {
    wasm.chamfer(labels, w, x0, y0, x1, y1, target, dist);
}

/**
 * orthoMosaic.js blendFromMap over the box [x0, x1) × [y0, y1) of a window, for a map with
 * no matching cost limit: its cells and the cells of its seam band into `sums`, the cells
 * it stands in for into `fallback`. → 1 where a sample fell outside the photo's cut.
 *
 * # Safety
 *
 * Every pointer must point at what the JavaScript side lays out for the window.
 * @param {number} map
 * @param {number} win
 * @param {number} lens
 * @param {number} photo
 * @param {number} bx0
 * @param {number} by0
 * @param {number} bx1
 * @param {number} by1
 * @param {number} seam3
 * @param {number} mi
 * @param {number} g0
 * @param {number} g1
 * @param {number} g2
 * @param {number} raw
 * @param {number} label
 * @param {number} dist
 * @param {number} sums
 * @param {number} fallback
 * @param {number} flags
 * @returns {number}
 */
export function colour(map, win, lens, photo, bx0, by0, bx1, by1, seam3, mi, g0, g1, g2, raw, label, dist, sums, fallback, flags) {
    const ret = wasm.colour(map, win, lens, photo, bx0, by0, bx1, by1, seam3, mi, g0, g1, g2, raw, label, dist, sums, fallback, flags);
    return ret >>> 0;
}

/**
 * The blended window: each cell's label and, where it has one, its colour as sRGB bytes
 * (colourGains.js encodeLinear: the highlight shoulder, then linearToSrgb's table of
 * 65,537 steps).
 *
 * # Safety
 *
 * Every array must hold `n` cells.
 * @param {number} eff
 * @param {number} base
 * @param {number} table
 * @param {number} n
 * @param {number} knee
 * @param {number} white
 * @param {number} top
 * @param {number} labels
 * @param {number} rgba
 */
export function compose(eff, base, table, n, knee, white, top, labels, rgba) {
    wasm.compose(eff, base, table, n, knee, white, top, labels, rgba);
}

/**
 * orthoMosaic.js labelFromMap over `n` rectangles (c0, r0, c1, r1), each inside a tile:
 * map `mi` takes a cell where its foreshortened footprint is the finest so far.
 *
 * # Safety
 *
 * Every pointer must point at what the JavaScript side lays out: the map, the window, the
 * rectangles, and the window's `raw` and `score`.
 * @param {number} map
 * @param {number} win
 * @param {number} rects
 * @param {number} n
 * @param {number} raw
 * @param {number} score
 * @param {number} mi
 */
export function label(map, win, rects, n, raw, score, mi) {
    wasm.label(map, win, rects, n, raw, score, mi);
}

/**
 * orthoCrops.js collectNeeds, its cells: each cell of the `n` spans (row, first, last)
 * marks the 8 × 8 tile of the depth map it falls in, `across` tiles a row.
 *
 * # Safety
 *
 * As `label`; `marked` must hold the map's tiles.
 * @param {number} map
 * @param {number} win
 * @param {number} spans
 * @param {number} n
 * @param {number} marked
 * @param {number} across
 */
export function needs(map, win, spans, n, marked, across) {
    wasm.needs(map, win, spans, n, marked, across);
}

/**
 * Give the block of `alloc(bytes)` back.
 *
 * # Safety
 *
 * `at` and `bytes` must be those of an `alloc` not yet released.
 * @param {number} at
 * @param {number} bytes
 */
export function release(at, bytes) {
    wasm.release(at, bytes);
}

/**
 * orthoPaint.js add, its ring: over `n` rectangles, each inside a tile, the map's colour
 * difference to the base of the cells within the ring of its own, into the box's `d`
 * (3 floats a cell, box [x0, y0, bw]). → 1 where a sample fell outside the photo's cut.
 *
 * # Safety
 *
 * As `colour`.
 * @param {number} map
 * @param {number} win
 * @param {number} lens
 * @param {number} photo
 * @param {number} rects
 * @param {number} n
 * @param {number} x0
 * @param {number} y0
 * @param {number} bw
 * @param {number} ring3
 * @param {number} g0
 * @param {number} g1
 * @param {number} g2
 * @param {number} eff
 * @param {number} dist
 * @param {number} base
 * @param {number} d
 * @returns {number}
 */
export function ring(map, win, lens, photo, rects, n, x0, y0, bw, ring3, g0, g1, g2, eff, dist, base, d) {
    const ret = wasm.ring(map, win, lens, photo, rects, n, x0, y0, bw, ring3, g0, g1, g2, eff, dist, base, d);
    return ret >>> 0;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./ortho_bg.js": import0,
    };
}

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('ortho_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
