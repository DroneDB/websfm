//! Four keypoint-window samples or DoG columns at a time, with the same bits as the scalar
//! code in `lib.rs`: every lane does the same IEEE operations in the same order, and what
//! depends on the order of the samples (the histogram sums) stays scalar.
//!
//! `atan2` and `exp` are the libm routines that Rust links into wasm, with their branches
//! as selects. A lane outside the ranges written here goes to the scalar routine. Those
//! routines come from FreeBSD's msun (e_atan2f.c, s_atanf.c, e_expf.c), and so do the
//! constants and steps of the two here:
//!
//!   Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//!   Developed at SunPro, a Sun Microsystems, Inc. business.
//!   Permission to use, copy, modify, and distribute this software is freely granted,
//!   provided that this notice is preserved.

use core::arch::wasm32::*;

#[inline(always)]
fn splat(v: f32) -> v128 {
    f32x4_splat(v)
}

#[inline(always)]
fn splat_bits(v: u32) -> v128 {
    u32x4_splat(v)
}

/// Where `mask` is set `a`, elsewhere `b`.
#[inline(always)]
fn select(mask: v128, a: v128, b: v128) -> v128 {
    v128_bitselect(a, b, mask)
}

#[inline(always)]
pub(crate) fn to_array(v: v128) -> [f32; 4] {
    let mut out = [0.0f32; 4];
    // SAFETY: `out` holds 16 bytes; v128 stores are unaligned-safe on wasm.
    unsafe { v128_store(out.as_mut_ptr() as *mut v128, v) };
    out
}

#[inline(always)]
pub(crate) fn to_ints(v: v128) -> [i32; 4] {
    let mut out = [0i32; 4];
    // SAFETY: as in `to_array`.
    unsafe { v128_store(out.as_mut_ptr() as *mut v128, v) };
    out
}

/// The four floats at `s[i..i + 4]`.
#[inline(always)]
fn load(s: &[f32], i: usize) -> v128 {
    let four = &s[i..i + 4];
    // SAFETY: `four` holds 16 bytes; v128 loads are unaligned-safe on wasm.
    unsafe { v128_load(four.as_ptr() as *const v128) }
}

/// `atanf` of the absolute values in `ax` (msun's s_atanf.c), for `ax < 2^26` and either 0
/// or a normal number.
#[inline(always)]
fn atan_abs(ax: v128) -> v128 {
    let ix = ax; // the bits of |x| are the integer the ranges are cut by
    let below = |bound: u32| i32x4_lt(ix, splat_bits(bound));

    // Argument reduction: one of five ranges, each a quotient, so one division serves all.
    let one = splat(1.0);
    let small = below(0x3ee0_0000); // |x| < 7/16
    let r0 = below(0x3f30_0000); // < 11/16
    let r1 = below(0x3f98_0000); // < 19/16
    let r2 = below(0x401c_0000); // < 39/16
    let pick = |s: v128, a: v128, b: v128, c: v128, d: v128| {
        select(small, s, select(r0, a, select(r1, b, select(r2, c, d))))
    };
    let num = pick(
        ax,
        f32x4_sub(f32x4_mul(splat(2.0), ax), one),
        f32x4_sub(ax, one),
        f32x4_sub(ax, splat(1.5)),
        splat(-1.0),
    );
    let den = pick(
        one,
        f32x4_add(splat(2.0), ax),
        f32x4_add(ax, one),
        f32x4_add(one, f32x4_mul(splat(1.5), ax)),
        ax,
    );
    let x = f32x4_div(num, den);
    // atan(0.5), atan(1), atan(1.5) and atan(inf), each in two floats.
    let by_range = |a: u32, b: u32, c: u32, d: u32| {
        select(r0, splat_bits(a), select(r1, splat_bits(b), select(r2, splat_bits(c), splat_bits(d))))
    };
    let hi = by_range(0x3eed_6338, 0x3f49_0fda, 0x3f7b_985e, 0x3fc9_0fda);
    let lo = by_range(0x31ac_3769, 0x3322_2168, 0x3314_0fb4, 0x33a2_2168);

    let z = f32x4_mul(x, x);
    let w = f32x4_mul(z, z);
    let s1 = f32x4_mul(
        z,
        f32x4_add(
            splat(3.333_332_8e-1),
            f32x4_mul(w, f32x4_add(splat(1.425_363_6e-1), f32x4_mul(w, splat(6.168_760_7e-2)))),
        ),
    );
    let s2 = f32x4_mul(
        w,
        f32x4_add(splat(-1.999_915_8e-1), f32x4_mul(w, splat(-1.064_801_74e-1))),
    );
    let xs = f32x4_mul(x, f32x4_add(s1, s2));
    let direct = f32x4_sub(x, xs);
    let reduced = f32x4_sub(hi, f32x4_sub(f32x4_sub(xs, lo), x));
    // |x| < 2^-12: atan(x) = x.
    select(below(0x3980_0000), ax, select(small, direct, reduced))
}

