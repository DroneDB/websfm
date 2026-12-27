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

use std::alloc::Layout;
use wasm_bindgen::prelude::wasm_bindgen;

const ALIGN: usize = 16;

/// Memory for the caller's arrays: one block a worker, in which the caller lays them out,
/// grown by `release` and `alloc`. → 16-byte aligned, or null where there is none of that
/// size (`bytes` is not 0).
#[wasm_bindgen]
pub fn alloc(bytes: usize) -> *mut u8 {
    match Layout::from_size_align(bytes, ALIGN) {
        // SAFETY: the layout has a size, as the caller never asks for none
        Ok(layout) if bytes > 0 => unsafe { std::alloc::alloc(layout) },
        _ => core::ptr::null_mut(),
    }
}

/// Give the block of `alloc(bytes)` back.
///
/// # Safety
///
/// `at` and `bytes` must be those of an `alloc` not yet released.
#[wasm_bindgen]
pub unsafe fn release(at: *mut u8, bytes: usize) {
    std::alloc::dealloc(at, Layout::from_size_align_unchecked(bytes, ALIGN));
}
