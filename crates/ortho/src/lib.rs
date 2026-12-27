//! The per-cell work of the orthophoto mosaic (src/core/products): the label pass, the
//! colour and ring samples, what is read of each photo, the chamfer distances and the
//! multiband pyramids.
//!
//! Every function gives the bits of its JavaScript (orthoMosaic.js, orthoCrops.js,
//! multiband.js, core/sfm/displayFrame.js): the same operations in the same order, in f64
//! where the JavaScript computes in doubles, rounded to f32 where it stores into a
//! Float32Array. What an engine may choose the bits of (Math.pow, Math.hypot and the
//! trigonometry) is computed by the JavaScript and handed in, or the JavaScript keeps the
//! case. No function allocates: all memory is the caller's, so its views stay attached.

mod camera;
mod labels;
mod lanes;
mod paint;
mod pyramid;

use wasm_bindgen::prelude::wasm_bindgen;

/// Memory for the caller's arrays: one block a worker, in which the caller lays them out,
/// grown by `release` and `alloc`. → null where there is none of that size.
#[wasm_bindgen]
pub fn alloc(bytes: usize) -> *mut u8 {
    let mut block: Vec<u64> = Vec::new();
    if block.try_reserve_exact(bytes / 8 + 2).is_err() {
        return core::ptr::null_mut();
    }
    let at = block.as_mut_ptr() as *mut u8;
    core::mem::forget(block);
    at
}

/// Give the block of `alloc(bytes)` back.
///
/// # Safety
///
/// `at` and `bytes` must be those of an `alloc` not yet released.
#[wasm_bindgen]
pub unsafe fn release(at: *mut u8, bytes: usize) {
    drop(Vec::from_raw_parts(at as *mut u64, 0, bytes / 8 + 2));
}
