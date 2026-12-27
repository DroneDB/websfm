//! A tile of four queries against the database, one query per lane, with the same bits as
//! the scalar code in `lib.rs`: each query's dot product adds in the same order, and the
//! best two follow the rule of `Nn2::offer`.

use crate::{Nn2, BQ};
use core::arch::wasm32::*;

/// Database rows scored side by side: eight running sums, so that no add waits long for the
/// one before it, and the queries are read once for both rows.
const ROWS: usize = 2;

/// The four floats at `p`.
///
/// # Safety
///
/// `p` must point at four readable floats.
#[inline(always)]
unsafe fn load(p: *const f32) -> v128 {
    v128_load(p as *const v128)
}

/// Four vectors of four turned into the vectors of their lanes.
#[inline(always)]
fn transpose([a, b, c, d]: [v128; 4]) -> [v128; 4] {
    let ab0 = i32x4_shuffle::<0, 4, 1, 5>(a, b);
    let ab1 = i32x4_shuffle::<2, 6, 3, 7>(a, b);
    let cd0 = i32x4_shuffle::<0, 4, 1, 5>(c, d);
    let cd1 = i32x4_shuffle::<2, 6, 3, 7>(c, d);
    [
        i64x2_shuffle::<0, 2>(ab0, cd0),
        i64x2_shuffle::<1, 3>(ab0, cd0),
        i64x2_shuffle::<0, 2>(ab1, cd1),
        i64x2_shuffle::<1, 3>(ab1, cd1),
    ]
}

/// What the descriptors of a tile are held as, and how their dot products are taken: lane t
/// of result r is query t's with database row r.
trait Value: Copy {
    /// # Safety
    ///
    /// Every pointer must point at `dim` readable values.
    unsafe fn dots<const R: usize>(q: [*const Self; BQ], b: [*const Self; R], dim: usize) -> [v128; R];
}

impl Value for f32 {
    /// As in `dots_tile`: four partial sums run over the dimensions, are added in order,
    /// and then the dimensions past the last four.
    #[inline(always)]
    unsafe fn dots<const R: usize>(q: [*const f32; BQ], b: [*const f32; R], dim: usize) -> [v128; R] {
        let mut sums = [[f32x4_splat(0.0); BQ]; R];
        let blocks = dim - dim % 4;
        let mut k = 0;
        while k < blocks {
            let query = [load(q[0].add(k)), load(q[1].add(k)), load(q[2].add(k)), load(q[3].add(k))];
            for r in 0..R {
                let row = load(b[r].add(k));
                for t in 0..BQ {
                    sums[r][t] = f32x4_add(sums[r][t], f32x4_mul(query[t], row));
                }
            }
            k += 4;
        }
        core::array::from_fn(|r| {
            let [l0, l1, l2, l3] = transpose(sums[r]);
            let mut dot = f32x4_add(f32x4_add(f32x4_add(l0, l1), l2), l3);
            for k in blocks..dim {
                let query = f32x4(*q[0].add(k), *q[1].add(k), *q[2].add(k), *q[3].add(k));
                dot = f32x4_add(dot, f32x4_mul(query, f32x4_splat(*b[r].add(k))));
            }
            dot
        })
    }
}

/// The steps of a widened byte descriptor (the app's ÷ 512), and the widest row whose dot
/// products of such values are whole numbers of STEP² below 2^24: every float in such a
/// sum is exact, so the integer sum has the float kernel's bits.
const STEP: f32 = 1.0 / 512.0;
const EXACT_DIM: usize = 256;

impl Value for i16 {
    /// `dim` is a multiple of 8, and every value at most 255 in size.
    #[inline(always)]
    unsafe fn dots<const R: usize>(q: [*const i16; BQ], b: [*const i16; R], dim: usize) -> [v128; R] {
        let mut sums = [[i32x4_splat(0); BQ]; R];
        let mut k = 0;
        while k < dim {
            let at = |p: *const i16| v128_load(p.add(k) as *const v128);
            let query = [at(q[0]), at(q[1]), at(q[2]), at(q[3])];
            for r in 0..R {
                let row = at(b[r]);
                for t in 0..BQ {
                    sums[r][t] = i32x4_add(sums[r][t], i32x4_dot_i16x8(query[t], row));
                }
            }
            k += 8;
        }
        core::array::from_fn(|r| {
            let [l0, l1, l2, l3] = transpose(sums[r]);
            let dot = i32x4_add(i32x4_add(i32x4_add(l0, l1), l2), l3);
            f32x4_mul(f32x4_convert_i32x4(dot), f32x4_splat(STEP * STEP))
        })
    }
}

/// The values as whole steps, when every one of them is at most 255 of them and the rows
/// are of a width that integers take.
fn steps(desc: &[f32], dim: usize) -> Option<Vec<i16>> {
    if !dim.is_multiple_of(8) || dim > EXACT_DIM {
        return None;
    }
    // Allocated once at its size: the matcher's memory plan counts 2 bytes a value for it.
    let mut steps = Vec::with_capacity(desc.len());
    for &v in desc {
        let n = v / STEP;
        let whole = n as i16; // saturates, and 0 for NaN
        if whole.unsigned_abs() > 255 || f32::from(whole) != n {
            return None;
        }
        steps.push(whole);
    }
    Some(steps)
}

