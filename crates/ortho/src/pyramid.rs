//! The multiband blend (multiband.js, with the reasoning): the Laplacian correction of each
//! photo over its box into the window's pyramids, and their collapse onto the base. Every
//! level is stored in f32 and summed in f64, term by term in the JavaScript's order, two
//! cells at a time where the terms of neighbouring cells lie side by side.

use crate::lanes::{load, splat, store};
use wasm_bindgen::prelude::wasm_bindgen;

const W0: f64 = 1.0 / 16.0;
const W1: f64 = 4.0 / 16.0;
const W2: f64 = 6.0 / 16.0;
const MOST_LEVELS: usize = 16;

/// The terms of a row of a vertical pass: `first` weighted `w`, then each of `rest` in
/// order; a missing row adds +0 where `zeros`, as the JavaScript's ternaries do.
#[inline(always)]
unsafe fn combine(out: *mut f32, n: usize, first: (f64, *const f32), rest: &[(f64, *const f32)], zeros: bool) {
    let mut c = 0;
    while c + 2 <= n {
        let mut s = splat(first.0) * load(first.1.add(c));
        for &(w, p) in rest {
            if !p.is_null() {
                s = s + splat(w) * load(p.add(c));
            } else if zeros {
                s = s + splat(0.0);
            }
        }
        store(out.add(c), s);
        c += 2;
    }
    if c < n {
        let mut s = first.0 * *first.1.add(c) as f64;
        for &(w, p) in rest {
            if !p.is_null() {
                s += w * *p.add(c) as f64;
            } else if zeros {
                s += 0.0;
            }
        }
        *out.add(c) = s as f32;
    }
}

#[inline(always)]
unsafe fn reduce_cell(src: *const f32, w: usize, m: usize) -> f32 {
    let c = 2 * m;
    let at = |i: usize| *src.add(i) as f64;
    let mut s = W2 * at(c);
    if c >= 1 {
        s += W1 * at(c - 1);
    }
    if c >= 2 {
        s += W0 * at(c - 2);
    }
    if c + 1 < w {
        s += W1 * at(c + 1);
    }
    if c + 2 < w {
        s += W0 * at(c + 2);
    }
    s as f32
}

/// REDUCE w × h at `src` to ceil(w/2) × ceil(h/2) at `dst`; `tmp` holds h × ceil(w/2).
unsafe fn reduce(src: *const f32, w: usize, h: usize, dst: *mut f32, tmp: *mut f32) {
    let (w2, h2) = ((w + 1) >> 1, (h + 1) >> 1);
    let inner = ((w.max(1) - 1) >> 1).min(w2).max(1);
    for r in 0..h {
        let row = src.add(r * w);
        let t = tmp.add(r * w2);
        if w2 > 0 {
            *t = reduce_cell(row, w, 0);
        }
        for m in 1..inner {
            let p = row.add(2 * m);
            let at = |i: isize| *p.offset(i) as f64;
            *t.add(m) = (W2 * at(0) + W1 * at(-1) + W0 * at(-2) + W1 * at(1) + W0 * at(2)) as f32;
        }
        for m in inner..w2 {
            *t.add(m) = reduce_cell(row, w, m);
        }
    }
    for m in 0..h2 {
        let r = 2 * m;
        let t = |i: usize| tmp.add(i * w2) as *const f32;
        let when = |on: bool, i: usize| if on { t(i) } else { core::ptr::null() };
        combine(
            dst.add(m * w2),
            w2,
            (W2, t(r)),
            &[
                (W1, when(r >= 1, r.wrapping_sub(1))),
                (W0, when(r >= 2, r.wrapping_sub(2))),
                (W1, when(r + 1 < h, r + 1)),
                (W0, when(r + 2 < h, r + 2)),
            ],
            false,
        );
    }
}

/// The two outputs 2m, 2m + 1 of source cell m, where they exist.
#[inline(always)]
unsafe fn expand_cell(row: *const f32, sw: usize, out: *mut f32, dw: usize, m: usize) {
    let i = 2 * m;
    let at = |k: usize| *row.add(k) as f64;
    *out.add(i) = (W2 * at(m)
        + if m >= 1 { W0 * at(m - 1) } else { 0.0 }
        + if m + 1 < sw { W0 * at(m + 1) } else { 0.0 }) as f32;
    if i + 1 < dw {
        *out.add(i + 1) = (W1 * at(m) + if m + 1 < sw { W1 * at(m + 1) } else { 0.0 }) as f32;
    }
}

