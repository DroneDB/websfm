//! Data parallelism of the solve, with one code path for both builds. (Vendored patch.)
//!
//! With the `threads` feature the work runs on the rayon pool that is current; without it,
//! or on a pool of one, in loops on the calling thread. The result is the same bits either
//! way, for any number of threads: every output has one writer, and every sum takes its
//! terms in the order a loop takes them. What a thread writes into is made on the calling
//! thread beforehand: a worker that cannot allocate would leave the caller waiting.

/// The threads the work is spread over.
pub fn threads() -> usize {
    #[cfg(feature = "threads")]
    return rayon::current_num_threads();
    #[cfg(not(feature = "threads"))]
    1
}

/// `f(i, &mut items[i])` for every i.
pub fn for_each_mut<T: Send>(items: &mut [T], f: impl Fn(usize, &mut T) + Sync) {
    #[cfg(feature = "threads")]
    if threads() > 1 {
        use rayon::prelude::*;
        return items.par_iter_mut().enumerate().for_each(|(i, item)| f(i, item));
    }
    for (i, item) in items.iter_mut().enumerate() {
        f(i, item);
    }
}

/// `f(first, part)` for consecutive parts of `len` elements of `items`, `first` being the
/// index of a part's first element.
#[cfg(feature = "threads")]
pub fn for_each_part<T: Send>(items: &mut [T], len: usize, f: impl Fn(usize, &mut [T]) + Sync) {
    use rayon::prelude::*;
    items.par_chunks_mut(len).enumerate().for_each(|(i, part)| f(i * len, part));
}

/// The items [`in_order`] makes before it takes them.
#[cfg(feature = "threads")]
const BATCH: usize = 4096;

/// `make(i, slot)` for every i in 0..n, and `take(i, slot)` on the calling thread in index
/// order: what one loop doing both gives. `take` leaves the slot ready for another item.
pub fn in_order<S: Send>(
    n: usize,
    mut slot: impl FnMut() -> S,
    make: impl Fn(usize, &mut S) + Sync,
    mut take: impl FnMut(usize, &mut S),
) {
    #[cfg(feature = "threads")]
    if threads() > 1 {
        let mut slots: Vec<S> = (0..n.min(BATCH)).map(|_| slot()).collect();
        for first in (0..n).step_by(BATCH) {
            let batch = &mut slots[..BATCH.min(n - first)];
            for_each_mut(batch, |i, s| make(first + i, s));
            for (i, s) in batch.iter_mut().enumerate() {
                take(first + i, s);
            }
        }
        return;
    }
    let mut s = slot();
    for i in 0..n {
        make(i, &mut s);
        take(i, &mut s);
    }
}

/// One `T` for each thread, for scratch that the items of a thread reuse.
pub struct PerThread<T> {
    #[cfg(feature = "threads")]
    of: Vec<std::sync::Mutex<T>>,
    #[cfg(not(feature = "threads"))]
    of: std::sync::Mutex<T>,
}

impl<T> PerThread<T> {
    pub fn new(mut make: impl FnMut() -> T) -> Self {
        Self {
            #[cfg(feature = "threads")]
            of: (0..threads()).map(|_| std::sync::Mutex::new(make())).collect(),
            #[cfg(not(feature = "threads"))]
            of: std::sync::Mutex::new(make()),
        }
    }

    /// `f` with the calling thread's own.
    pub fn with<R>(&self, f: impl FnOnce(&mut T) -> R) -> R {
        #[cfg(feature = "threads")]
        let own = &self.of[rayon::current_thread_index().unwrap_or(0) % self.of.len()];
        #[cfg(not(feature = "threads"))]
        let own = &self.of;
        f(&mut own.lock().unwrap_or_else(|e| e.into_inner()))
    }
}