/// `y[i].atan2(x[i])`.
#[inline(always)]
pub(crate) fn atan2(y: v128, x: v128) -> v128 {
    let abs_mask = splat_bits(0x7fff_ffff);
    let ix = v128_and(x, abs_mask);
    let iy = v128_and(y, abs_mask);
    // Written here: x and y both normal (so neither zero, infinite nor NaN) and exponents
    // less than 26 apart.
    let normal = |v: v128| u32x4_lt(i32x4_sub(v, splat_bits(0x0080_0000)), splat_bits(0x7f00_0000));
    let gap = splat_bits(26 << 23);
    let near = v128_and(
        u32x4_ge(i32x4_add(ix, gap), iy),
        u32x4_ge(i32x4_add(iy, gap), ix),
    );
    let plain = v128_and(v128_and(normal(ix), normal(iy)), near);

    let ratio = v128_and(f32x4_div(y, x), abs_mask);
    // The quotient of two such numbers can reach 2^26 or leave the normal range.
    let fits = u32x4_lt(i32x4_sub(ratio, splat_bits(0x0080_0000)), splat_bits(0x4c80_0000 - 0x0080_0000));
    let plain = v128_and(plain, fits);
    let z = atan_abs(ratio);

    let pi = splat(core::f32::consts::PI);
    let pi_lo = splat(-8.742_278e-8);
    let neg_x = i32x4_shr(x, 31);
    let neg_y = v128_and(y, splat_bits(0x8000_0000));
    let w = f32x4_sub(z, pi_lo);
    let out = select(
        neg_x,
        select(i32x4_shr(y, 31), f32x4_sub(w, pi), f32x4_sub(pi, w)),
        v128_xor(z, neg_y),
    );
    if i32x4_all_true(plain) {
        return out;
    }
    scalar_where(v128_not(plain), out, |i, a| a[0][i].atan2(a[1][i]), [y, x])
}

/// `x[i].exp()`.
#[inline(always)]
pub(crate) fn exp(x: v128) -> v128 {
    let ax = v128_and(x, splat_bits(0x7fff_ffff));
    // Written here: 2^-14 < |x| < 87.33655, the range of the reduction and the polynomial.
    let plain = v128_and(
        u32x4_gt(ax, splat_bits(0x3900_0000)),
        u32x4_lt(ax, splat_bits(0x42ae_ac50)),
    );
    let sign = u32x4_shr(x, 31);
    let half = select(i32x4_shr(x, 31), splat(-0.5), splat(0.5));
    let far = i32x4_trunc_sat_f32x4(f32x4_add(f32x4_mul(splat(core::f32::consts::LOG2_E), x), half));
    let one_step = i32x4_sub(i32x4_sub(i32x4_splat(1), sign), sign);
    // k = 0 at |x| <= 0.5 ln2, ±1 up to 1.5 ln2, and rounded from x / ln2 beyond.
    let reduce = u32x4_gt(ax, splat_bits(0x3eb1_7218));
    let k = v128_and(reduce, select(u32x4_gt(ax, splat_bits(0x3f85_1592)), far, one_step));
    let kf = f32x4_convert_i32x4(k);
    let hi = select(reduce, f32x4_sub(x, f32x4_mul(kf, splat(6.931_457_5e-1))), x);
    let lo = v128_and(reduce, f32x4_mul(kf, splat(1.428_606_8e-6)));
    let r = select(reduce, f32x4_sub(hi, lo), x);

    let rr = f32x4_mul(r, r);
    let c = f32x4_sub(
        r,
        f32x4_mul(rr, f32x4_add(splat(1.666_662_5e-1), f32x4_mul(rr, splat(-2.766_733_3e-3)))),
    );
    let q = f32x4_div(f32x4_mul(r, c), f32x4_sub(splat(2.0), c));
    let y = f32x4_add(splat(1.0), f32x4_add(f32x4_sub(q, lo), hi));
    // y * 2^k, a normal power of two for every k of the range.
    let scaled = f32x4_mul(y, i32x4_shl(i32x4_add(k, i32x4_splat(0x7f)), 23));
    let out = select(i32x4_eq(k, i32x4_splat(0)), y, scaled);
    if i32x4_all_true(plain) {
        return out;
    }
    scalar_where(v128_not(plain), out, |i, a| a[0][i].exp(), [x, x])
}