/// EXPAND (a weighted sum) sw × sh at `src` to dw × dh at `dst`; `tmp` holds sh × dw.
unsafe fn expand(src: *const f32, sw: usize, sh: usize, dst: *mut f32, dw: usize, dh: usize, tmp: *mut f32) {
    let inner = (sw.max(1) - 1).min(dw >> 1).max(1);
    for r in 0..sh {
        let row = src.add(r * sw);
        let t = tmp.add(r * dw);
        if dw > 0 {
            expand_cell(row, sw, t, dw, 0);
        }
        for m in 1..inner {
            let at = |k: usize| *row.add(k) as f64;
            *t.add(2 * m) = (W2 * at(m) + W0 * at(m - 1) + W0 * at(m + 1)) as f32;
            *t.add(2 * m + 1) = (W1 * at(m) + W1 * at(m + 1)) as f32;
        }
        let mut m = inner;
        while 2 * m < dw {
            expand_cell(row, sw, t, dw, m);
            m += 1;
        }
    }
    for i in 0..dh {
        let m = i >> 1;
        let t = |k: usize| tmp.add(k * dw) as *const f32;
        let when = |on: bool, k: usize| if on { t(k) } else { core::ptr::null() };
        let out = dst.add(i * dw);
        if i & 1 == 1 {
            combine(out, dw, (W1, t(m)), &[(W1, when(m + 1 < sh, m + 1))], true);
        } else {
            combine(
                out,
                dw,
                (W2, t(m)),
                &[(W0, when(m >= 1, m.wrapping_sub(1))), (W0, when(m + 1 < sh, m + 1))],
                true,
            );
        }
    }
}

/// The sizes and offsets of a pyramid's levels over w × h.
struct Layout {
    w: [usize; MOST_LEVELS + 1],
    h: [usize; MOST_LEVELS + 1],
    off: [usize; MOST_LEVELS + 1],
    size: usize,
}

fn layout(w: usize, h: usize, levels: usize) -> Layout {
    let mut l = Layout { w: [0; 17], h: [0; 17], off: [0; 17], size: 0 };
    for k in 0..=levels {
        l.w[k] = w.div_ceil(1 << k);
        l.h[k] = h.div_ceil(1 << k);
        l.off[k] = l.size;
        l.size += l.w[k] * l.h[k];
    }
    l
}

/// The arrays of createMultiband, as 9 pointers: V, EV, the 3 accumulators, M, N, E, tmp.
struct Pyramids {
    v: *mut f32,
    ev: *mut f32,
    acc: [*mut f32; 3],
    m: *mut f32,
    n: *mut f32,
    e: *mut f32,
    tmp: *mut f32,
}

unsafe fn pyramids(p: *const u32) -> Pyramids {
    let at = |i: usize| *p.add(i) as usize as *mut f32;
    Pyramids {
        v: at(0),
        ev: at(1),
        acc: [at(2), at(3), at(4)],
        m: at(5),
        n: at(6),
        e: at(7),
        tmp: at(8),
    }
}

unsafe fn chain(buf: *mut f32, l: &Layout, levels: usize, tmp: *mut f32) {
    for k in 0..levels {
        reduce(buf.add(l.off[k]), l.w[k], l.h[k], buf.add(l.off[k + 1]), tmp);
    }
}

/// multibandBegin: the validity pyramid of a window of ew × eh cells and its expansions.
///
/// # Safety
///
/// `buffers` must point at the 9 arrays of a multiband buffer for a window at least this
/// large, `labels` at the window's.
#[wasm_bindgen]
pub unsafe fn blend_begin(buffers: *const u32, labels: *const u16, ew: usize, eh: usize, levels: usize) {
    let p = pyramids(buffers);
    let l = layout(ew, eh, levels);
    for i in 0..ew * eh {
        *p.v.add(i) = if *labels.add(i) != 0xffff { 1.0 } else { 0.0 };
    }
    chain(p.v, &l, levels, p.tmp);
    for k in 0..levels {
        expand(p.v.add(l.off[k + 1]), l.w[k + 1], l.h[k + 1], p.ev.add(l.off[k]), l.w[k], l.h[k], p.tmp);
    }
    for acc in p.acc {
        core::ptr::write_bytes(acc, 0, l.size);
    }
}