/// The full tiles of the queries `a` against the database `b`, into `rows` and, for the
/// cross-check, into `cols`; returns the first query left.
pub(crate) fn tiles(
    a: &[f32], b: &[f32], dim: usize, norms_a: &[f32], norms_b: &[f32],
    rows: &mut Nn2, cols: Option<&mut Nn2>,
) -> usize {
    match steps(a, dim).and_then(|a| Some((a, steps(b, dim)?))) {
        Some((a, b)) => all(&a, &b, dim, norms_a, norms_b, rows, cols),
        None => all(a, b, dim, norms_a, norms_b, rows, cols),
    }
}

fn all<T: Value>(
    a: &[T], b: &[T], dim: usize, norms_a: &[f32], norms_b: &[f32],
    rows: &mut Nn2, mut cols: Option<&mut Nn2>,
) -> usize {
    let mut q0 = 0;
    while q0 + BQ <= norms_a.len() {
        tile(a, b, dim, q0, norms_a, norms_b, rows, cols.as_deref_mut());
        q0 += BQ;
    }
    q0
}

/// What `tile` keeps in registers of its queries' best two.
struct Best {
    s1: v128,
    s2: v128,
    index: v128,
}

impl Best {
    #[inline(always)]
    fn offer(&mut self, s: v128, index: usize) {
        let first = f32x4_lt(s, self.s1);
        let second = f32x4_lt(s, self.s2);
        self.s2 = v128_bitselect(self.s1, v128_bitselect(s, self.s2, second), first);
        self.s1 = v128_bitselect(s, self.s1, first);
        self.index = v128_bitselect(i32x4_splat(index as i32), self.index, first);
    }
}

/// Queries `q0..q0 + BQ` against every database row, into `rows` and, for the cross-check,
/// into `cols`.
fn tile<T: Value>(
    a: &[T], b: &[T], dim: usize, q0: usize, norms_a: &[f32], norms_b: &[f32],
    rows: &mut Nn2, mut cols: Option<&mut Nn2>,
) {
    let n_b = norms_b.len();
    let norms_q = &norms_a[q0..q0 + BQ];
    let queries = &a[q0 * dim..(q0 + BQ) * dim];
    let b = &b[..n_b * dim];
    // SAFETY: `queries` holds BQ rows of `dim` floats and `norms_q` BQ floats; row j of `b`
    // is in range for every j < n_b.
    unsafe {
        let q: [*const T; BQ] = core::array::from_fn(|t| queries.as_ptr().add(t * dim));
        let norms_q = load(norms_q.as_ptr());
        let row = |j: usize| b.as_ptr().add(j * dim);
        let mut best = Best { s1: f32x4_splat(f32::MAX), s2: f32x4_splat(f32::MAX), index: i32x4_splat(0) };
        let mut take = |j: usize, dot: v128| {
            let twice = f32x4_mul(f32x4_splat(2.0), dot);
            best.offer(f32x4_sub(f32x4_splat(norms_b[j]), twice), j);
            if let Some(c) = cols.as_deref_mut() {
                let s = f32x4_sub(norms_q, twice);
                // Seldom does a query come among a column's best two.
                if v128_any_true(f32x4_lt(s, f32x4_splat(c.s2[j]))) {
                    let mut four = [0.0f32; BQ];
                    v128_store(four.as_mut_ptr() as *mut v128, s);
                    for (t, &v) in four.iter().enumerate() {
                        c.offer(j, v, q0 + t);
                    }
                }
            }
        };
        let mut j = 0;
        while j + ROWS <= n_b {
            let both = T::dots::<ROWS>(q, core::array::from_fn(|r| row(j + r)), dim);
            for (r, dot) in both.into_iter().enumerate() {
                take(j + r, dot);
            }
            j += ROWS;
        }
        if j < n_b {
            take(j, T::dots::<1>(q, [row(j)], dim)[0]);
        }
        store(&mut rows.s1[q0..q0 + BQ], best.s1);
        store(&mut rows.s2[q0..q0 + BQ], best.s2);
        let mut index = [0i32; BQ];
        v128_store(index.as_mut_ptr() as *mut v128, best.index);
        for (slot, &j) in rows.best[q0..q0 + BQ].iter_mut().zip(&index) {
            *slot = j as usize;
        }
    }
}

fn store(out: &mut [f32], v: v128) {
    assert!(out.len() == 4);
    // SAFETY: `out` holds 16 bytes; v128 stores are unaligned-safe on wasm.
    unsafe { v128_store(out.as_mut_ptr() as *mut v128, v) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integers_are_taken_only_where_every_float_sum_is_exact() {
        crate::report_panics::report_panics();
        let largest = 255.0 * STEP;
        assert!(steps(&[largest; 256], 256).is_some());
        // 264 of the largest products pass 2^24 steps: the float kernel rounds from there on.
        assert!(steps(&[largest; 264], 264).is_none());
        for other in [256.0 * STEP, -256.0 * STEP, 0.5 * STEP, f32::NAN, f32::INFINITY] {
            assert!(steps(&[other; 8], 8).is_none(), "{other}");
        }
    }
}