/// `out`, with the lanes of `mask` computed by the scalar routine from `args`.
#[cold]
#[inline(never)]
fn scalar_where(mask: v128, out: v128, scalar: fn(usize, &[[f32; 4]; 2]) -> f32, args: [v128; 2]) -> v128 {
    let args = [to_array(args[0]), to_array(args[1])];
    let mut out = to_array(out);
    let bits = i32x4_bitmask(mask);
    for i in 0..4 {
        if bits & (1 << i) != 0 {
            out[i] = scalar(i, &args);
        }
    }
    load(&out, 0)
}

/// `x[i].rem_euclid(m)` for a positive `m`.
#[inline(always)]
pub(crate) fn rem_euclid(x: v128, m: f32) -> v128 {
    let mm = splat(m);
    let ax = f32x4_abs(x);
    // fmod(x, m) is x below m and, below 2m, |x| - m (exact) with the sign of x, -0 included.
    let once = f32x4_ge(ax, mm);
    let sign = v128_and(x, splat_bits(0x8000_0000));
    let r = select(once, v128_or(f32x4_sub(ax, mm), sign), x);
    let out = select(f32x4_lt(r, splat(0.0)), f32x4_add(r, mm), r);
    let plain = f32x4_lt(ax, splat(2.0 * m));
    if i32x4_all_true(plain) {
        return out;
    }
    scalar_where(v128_not(plain), out, |i, a| a[0][i].rem_euclid(a[1][i]), [x, mm])
}

/// The central differences of `gauss` at the four pixels from `p` on.
#[inline(always)]
pub(crate) fn gradients(gauss: &[f32], w: usize, p: usize) -> (v128, v128) {
    (
        f32x4_sub(load(gauss, p + 1), load(gauss, p - 1)),
        f32x4_sub(load(gauss, p + w), load(gauss, p - w)),
    )
}

/// `(dx + i) as f32 - offset` for the four columns from `dx` on.
#[inline(always)]
pub(crate) fn columns(dx: i32, offset: f32) -> v128 {
    f32x4_sub(
        f32x4_convert_i32x4(i32x4_add(i32x4_splat(dx), i32x4(0, 1, 2, 3))),
        splat(offset),
    )
}

/// The scale-space extrema among the columns `x..x + 4` of row `y` of `dog[s]`, as a bit
/// per lane: not below the threshold, and above or below all of the 26 neighbours.
#[inline]
pub(crate) fn extrema(dog: &[Vec<f32>], w: usize, s: usize, y: usize, x: usize, threshold: f32) -> u8 {
    let p = y * w + x;
    let v = load(&dog[s], p);
    let candidate = v128_not(f32x4_lt(f32x4_abs(v), splat(threshold)));
    if !v128_any_true(candidate) {
        return 0;
    }
    // The lanes that some neighbour rules out as a maximum, and as a minimum.
    let mut not_max = v128_not(candidate);
    let mut not_min = v128_not(candidate);
    let mut compare = |layer: &[f32], q: usize| {
        let n = load(layer, q);
        not_max = v128_or(not_max, f32x4_ge(n, v));
        not_min = v128_or(not_min, f32x4_le(n, v));
        i32x4_all_true(v128_and(not_max, not_min))
    };
    for (ds, layer) in dog[s - 1..=s + 1].iter().enumerate() {
        for row in [p - w, p, p + w] {
            for q in [row - 1, row, row + 1] {
                if !(ds == 1 && q == p) && compare(layer, q) {
                    return 0;
                }
            }
        }
    }
    i32x4_bitmask(v128_not(v128_and(not_max, not_min)))
}

/// Sixteen taps' sums at once: four accumulators, so no add waits for the one before it.
/// `at(i)` is where tap `i` reads; every lane adds the taps in order, from zero.
///
/// # Safety
///
/// `at(i)` must point at 16 readable floats for every tap.
#[inline(always)]
unsafe fn taps16(k: &[f32], at: impl Fn(usize) -> *const f32, out: *mut f32) {
    let mut a = [splat(0.0); 4];
    for (i, &kv) in k.iter().enumerate() {
        let p = at(i);
        let kv = splat(kv);
        for (j, acc) in a.iter_mut().enumerate() {
            *acc = f32x4_add(*acc, f32x4_mul(v128_load(p.add(4 * j) as *const v128), kv));
        }
    }
    for (j, acc) in a.into_iter().enumerate() {
        v128_store(out.add(4 * j) as *mut v128, acc);
    }
}

/// The interior of the horizontal blur pass, 16 columns at a time from `radius` on; returns
/// the first column left. `k` has `2 * radius + 1` taps.
pub(crate) fn conv_row16(row: &[f32], out: &mut [f32], k: &[f32], radius: usize) -> usize {
    assert!(out.len() == row.len() && k.len() == 2 * radius + 1);
    let mut x = radius;
    while x + 16 + radius <= row.len() {
        // SAFETY: tap i reads row[x - radius + i ..][..16], whose end is at most
        // x + radius + 16, and `out` takes 16 floats at x.
        unsafe {
            let ps = row.as_ptr().add(x - radius);
            taps16(k, |i| ps.add(i), out.as_mut_ptr().add(x));
        }
        x += 16;
    }
    x
}