/// multibandAdd: photo j's correction over its box; `d` holds its colour differences,
/// 3 floats a box cell.
///
/// # Safety
///
/// As `blend_begin`, with the window of that call; `d` must hold the box.
#[wasm_bindgen]
pub unsafe fn blend_add(
    buffers: *const u32,
    labels: *const u16,
    d: *const f32,
    ew: usize,
    eh: usize,
    levels: usize,
    bx0: usize,
    by0: usize,
    bw: usize,
    bh: usize,
    j: u16,
) {
    let p = pyramids(buffers);
    let lay = layout(ew, eh, levels);
    let own = layout(bw, bh, levels);
    let mut i = 0;
    for r in 0..bh {
        let row = (by0 + r) * ew + bx0;
        for c in 0..bw {
            *p.m.add(i) = if *labels.add(row + c) == j { 1.0 } else { 0.0 };
            i += 1;
        }
    }
    chain(p.m, &own, levels, p.tmp);
    for ch in 0..3 {
        for i in 0..bw * bh {
            *p.n.add(i) = *d.add(3 * i + ch);
        }
        chain(p.n, &own, levels, p.tmp);
        let acc = p.acc[ch];
        for k in 0..=levels {
            let (w, h) = (own.w[k], own.h[k]);
            let (wo, ww, bo) = (lay.off[k], lay.w[k], own.off[k]);
            let (ox, oy) = (bx0 >> k, by0 >> k);
            if k < levels {
                expand(p.n.add(own.off[k + 1]), own.w[k + 1], own.h[k + 1], p.e, w, h, p.tmp);
            }
            for r in 0..h {
                for c in 0..w {
                    let bi = r * w + c;
                    let g = *p.m.add(bo + bi) as f64;
                    if g == 0.0 {
                        continue;
                    }
                    let wi = wo + (oy + r) * ww + ox + c;
                    let v = *p.v.add(wi) as f64;
                    if !(v > 0.0) {
                        continue;
                    }
                    let mut band = *p.n.add(bo + bi) as f64 / v;
                    if k < levels {
                        let ev = *p.ev.add(wi) as f64;
                        if ev > 0.0 {
                            band -= *p.e.add(bi) as f64 / ev;
                        }
                    }
                    *acc.add(wi) = (*acc.add(wi) as f64 + g * band) as f32;
                }
            }
        }
    }
}

/// multibandFinish: collapse the corrections and add them to `base` (4 floats a window
/// cell) on the labelled cells.
///
/// # Safety
///
/// As `blend_begin`, with the window of that call; `base` must hold the window.
#[wasm_bindgen]
pub unsafe fn blend_finish(buffers: *const u32, base: *mut f32, ew: usize, eh: usize, levels: usize) {
    let p = pyramids(buffers);
    let l = layout(ew, eh, levels);
    let v = p.v;
    for a in p.acc {
        for i in l.off[levels]..l.off[levels] + l.w[levels] * l.h[levels] {
            let w = *v.add(i) as f64;
            *a.add(i) = if w > 0.0 { (*a.add(i) as f64 / w) as f32 } else { 0.0 };
        }
        for k in (0..levels).rev() {
            let (w, h, o) = (l.w[k], l.h[k], l.off[k]);
            let (w1, h1, o1) = (l.w[k + 1], l.h[k + 1], l.off[k + 1]);
            for i in 0..w1 * h1 {
                *p.n.add(i) = (*a.add(o1 + i) as f64 * *v.add(o1 + i) as f64) as f32;
            }
            expand(p.n, w1, h1, p.e, w, h, p.tmp);
            for i in 0..w * h {
                let weight = *v.add(o + i) as f64;
                *a.add(o + i) = if weight > 0.0 {
                    let ev = *p.ev.add(o + i) as f64;
                    let up = if ev > 0.0 { *p.e.add(i) as f64 / ev } else { 0.0 };
                    (*a.add(o + i) as f64 / weight + up) as f32
                } else {
                    0.0
                };
            }
        }
    }
    for i in 0..ew * eh {
        if !(*v.add(i) > 0.0) {
            continue;
        }
        for ch in 0..3 {
            *base.add(4 * i + ch) = (*base.add(4 * i + ch) as f64 + *p.acc[ch].add(i) as f64) as f32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::combine;

    // Run as wasm too (crates/README.md): only there are the pairs SIMD lanes.
    #[test]
    fn the_paired_vertical_pass_gives_the_bits_of_one_cell_at_a_time() {
        let n = 9;
        let row = |k: usize| -> Vec<f32> {
            (0..n)
                .map(|i| match (i + k) % 5 {
                    0 => -0.0,
                    1 => 1.0 / 3.0 * (k as f32 + 1.0),
                    _ => ((i * 7 + k * 13) as f32 * 0.37).sin() * 1e3,
                })
                .collect()
        };
        let (a, b, c) = (row(0), row(1), row(2));
        for zeros in [false, true] {
            for missing in [false, true] {
                let second = if missing { core::ptr::null() } else { b.as_ptr() };
                let mut out = vec![0f32; n];
                unsafe {
                    combine(
                        out.as_mut_ptr(),
                        n,
                        (0.375, a.as_ptr()),
                        &[(0.25, second), (0.0625, c.as_ptr())],
                        zeros,
                    )
                };
                for i in 0..n {
                    let mut s = 0.375 * a[i] as f64;
                    if !missing {
                        s += 0.25 * b[i] as f64;
                    } else if zeros {
                        s += 0.0;
                    }
                    s += 0.0625 * c[i] as f64;
                    assert_eq!(out[i].to_bits(), (s as f32).to_bits(), "cell {i}");
                }
            }
        }
    }
}
