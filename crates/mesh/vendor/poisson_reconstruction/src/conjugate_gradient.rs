#[cfg(feature = "threads")]
use crate::par;
use crate::Real;
use na::DVector;
use nalgebra_sparse::CscMatrix;

/// Relative residual at which the solve stops early: `‖r‖ ≤ REL_TOL · ‖b‖`.
pub const REL_TOL: Real = 1e-6;

/// Solve `a·x = b` in place (`b` becomes `x`) by conjugate gradient, at most `niters`
/// iterations. Returns the number of iterations run.
///
/// (Vendored patch.) Upstream started from `x₀ = b` — the right-hand side, a vector of
/// divergences with nothing to do with the solution — and ran a fixed 10 iterations,
/// which cannot wash that guess out. On a clean, 8000-sample unit sphere at depth 6 the
/// extracted surface then had 444 components with 47 % of its area off the sphere
/// (vertex-radius RMS 0.094): the leftover residual is closed, cell-sized ripples of the
/// implicit function, the "rounded cube" blobs of the 2026-10-07 eagle mesh. Starting
/// from `x₀ = b` it takes ~100 iterations to reach RMS 0.0004; from `x₀ = 0` the
/// cascadic multigrid (each layer solves only the residual the coarser ones left) gets
/// there in ≤ 10, and the tolerance stop ends it early. Measured 2026-10-07, see the
/// crate's `sweep_cg_iterations`.
///
/// On several threads `a` is left transposed.
pub fn solve_conjugate_gradient(a: &mut CscMatrix<Real>, b: &mut DVector<Real>, niters: usize) -> usize {
    let mut r = b.clone();
    let bb = r.dot(&r);
    b.fill(0.0);
    if !(bb > 0.0) {
        return 0;
    }
    #[cfg(feature = "threads")]
    let threaded = par::threads() > 1;
    #[cfg(feature = "threads")]
    if threaded {
        transpose(a);
    }
    let stop = REL_TOL * REL_TOL * bb;
    let mut p = r.clone();
    let mut prev_rr = bb;

    for it in 0..niters {
        if prev_rr <= stop {
            return it;
        }
        #[cfg(feature = "threads")]
        let ap = if threaded { gather(a, &p) } else { scatter(a, &p) };
        #[cfg(not(feature = "threads"))]
        let ap = scatter(a, &p);
        let pap = p.dot(&ap);
        if !(pap > 0.0) {
            return it; // lost positive-definiteness numerically — keep what we have
        }
        let alpha = prev_rr / pap;
        b.axpy(alpha, &p, 1.0);
        r.axpy(-alpha, &ap, 1.0);
        let rr = r.dot(&r);
        let beta = rr / prev_rr;
        prev_rr = rr;
        p.axpy(1.0, &r, beta);
    }
    niters
}

/// `a · p` on several threads. (Vendored patch.) `a` holds the transposed values
/// ([`transpose`]), so its column `i` is row `i` of the matrix: each row is gathered by one
/// thread, its terms in column order, as the product of one thread adds them: the same bits.
#[cfg(feature = "threads")]
fn gather(a: &CscMatrix<Real>, p: &DVector<Real>) -> DVector<Real> {
    let mut y = DVector::zeros(a.nrows());
    let (offsets, rows, values) = a.csc_data();
    let p = p.as_slice();
    par::for_each_part(y.as_mut_slice(), 1024, |first, part| {
        for (i, out) in (first..).zip(part) {
            let row = offsets[i]..offsets[i + 1];
            for (&k, &v) in rows[row.clone()].iter().zip(&values[row]) {
                *out += v * p[k];
            }
        }
    });
    y
}

/// Transposes, in place, a matrix whose pattern is symmetric. The one of the solve is, but
/// its two halves differ in last bits, as each was summed over the points of its column's
/// node.
#[cfg(feature = "threads")]
fn transpose(a: &mut CscMatrix<Real>) {
    let n = a.ncols();
    let (offsets, rows, values) = a.csc_data_mut();
    // Of each column, the next entry below the diagonal that has no partner yet. The
    // columns to its right meet them in order.
    let mut next: Vec<usize> = (0..n)
        .map(|i| offsets[i] + rows[offsets[i]..offsets[i + 1]].partition_point(|&r| r <= i))
        .collect();
    for k in 0..n {
        let column = rows.iter().enumerate().take(offsets[k + 1]).skip(offsets[k]);
        for (at, &i) in column.take_while(|&(_, &i)| i < k) {
            values.swap(at, next[i]);
            next[i] += 1;
        }
    }
}

/// `a · p` on one thread, column by column, so each element takes its terms in column order.
/// (Vendored patch.) The same sums as nalgebra-sparse's product, which takes a view of a row
/// for every entry of the matrix.
fn scatter(a: &CscMatrix<Real>, p: &DVector<Real>) -> DVector<Real> {
    let mut y = DVector::zeros(a.nrows());
    let (offsets, rows, values) = a.csc_data();
    let out = y.as_mut_slice();
    for (k, &x) in p.as_slice().iter().enumerate() {
        let column = offsets[k]..offsets[k + 1];
        for (&i, &v) in rows[column.clone()].iter().zip(&values[column]) {
            out[i] += v * x;
        }
    }
    y
}