/// The vertical blur pass of one row, 16 columns at a time; returns the first column left.
/// `rows[i]` is where tap `i`'s source row starts in `src`.
pub(crate) fn conv_columns16(src: &[f32], rows: &[usize], k: &[f32], out: &mut [f32]) -> usize {
    assert!(rows.len() == k.len() && rows.iter().all(|&r| r + out.len() <= src.len()));
    let mut x = 0;
    while x + 16 <= out.len() {
        // SAFETY: every row holds `out.len()` floats of `src`, and x + 16 is within that.
        unsafe {
            let ps = src.as_ptr().add(x);
            taps16(k, |i| ps.add(rows[i]), out.as_mut_ptr().add(x));
        }
        x += 16;
    }
    x
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::report_panics::report_panics;

    /// The bits of each lane against the scalar routine's, for every four values of `xs`.
    fn check(xs: impl Iterator<Item = u32>, lanes: impl Fn(v128) -> v128, scalar: impl Fn(f32) -> f32) {
        let mut four = [0.0f32; 4];
        let mut n = 0;
        let compare = |four: &[f32; 4]| {
            let got = to_array(lanes(load(four, 0)));
            for i in 0..4 {
                let want = scalar(four[i]);
                assert!(
                    got[i].to_bits() == want.to_bits(),
                    "input {:#010x}: lanes {:#010x}, scalar {:#010x}",
                    four[i].to_bits(), got[i].to_bits(), want.to_bits()
                );
            }
        };
        for x in xs {
            four[n] = f32::from_bits(x);
            n += 1;
            if n == 4 {
                compare(&four);
                n = 0;
            }
        }
        if n > 0 {
            compare(&four);
        }
    }

    /// Zeros, subnormals, the limits of the routines' ranges, infinities and NaNs.
    fn edges() -> Vec<u32> {
        let near = [
            0, 0x0080_0000, 0x3900_0000, 0x3980_0000, 0x3eb1_7218, 0x3ee0_0000, 0x3f30_0000, 0x3f80_0000,
            0x3f85_1592, 0x3f98_0000, 0x401c_0000, 0x40c9_0fdb, 0x4149_0fdb, 0x42ae_ac50, 0x42b1_7218,
            0x42cf_f1b5, 0x4c80_0000, 0x7f7f_ffff, 0x7f80_0000, 0x7fc0_0000,
        ];
        near.iter()
            .flat_map(|&b| (-9i64..=9).map(move |d| (b as i64 + d).clamp(0, 0x7fff_ffff) as u32))
            .flat_map(|b| [b, b | 0x8000_0000])
            .collect()
    }

    #[test]
    fn lanes_match_the_scalar_routines() {
        report_panics();
        // Every 1021st float, and the edges. A stride of 1 takes all of them, in minutes.
        let floats = || (0..=u32::MAX / 1021).map(|i| i * 1021).chain(edges());
        // atan2(y, 1) is atanf(y): every reduction range and the polynomial.
        check(floats(), |y| atan2(y, splat(1.0)), |y| y.atan2(1.0));
        check(floats(), |y| atan2(y, splat(-1.0)), |y| y.atan2(-1.0));
        check(floats(), exp, f32::exp);
        let tau = 2.0 * core::f32::consts::PI;
        check(floats(), |x| rem_euclid(x, tau), |x| x.rem_euclid(tau));
    }

    #[test]
    fn atan2_of_any_pair_matches() {
        report_panics();
        let mut s = 0x2545_f491u32;
        let mut next = move || {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            s
        };
        let edges = edges();
        let mut pairs: Vec<(u32, u32)> = edges.iter().flat_map(|&y| edges.iter().map(move |&x| (y, x))).collect();
        for _ in 0..1_000_000 {
            // Any two floats, and two of like size, as image gradients are.
            let (a, b) = (next(), next());
            pairs.push((a, b));
            pairs.push((a & 0x803f_ffff | 0x3d80_0000, b & 0x81ff_ffff | 0x3c00_0000));
        }
        for p in pairs.chunks(4) {
            let mut y = [0.0f32; 4];
            let mut x = [0.0f32; 4];
            for (i, &(a, b)) in p.iter().enumerate() {
                (y[i], x[i]) = (f32::from_bits(a), f32::from_bits(b));
            }
            let got = to_array(atan2(load(&y, 0), load(&x, 0)));
            for i in 0..p.len() {
                assert_eq!(got[i].to_bits(), y[i].atan2(x[i]).to_bits(), "atan2({:e}, {:e})", y[i], x[i]);
            }
        }
    }
}
