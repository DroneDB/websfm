//! The label pass, the chamfer distances and what a block reads of each photo.

use crate::camera::{Map, Window, TIER_SCORE};
use crate::lanes::splat;
use wasm_bindgen::prelude::wasm_bindgen;

/// orthoMosaic.js labelFromMap over `n` rectangles (c0, r0, c1, r1), each inside a tile:
/// map `mi` takes a cell where its foreshortened footprint is the finest so far.
///
/// # Safety
///
/// Every pointer must point at what the JavaScript side lays out: the map, the window, the
/// rectangles, and the window's `raw` and `score`.
#[wasm_bindgen]
pub unsafe fn label(
    map: *const f64,
    win: *const f64,
    rects: *const i32,
    n: usize,
    raw: *mut u16,
    score: *mut f64,
    mi: u16,
) {
    let (map, win) = (Map::read(map), Window::read(win));
    for k in 0..n {
        let rect = rects.add(4 * k);
        let (c0, r0, c1, r1) = (*rect, *rect.add(1), *rect.add(2), *rect.add(3));
        if c0 >= c1 || r0 >= r1 {
            continue;
        }
        for r in r0..r1 {
            let row = (r * win.width) as usize;
            let mut c = c0;
            while c < c1 {
                let i = row + c as usize;
                let (live, z) = win.pair(i, c + 1 < c1);
                if live[0] || live[1] {
                    let p = win.points(c, r, z, c + 1 < c1);
                    let sight = map.see(&p, live, [true; 2]);
                    if sight.seen[0] || sight.seen[1] {
                        let sc = (sight.depth / (splat(map.fx) * sight.cos * sight.cos)).lanes();
                        for k in 0..2 {
                            if !sight.seen[k] {
                                continue;
                            }
                            let sc = match sight.tier[k] {
                                0 => sc[k],
                                1 => sc[k] * TIER_SCORE,
                                _ => sc[k] * (TIER_SCORE * TIER_SCORE),
                            };
                            if sc < *score.add(i + k) {
                                *score.add(i + k) = sc;
                                *raw.add(i + k) = mi;
                            }
                        }
                    }
                }
                c += 2;
            }
        }
    }
}

/// orthoCrops.js collectNeeds, its cells: each cell of the `n` spans (row, first, last)
/// marks the 8 × 8 tile of the depth map it falls in, `across` tiles a row.
///
/// # Safety
///
/// As `label`; `marked` must hold the map's tiles.
#[wasm_bindgen]
pub unsafe fn needs(
    map: *const f64,
    win: *const f64,
    spans: *const i32,
    n: usize,
    marked: *mut u8,
    across: usize,
) {
    let (map, win) = (Map::read(map), Window::read(win));
    for k in 0..n {
        let span = spans.add(3 * k);
        let (r, c0, c1) = (*span, *span.add(1), *span.add(2));
        let row = (r * win.width) as usize;
        let mut c = c0;
        while c <= c1 {
            let (live, z) = win.pair(row + c as usize, c < c1);
            if live[0] || live[1] {
                // as mapSight projects it: only a cell on the map can take colour
                let (on, ui, vi, ..) = map.project(&win.points(c, r, z, c < c1));
                for k in 0..2 {
                    if live[k] && on[k] {
                        *marked.add((vi[k] as usize >> 3) * across + (ui[k] as usize >> 3)) = 1;
                    }
                }
            }
            c += 2;
        }
    }
}

/// orthoMosaic.js chamferTo: the 3-4 chamfer distance to the cells labelled `target` over
/// the box [x0, x1) × [y0, y1) of a window of width `w`.
///
/// # Safety
///
/// `labels` and `dist` must hold the window.
#[wasm_bindgen]
pub unsafe fn chamfer(
    labels: *const u16,
    w: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    target: u16,
    dist: *mut u16,
) {
    const CAP: u32 = 0xffff;
    let get = |i: usize| *dist.add(i) as u32;
    for r in y0..y1 {
        for c in x0..x1 {
            let i = r * w + c;
            let mut d = if *labels.add(i) == target { 0 } else { CAP };
            if d != 0 {
                if c > x0 {
                    d = d.min(get(i - 1) + 3);
                }
                if r > y0 {
                    d = d.min(get(i - w) + 3);
                    if c > x0 {
                        d = d.min(get(i - w - 1) + 4);
                    }
                    if c < x1 - 1 {
                        d = d.min(get(i - w + 1) + 4);
                    }
                }
            }
            // (at most CAP: min with what was there)
            *dist.add(i) = d as u16;
        }
    }
    for r in (y0..y1).rev() {
        for c in (x0..x1).rev() {
            let i = r * w + c;
            let mut d = get(i);
            if d != 0 {
                if c < x1 - 1 {
                    d = d.min(get(i + 1) + 3);
                }
                if r < y1 - 1 {
                    d = d.min(get(i + w) + 3);
                    if c < x1 - 1 {
                        d = d.min(get(i + w + 1) + 4);
                    }
                    if c > x0 {
                        d = d.min(get(i + w - 1) + 4);
                    }
                }
            }
            *dist.add(i) = d as u16;
        }
    }
}
