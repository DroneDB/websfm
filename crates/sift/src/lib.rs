use wasm_bindgen::prelude::*;

#[cfg(target_feature = "simd128")]
mod lanes;
#[cfg(test)]
#[path = "../../report_panics.rs"]
mod report_panics;

const N_HIST: usize = 4;   // 4×4 spatial grid
const N_ORI:  usize = 8;   // 8 orientation bins per cell
const DESC_LEN: usize = N_HIST * N_HIST * N_ORI; // 128

/// Values per keypoint without its descriptor: x, y, scale, response, angle.
const POINT_STRIDE: usize = 5;

/// Output stride per keypoint: x, y, scale, response, angle, desc[128]
const STRIDE: usize = POINT_STRIDE + DESC_LEN; // 133

/// Near-duplicate suppression radius (input pixels). A strong blob fires as a DoG
/// extremum at several adjacent scale levels and again in the next octave; mapped
/// back through the octave scale factor those land several keypoints within a pixel
/// of each other. Keep only the strongest at each visual location.
const DEDUP_RADIUS_PX: f32 = 2.0;

/// A secondary orientation-histogram peak becomes its own keypoint when it reaches
/// this fraction of the dominant peak (Lowe 2004 §5; VLFeat and COLMAP use 0.8).
const ORI_PEAK_RATIO: f32 = 0.8;
/// Hard ceiling on orientations per extremum (the smoothed histogram rarely has more).
const MAX_ORIENTATIONS: usize = 4;

/// Detect SIFT keypoints and compute 128-d descriptors.
///
/// `max_orientations` (1..=4; 0 is treated as 1): every scale-space extremum yields
/// its dominant orientation plus up to `max_orientations - 1` further histogram peaks
/// within ORI_PEAK_RATIO of it, each as a separate keypoint with its own descriptor at
/// the SAME x, y, scale and response ("siblings"). 1 reproduces the single-orientation
/// detector exactly. Siblings count toward `max_keypoints` and the counts below, as in
/// COLMAP (`max_num_orientations`, default 2).
///
/// Returns a flat `Float32Array` with `STRIDE` (133) values per keypoint:
/// `[x, y, scale, response, angle, d0..d127, ...]`
/// where `x`/`y` are in input-image pixel coordinates, followed by TWO trailing
/// values: `raw_found` = keypoints surviving near-duplicate suppression but *before*
/// the `max_keypoints` cap (so callers can report how many were dropped to the cap),
/// then `suppressed` = keypoints dropped as near-duplicate positions (multiple
/// scale/octave DoG extrema collapsing onto one visual location). A degenerate input
/// (zero-size / short buffer) returns an empty vec; a valid image with no extrema
/// returns `[0.0, 0.0]`. Parse as `kept = floor((len - 2) / STRIDE)`,
/// `raw = flat[len-2]`, `suppressed = flat[len-1]`.
///
/// `subpixel`: describe each keypoint at its refined sub-pixel position, test it for an
/// edge at the sample refinement converged at, and keep one keypoint per converged sample
/// (`window_anchor`). Off: the windows on the truncated pixel and the discrete extremum's
/// sample, as before; the app's `siftSubpixel` tuning flag picks it while it is measured.
#[wasm_bindgen]
pub fn detect_sift(
    rgba: &[u8],
    width: usize,
    height: usize,
    contrast_threshold: f32,
    max_keypoints: usize,
    max_orientations: usize,
    subpixel: bool,
) -> Vec<f32> {
    let found = detect(rgba, width, height, contrast_threshold, max_orientations, subpixel);
    let Some(suppressed) = found.suppressed else { return Vec::new() };
    let raw_found = found.kps.len(); // post-dedup, before the max_keypoints cap
    let kept = if max_keypoints > 0 { raw_found.min(max_keypoints) } else { raw_found };

    let mut out = Vec::with_capacity(kept * STRIDE + 2);
    for (i, k) in found.kps[..kept].iter().enumerate() {
        out.extend_from_slice(&k.values());
        found.describe_into(i, &mut out);
    }
    out.push(raw_found as f32); // trailing sentinels: post-dedup count …
    out.push(suppressed as f32); // … then near-duplicates suppressed
    out
}

/// The keypoints of one image without descriptors, and what describing them takes: the
/// Gaussian layers a keypoint can lie on, about 16 bytes a pixel of the image. A caller
/// that keeps only some keypoints chooses from `points`, describes those with `describe`
/// and then calls `free`.
#[wasm_bindgen]
pub struct Detection {
    /// Near-duplicates suppressed, strongest response first.
    kps: Vec<Kp>,
    octaves: Vec<Octave>,
    /// How many near-duplicates were dropped; None for a degenerate input.
    suppressed: Option<usize>,
    subpixel: bool,
}

/// `detect_sift` up to the descriptors: every keypoint, with no cap (same parameters).
#[wasm_bindgen]
pub fn detect(
    rgba: &[u8],
    width: usize,
    height: usize,
    contrast_threshold: f32,
    max_orientations: usize,
    subpixel: bool,
) -> Detection {
    if width == 0 || height == 0 || rgba.len() < width * height * 4 {
        return Detection { kps: Vec::new(), octaves: Vec::new(), suppressed: None, subpixel };
    }

    let gray = to_gray(rgba, width, height);
    let max_orientations = max_orientations.clamp(1, MAX_ORIENTATIONS);
    let (mut kps, octaves) =
        sift_keypoints(&gray, width, height, contrast_threshold, max_orientations, subpixel);
    let detected = kps.len(); // total extrema, before dedup and before any cap

    // Response-desc first so near-duplicate suppression keeps the strongest at each
    // location, then feeds a cap the best survivors.
    kps.sort_by(|a, b| b.response.partial_cmp(&a.response).unwrap_or(std::cmp::Ordering::Equal));
    let kps = suppress_duplicate_positions(kps, DEDUP_RADIUS_PX);
    let suppressed = Some(detected - kps.len());
    Detection { kps, octaves, suppressed, subpixel }
}

#[wasm_bindgen]
impl Detection {
    /// `[x, y, scale, response, angle]` per keypoint in `detect_sift`'s order, then the
    /// same two trailing values; empty for a degenerate input.
    pub fn points(&self) -> Vec<f32> {
        let Some(suppressed) = self.suppressed else { return Vec::new() };
        let mut out = Vec::with_capacity(self.kps.len() * POINT_STRIDE + 2);
        for k in &self.kps {
            out.extend_from_slice(&k.values());
        }
        out.push(self.kps.len() as f32);
        out.push(suppressed as f32);
        out
    }

    /// The descriptors of the keypoints at `indices` (positions in `points`), 128 values
    /// each, in the order of `indices`.
    pub fn describe(&self, indices: &[u32]) -> Vec<f32> {
        let mut out = Vec::with_capacity(indices.len() * DESC_LEN);
        for &i in indices {
            self.describe_into(i as usize, &mut out);
        }
        out
    }
}

impl Detection {
    /// Appends keypoint `i`'s descriptor. Not inlined, so `detect_sift` and `describe` run
    /// the same compiled code (the app warms it up through one of them).
    #[inline(never)]
    fn describe_into(&self, i: usize, out: &mut Vec<f32>) {
        let k = &self.kps[i];
        let o = &self.octaves[k.octave as usize];
        // Back to the octave's pixels: exact, the factor is a power of two.
        let f = (1usize << k.octave) as f32;
        out.extend_from_slice(&compute_descriptor::<true>(
            &o.layers[k.layer as usize - 1],
            o.w,
            o.h,
            k.x / f,
            k.y / f,
            k.scale / f,
            k.angle,
            self.subpixel,
        ));
    }
}

/// Drop near-duplicate keypoints: for a response-desc–sorted list, keep a keypoint
/// only when no already-kept (stronger) one lies within `radius` px. A spatial hash
/// (cell = `radius`) keeps this ~O(n): a candidate only compares against kept points
/// in its own and adjacent cells. See `DEDUP_RADIUS_PX` for why duplicates arise.
///
/// Orientation siblings (same extremum => bit-identical x, y, scale) are NOT
/// duplicates of each other: a sibling is kept iff no NON-sibling within `radius` was
/// kept, so the siblings of a suppressed extremum go with it. The stable response
/// sort keeps the dominant orientation ahead of its siblings (equal response).
fn suppress_duplicate_positions(kps: Vec<Kp>, radius: f32) -> Vec<Kp> {
    if kps.is_empty() {
        return kps;
    }
    let r2 = radius * radius;
    let cell = radius.max(1.0);
    let mut grid: std::collections::HashMap<(i32, i32), Vec<usize>> =
        std::collections::HashMap::new();
    let mut kept: Vec<Kp> = Vec::with_capacity(kps.len());
    for kp in kps {
        let cx = (kp.x / cell).floor() as i32;
        let cy = (kp.y / cell).floor() as i32;
        let mut dup = false;
        'search: for gx in cx - 1..=cx + 1 {
            for gy in cy - 1..=cy + 1 {
                if let Some(idxs) = grid.get(&(gx, gy)) {
                    for &i in idxs {
                        if is_sibling(&kept[i], &kp) { continue; }
                        let dx = kept[i].x - kp.x;
                        let dy = kept[i].y - kp.y;
                        if dx * dx + dy * dy <= r2 {
                            dup = true;
                            break 'search;
                        }
                    }
                }
            }
        }
        if dup {
            continue;
        }
        let idx = kept.len();
        grid.entry((cx, cy)).or_default().push(idx);
        kept.push(kp);
    }
    kept
}

/// Same extremum, different orientation: x, y and scale are copied verbatim from one
/// refined extremum, so exact float equality is the identity test.
fn is_sibling(a: &Kp, b: &Kp) -> bool {
    a.x == b.x && a.y == b.y && a.scale == b.scale
}

struct Kp {
    x:        f32,
    y:        f32,
    scale:    f32,
    response: f32,
    angle:    f32,
    /// Where its windows are read: the octave, and the Gaussian layer in it.
    octave:   u8,
    layer:    u8,
}

impl Kp {
    fn values(&self) -> [f32; POINT_STRIDE] {
        [self.x, self.y, self.scale, self.response, self.angle]
    }
}

/// One octave's Gaussian layers that a keypoint can lie on: `layers[s - 1]` is level `s`.
struct Octave {
    w: usize,
    h: usize,
    layers: Vec<Vec<f32>>,
}

// ── Image helpers ─────────────────────────────────────────────────────────────

fn to_gray(rgba: &[u8], w: usize, h: usize) -> Vec<f32> {
    let mut g = vec![0f32; w * h];
    for i in 0..w * h {
        let r  = rgba[i * 4]     as f32;
        let gr = rgba[i * 4 + 1] as f32;
        let b  = rgba[i * 4 + 2] as f32;
        g[i] = (0.299 * r + 0.587 * gr + 0.114 * b) / 255.0;
    }
    g
}

fn clampi(v: i32, lo: i32, hi: i32) -> i32 {
    v.max(lo).min(hi)
}

/// The Gaussian blurs that build an octave's scale space, each as the bits of its taps from
/// the centre outwards. Entry 0 (σ = 1.6) blurs the input image; entry i makes level i from
/// level i-1, by the increment σ_{i-1}·sqrt(k² - 1), where σ_i = 1.6·k^i and k = 2^(1/3).
///
/// Written out because the compiler evaluates `powi` and `exp` of constants itself or
/// leaves them to the program, as it happens to inline, and the two differ in the last bit:
/// computed here, a change elsewhere in the crate would change the keypoints.
#[rustfmt::skip]
const BLUR_TAPS: [&[u32]; 6] = [
    &[0x3e7f71ed, 0x3e521f94, 0x3de9e70b, 0x3d302d50, 0x3c33935a, 0x3af7b3a7],
    &[0x3ea6987f, 0x3e6ef0c0, 0x3db03dbd, 0x3c85b46c, 0x3ad0a8d5],
    &[0x3e843e83, 0x3e568151, 0x3de4daf7, 0x3d2099b2, 0x3c144297, 0x3ab40ceb],
    &[0x3e520482, 0x3e380e39, 0x3df7c68d, 0x3d8017be, 0x3ccb70b7, 0x3bf82989, 0x3ae87fb9],
    &[0x3e26a622, 0x3e195b36, 0x3def0450, 0x3d9dbbba, 0x3d304c2b, 0x3ca6dd9d, 0x3c05bf5e, 0x3b3590ac,
      0x3a50b9ea],
    &[0x3e044a5b, 0x3dfb1518, 0x3dd69487, 0x3da52665, 0x3d64ef79, 0x3d0ee67b, 0x3ca0a81c, 0x3c22a8e2,
      0x3b944fe9, 0x3af39143, 0x3a341d27],
];

/// The whole kernel of `BLUR_TAPS[level]`: its taps mirrored about the centre.
fn blur_kernel(level: usize) -> Vec<f32> {
    let half = BLUR_TAPS[level];
    half[1..].iter().rev().chain(half).map(|&bits| f32::from_bits(bits)).collect()
}

/// The vertical blur pass of one row: `out[x]` sums `src[rows[i] + x] * k[i]` over the taps.
/// Contiguous in `x`, so 16 columns at a time stay in registers while the taps run over
/// them. (The naive `for y { for x { for ki } }` loop strides by `w` on its innermost index
/// and LLVM will not vectorise it.)
fn conv_columns(src: &[f32], rows: &[usize], k: &[f32], out: &mut [f32]) {
    #[cfg(target_feature = "simd128")]
    let done = lanes::conv_columns16(src, rows, k, out);
    #[cfg(not(target_feature = "simd128"))]
    let done = 0;
    for x in done..out.len() {
        let mut acc = 0.0f32;
        for (&row, &kv) in rows.iter().zip(k) {
            acc += src[row + x] * kv;
        }
        out[x] = acc;
    }
}

/// One clamp-to-edge convolution tap sum at `x` — used only for the ≤`radius`
/// border columns, where the clamp makes the read index data-dependent.
fn conv_clamped(row: &[f32], w: usize, x: usize, k: &[f32], radius: usize) -> f32 {
    let mut acc = 0.0f32;
    for (ki, &kv) in k.iter().enumerate() {
        let sx = clampi(x as i32 + ki as i32 - radius as i32, 0, w as i32 - 1) as usize;
        acc += row[sx] * kv;
    }
    acc
}

/// Horizontal convolution of the interior columns `radius..w-radius`, where every
/// tap is in-bounds and the clamp drops out — so the window reads are contiguous and
/// vectorise 4 output columns at a time. Border columns are the caller's job.
#[cfg(target_feature = "simd128")]
fn conv_row_interior(row: &[f32], out: &mut [f32], k: &[f32], radius: usize) {
    use core::arch::wasm32::*;
    let w = row.len();
    if w < 2 * radius + 1 {
        return; // no interior; caller's border sweep covers the whole row
    }
    let hi = w - radius;
    let n4 = radius + ((hi - radius) & !3);
    let first = lanes::conv_row16(row, out, k, radius);
    unsafe {
        let ps = row.as_ptr();
        let po = out.as_mut_ptr();
        let mut x = first;
        while x < n4 {
            let base = x - radius;
            let mut acc = f32x4_splat(0.0);
            for (ki, &kv) in k.iter().enumerate() {
                // Widest read is base+ki+3 ≤ (n4-4-radius)+2·radius+3 ≤ w-1.
                acc = f32x4_add(
                    acc,
                    f32x4_mul(v128_load(ps.add(base + ki) as *const v128), f32x4_splat(kv)),
                );
            }
            v128_store(po.add(x) as *mut v128, acc);
            x += 4;
        }
    }
    for x in n4..hi {
        let mut acc = 0.0f32;
        for (ki, &kv) in k.iter().enumerate() {
            acc += row[x - radius + ki] * kv;
        }
        out[x] = acc;
    }
}

/// Scalar fallback (native `cargo test`/`cargo check`; no simd128 feature).
#[cfg(not(target_feature = "simd128"))]
fn conv_row_interior(row: &[f32], out: &mut [f32], k: &[f32], radius: usize) {
    let w = row.len();
    if w < 2 * radius + 1 {
        return;
    }
    for x in radius..w - radius {
        let mut acc = 0.0f32;
        for (ki, &kv) in k.iter().enumerate() {
            acc += row[x - radius + ki] * kv;
        }
        out[x] = acc;
    }
}

/// Separable blur by the symmetric kernel `k` with clamp-to-edge borders.
///
/// The horizontal pass is split into clamped borders (scalar, ≤`radius` columns) and an
/// unclamped interior (contiguous, vectorised). The vertical pass hoists the clamp out of
/// its inner loop by finding each row's source rows first.
fn blur(src: &[f32], w: usize, h: usize, k: &[f32]) -> Vec<f32> {
    let radius = k.len() / 2;

    let mut tmp = vec![0f32; w * h];
    for y in 0..h {
        let row  = &src[y * w..(y + 1) * w];
        let orow = &mut tmp[y * w..(y + 1) * w];
        let lo = radius.min(w);
        let hi = w.saturating_sub(radius).max(lo);
        for x in 0..lo  { orow[x] = conv_clamped(row, w, x, k, radius); }
        for x in hi..w  { orow[x] = conv_clamped(row, w, x, k, radius); }
        conv_row_interior(row, orow, k, radius);
    }

    let mut out = vec![0f32; w * h];
    let mut rows = vec![0usize; k.len()];
    for y in 0..h {
        for (ki, row) in rows.iter_mut().enumerate() {
            *row = clampi(y as i32 + ki as i32 - radius as i32, 0, h as i32 - 1) as usize * w;
        }
        conv_columns(&tmp, &rows, k, &mut out[y * w..(y + 1) * w]);
    }
    out
}

/// Halve resolution by taking every other pixel.
fn downsample(src: &[f32], w: usize, h: usize) -> (Vec<f32>, usize, usize) {
    let nw = w / 2;
    let nh = h / 2;
    let mut out = vec![0f32; nw * nh];
    for y in 0..nh {
        for x in 0..nw {
            out[y * nw + x] = src[(y * 2) * w + (x * 2)];
        }
    }
    (out, nw, nh)
}

// ── Orientation ───────────────────────────────────────────────────────────────

/// Orientations at (kx, ky) in `gauss`: the dominant one first, then up to
/// `max_n - 1` further peaks (see `orientation_peaks`).
fn compute_orientations(
    gauss: &[f32], w: usize, h: usize, kx: f32, ky: f32, scale: f32, max_n: usize, subpixel: bool,
) -> Vec<f32> {
    orientation_peaks(&orientation_histogram::<true>(gauss, w, h, kx, ky, scale, subpixel), max_n)
}

/// Where the orientation and descriptor windows sit for a keypoint at (kx, ky): the pixel
/// they are walked around and the keypoint's offset from it, by which each pixel is placed.
/// `subpixel`: around the nearest pixel, at the sub-pixel position. Off: around the
/// truncated pixel, the offset ignored (the detector before the fix; kept behind the
/// `siftSubpixel` tuning flag while it is measured).
fn window_anchor(kx: f32, ky: f32, subpixel: bool) -> (i32, i32, f32, f32) {
    if subpixel {
        let (cx, cy) = (kx.round() as i32, ky.round() as i32);
        (cx, cy, kx - cx as f32, ky - cy as f32)
    } else {
        (kx as i32, ky as i32, 0.0, 0.0)
    }
}

/// The column offsets from `cx` within `radius` whose pixels have both neighbours in a
/// row of `w`: empty (first > last) when there are none.
fn window_columns(cx: i32, radius: i32, w: usize) -> (i32, i32) {
    ((-radius).max(1 - cx), radius.min(w as i32 - 2 - cx))
}

/// `orientation_histogram`'s samples of row `py`, four columns at a time from `dx` on; returns
/// the first column left.
#[cfg(target_feature = "simd128")]
#[inline(always)]
fn orientation_row4(
    gauss: &[f32], w: usize, py: usize, cx: i32, mut dx: i32, last: i32,
    (fx, ddy): (f32, f32), sigma_sq: f32, hist: &mut [f32; 36],
) -> i32 {
    use core::arch::wasm32::*;
    use std::f32::consts::PI;
    let ddy = f32x4_splat(ddy);
    while dx + 3 <= last {
        let (gx, gy) = lanes::gradients(gauss, w, py * w + (cx + dx) as usize);
        let mag = f32x4_sqrt(f32x4_add(f32x4_mul(gx, gx), f32x4_mul(gy, gy)));
        let ori = lanes::atan2(gy, gx);
        let ddx = lanes::columns(dx, fx);
        let dist_sq = f32x4_add(f32x4_mul(ddx, ddx), f32x4_mul(ddy, ddy));
        let weight = lanes::exp(f32x4_div(f32x4_neg(dist_sq), f32x4_splat(2.0 * sigma_sq)));
        let bin_f = f32x4_mul(
            f32x4_div(f32x4_add(ori, f32x4_splat(PI)), f32x4_splat(2.0 * PI)),
            f32x4_splat(36.0),
        );
        let bin = u32x4_min(u32x4_trunc_sat_f32x4(bin_f), u32x4_splat(35));
        for (b, v) in lanes::to_ints(bin).into_iter().zip(lanes::to_array(f32x4_mul(mag, weight))) {
            hist[b as usize] += v;
        }
        dx += 4;
    }
    dx
}

/// 36-bin, Gaussian-weighted, 6x-smoothed gradient-orientation histogram.
fn orientation_histogram<const LANES: bool>(gauss: &[f32], w: usize, h: usize, kx: f32, ky: f32, scale: f32, subpixel: bool) -> [f32; 36] {
    let radius   = (3.0 * scale).round().max(1.0) as i32;
    let sigma_sq = (1.5 * scale) * (1.5 * scale);
    let mut hist = [0.0f32; 36];
    // Pixels around the anchor, weighed by their distance from the keypoint.
    let (cx, cy, fx, fy) = window_anchor(kx, ky, subpixel);

    for dy in -radius..=radius {
        let py = cy + dy;
        if py < 1 || py >= h as i32 - 1 { continue; }
        let (first, last) = window_columns(cx, radius, w);
        #[cfg(target_feature = "simd128")]
        let first = if LANES {
            orientation_row4(gauss, w, py as usize, cx, first, last, (fx, dy as f32 - fy), sigma_sq, &mut hist)
        } else {
            first
        };
        for dx in first..=last {
            let px = cx + dx;

            let gx = gauss[py as usize * w + px as usize + 1]
                   - gauss[py as usize * w + px as usize - 1];
            let gy = gauss[(py as usize + 1) * w + px as usize]
                   - gauss[(py as usize - 1) * w + px as usize];
            let mag = (gx * gx + gy * gy).sqrt();
            let ori = gy.atan2(gx); // -π..π

            let (ddx, ddy) = (dx as f32 - fx, dy as f32 - fy);
            let dist_sq = ddx * ddx + ddy * ddy;
            let weight  = (-dist_sq / (2.0 * sigma_sq)).exp();

            let bin_f = (ori + std::f32::consts::PI) / (2.0 * std::f32::consts::PI) * 36.0;
            let bin   = (bin_f as usize).min(35);
            hist[bin] += mag * weight;
        }
    }

    // Smooth histogram 6 times with a [0.25, 0.5, 0.25] kernel.
    for _ in 0..6 {
        let h0 = hist;
        for i in 0..36 {
            hist[i] = 0.25 * h0[(i + 35) % 36]
                    + 0.50 * h0[i]
                    + 0.25 * h0[(i +  1) % 36];
        }
    }

    hist
}

/// Dominant orientation (global maximum, first bin on ties: unchanged from the
/// single-orientation detector), then the other strict local maxima reaching
/// ORI_PEAK_RATIO x the dominant value, strongest first, up to `max_n` in total.
/// Each angle is sub-bin interpolated with a parabola through its neighbours.
fn orientation_peaks(hist: &[f32; 36], max_n: usize) -> Vec<f32> {
    let (peak_bin, peak_val) = hist.iter().enumerate()
        .fold((0, 0.0f32), |(bi, bv), (i, &v)| if v > bv { (i, v) } else { (bi, bv) });
    let mut out = vec![peak_angle(hist, peak_bin)];
    if max_n > 1 {
        let mut extra: Vec<(usize, f32)> = (0..36)
            .filter(|&i| {
                i != peak_bin
                    && hist[i] > hist[(i + 35) % 36]
                    && hist[i] > hist[(i + 1) % 36]
                    && hist[i] >= ORI_PEAK_RATIO * peak_val
            })
            .map(|i| (i, hist[i]))
            .collect();
        extra.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        out.extend(extra.into_iter().take(max_n - 1).map(|(i, _)| peak_angle(hist, i)));
    }
    out
}

/// Sub-bin interpolated angle (radians, -pi..pi) of histogram peak `bin`.
fn peak_angle(hist: &[f32; 36], bin: usize) -> f32 {
    let peak_val = hist[bin];
    let l = hist[(bin + 35) % 36];
    let r = hist[(bin +  1) % 36];
    let denom  = l - 2.0 * peak_val + r;
    let offset = if denom.abs() > 1e-6 { 0.5 * (l - r) / denom } else { 0.0 };

    ((bin as f32 + 0.5 + offset) / 36.0) * 2.0 * std::f32::consts::PI
        - std::f32::consts::PI
}

// ── Descriptor ────────────────────────────────────────────────────────────────

/// A keypoint's descriptor window: its rotation, cell width in pixels and weight.
struct Frame {
    cos_t: f32,
    sin_t: f32,
    angle: f32,
    hist_width: f32,
    sigma_sq: f32,
}

/// One sample's `contrib`, shared between the two histogram rows, columns and orientation
/// bins around it: each pair is (the lower index, the weight of the upper one).
#[inline(always)]
fn spread(
    hist: &mut [f32; DESC_LEN], contrib: f32,
    (ryi, ryw): (i32, f32), (rxi, rxw): (i32, f32), (oi, ow): (i32, f32),
) {
    for dr in 0..2i32 {
        let wr = if dr == 0 { 1.0 - ryw } else { ryw };
        let ri = ryi + dr;
        if ri < 0 || ri >= N_HIST as i32 { continue; }
        for dc in 0..2i32 {
            let wc = if dc == 0 { 1.0 - rxw } else { rxw };
            let ci = rxi + dc;
            if ci < 0 || ci >= N_HIST as i32 { continue; }
            for do_ in 0..2i32 {
                let wo  = if do_ == 0 { 1.0 - ow } else { ow };
                let obi = ((oi + do_) as usize).rem_euclid(N_ORI);
                let idx = (ri as usize * N_HIST + ci as usize) * N_ORI + obi;
                hist[idx] += contrib * wr * wc * wo;
            }
        }
    }
}

/// `compute_descriptor`'s samples of row `py`, four columns at a time from `dx` on; returns
/// the first column left.
#[cfg(target_feature = "simd128")]
#[inline(always)]
fn descriptor_row4(
    gauss: &[f32], w: usize, py: usize, cx: i32, mut dx: i32, last: i32,
    (fx, dy_f): (f32, f32), frame: &Frame, hist: &mut [f32; DESC_LEN],
) -> i32 {
    use core::arch::wasm32::*;
    use std::f32::consts::PI;
    let half = N_HIST as f32 / 2.0;
    let (lo, hi) = (f32x4_splat(-(half + 1.0)), f32x4_splat(half + 1.0));
    let (cos_t, sin_t) = (f32x4_splat(frame.cos_t), f32x4_splat(frame.sin_t));
    let neg_sin_t = f32x4_splat(-frame.sin_t);
    let cell = f32x4_splat(frame.hist_width);
    let dy_f = f32x4_splat(dy_f);
    while dx + 3 <= last {
        let dx_f = lanes::columns(dx, fx);
        let rx = f32x4_div(f32x4_add(f32x4_mul(cos_t, dx_f), f32x4_mul(sin_t, dy_f)), cell);
        let ry = f32x4_div(f32x4_add(f32x4_mul(neg_sin_t, dx_f), f32x4_mul(cos_t, dy_f)), cell);
        let outside = v128_or(
            v128_or(f32x4_lt(rx, lo), f32x4_ge(rx, hi)),
            v128_or(f32x4_lt(ry, lo), f32x4_ge(ry, hi)),
        );
        let inside = i32x4_bitmask(v128_not(outside));
        if inside != 0 {
            let (gx, gy) = lanes::gradients(gauss, w, py * w + (cx + dx) as usize);
            let mag = f32x4_sqrt(f32x4_add(f32x4_mul(gx, gx), f32x4_mul(gy, gy)));
            let turned = f32x4_sub(lanes::atan2(gy, gx), f32x4_splat(frame.angle));
            let ori = f32x4_mul(
                f32x4_div(lanes::rem_euclid(turned, 2.0 * PI), f32x4_splat(2.0 * PI)),
                f32x4_splat(N_ORI as f32),
            );
            let dist_sq = f32x4_add(f32x4_mul(dx_f, dx_f), f32x4_mul(dy_f, dy_f));
            let w_exp = lanes::exp(f32x4_div(f32x4_neg(dist_sq), f32x4_splat(2.0 * frame.sigma_sq)));
            let contrib = f32x4_mul(mag, w_exp);
            // The index below a position and the weight of the one above.
            let split = |v: v128| {
                let i = i32x4_trunc_sat_f32x4(f32x4_floor(v));
                (lanes::to_ints(i), lanes::to_array(f32x4_sub(v, f32x4_convert_i32x4(i))))
            };
            let shifted = |v: v128| f32x4_sub(f32x4_add(v, f32x4_splat(half)), f32x4_splat(0.5));
            let (rxi, rxw) = split(shifted(rx));
            let (ryi, ryw) = split(shifted(ry));
            let (oi, ow) = split(ori);
            let contrib = lanes::to_array(contrib);
            for i in 0..4 {
                if inside & (1 << i) != 0 {
                    spread(hist, contrib[i], (ryi[i], ryw[i]), (rxi[i], rxw[i]), (oi[i], ow[i]));
                }
            }
        }
        dx += 4;
    }
    dx
}

/// Compute the 128-d SIFT descriptor for a keypoint.
///
/// Samples a 4×4 grid of 4×4-pixel cells from `gauss` around (kx, ky),
/// rotated by `angle`, and builds an 8-bin gradient histogram per cell.
/// The result is L2-normalised, clamped at 0.2, and re-normalised.
fn compute_descriptor<const LANES: bool>(
    gauss: &[f32],
    w: usize,
    h: usize,
    kx: f32,
    ky: f32,
    scale: f32,
    angle: f32,
    subpixel: bool,
) -> [f32; DESC_LEN] {
    let hist_width = 3.0 * scale;           // pixels per histogram cell
    let half       = N_HIST as f32 / 2.0;  // 2.0

    // Radius of the sampling window (rotate-safe)
    let radius   = (hist_width * (half + 0.5) * std::f32::consts::SQRT_2).ceil() as i32;

    let mut hist = [0.0f32; DESC_LEN];
    // The grid is centred on the keypoint: pixels around the anchor, each placed by its
    // offset from (kx, ky) (window_anchor).
    let (cx, cy, fx, fy) = window_anchor(kx, ky, subpixel);
    let frame = Frame {
        cos_t: angle.cos(),
        sin_t: angle.sin(),
        angle,
        hist_width,
        sigma_sq: (half * hist_width) * (half * hist_width),
    };

    for dy in -radius..=radius {
        let py = cy + dy;
        if py < 1 || py >= h as i32 - 1 { continue; }
        let dy_f = dy as f32 - fy;
        let (first, last) = window_columns(cx, radius, w);
        #[cfg(target_feature = "simd128")]
        let first = if LANES {
            descriptor_row4(gauss, w, py as usize, cx, first, last, (fx, dy_f), &frame, &mut hist)
        } else {
            first
        };
        for dx in first..=last {
            let px = cx + dx;

            // Rotate into the keypoint's reference frame, normalise by cell width.
            let dx_f = dx as f32 - fx;
            let rx = ( frame.cos_t * dx_f + frame.sin_t * dy_f) / frame.hist_width;
            let ry = (-frame.sin_t * dx_f + frame.cos_t * dy_f) / frame.hist_width;

            if rx < -(half + 1.0) || rx >= half + 1.0 || ry < -(half + 1.0) || ry >= half + 1.0 {
                continue;
            }

            let gx = gauss[py as usize * w + px as usize + 1]
                   - gauss[py as usize * w + px as usize - 1];
            let gy = gauss[(py as usize + 1) * w + px as usize]
                   - gauss[(py as usize - 1) * w + px as usize];
            let mag = (gx * gx + gy * gy).sqrt();

            // Gradient orientation relative to the keypoint's angle.
            let ori = (gy.atan2(gx) - frame.angle)
                      .rem_euclid(2.0 * std::f32::consts::PI)
                      / (2.0 * std::f32::consts::PI)
                      * N_ORI as f32;

            // Gaussian weight over the whole descriptor window.
            let w_exp = (-(dx_f * dx_f + dy_f * dy_f) / (2.0 * frame.sigma_sq)).exp();
            let contrib = mag * w_exp;

            // Trilinear interpolation into the histogram array.
            let rx0 = rx + half - 0.5;
            let ry0 = ry + half - 0.5;

            let rxi = rx0.floor() as i32;
            let ryi = ry0.floor() as i32;
            let oi  = ori.floor() as i32;

            let rxw = rx0 - rxi as f32;
            let ryw = ry0 - ryi as f32;
            let ow  = ori  - oi  as f32;

            spread(&mut hist, contrib, (ryi, ryw), (rxi, rxw), (oi, ow));
        }
    }

    // L2-normalise → clamp → re-normalise
    let norm = hist.iter().map(|&v| v * v).sum::<f32>().sqrt().max(1e-10);
    for v in hist.iter_mut() { *v /= norm; }
    for v in hist.iter_mut() { *v = v.min(0.2); }
    let norm2 = hist.iter().map(|&v| v * v).sum::<f32>().sqrt().max(1e-10);
    for v in hist.iter_mut() { *v /= norm2; }

    hist
}

// ── Detection + description ───────────────────────────────────────────────────

/// Solve a 3×3 linear system `A · x = b` by Cramer's rule.
/// Returns `None` for a (near-)singular matrix.
fn solve3(a: [[f32; 3]; 3], b: [f32; 3]) -> Option<[f32; 3]> {
    let det3 = |m: &[[f32; 3]; 3]| {
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
      - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
      + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    };
    let det = det3(&a);
    if det.abs() < 1e-12 { return None; }
    let inv = 1.0 / det;
    let mut out = [0f32; 3];
    for c in 0..3 {
        let mut m = a;
        for r in 0..3 { m[r][c] = b[r]; }
        out[c] = det3(&m) * inv;
    }
    Some(out)
}

/// Refine a discrete DoG extremum to sub-pixel / sub-scale position via the
/// standard Lowe quadratic fit (Lowe §4). Iteratively fits a 3D quadratic to
/// the DoG around `(x0, y0, s0)` and solves `H · offset = -gradient` for the
/// peak; if the offset exceeds half a sample the search re-centres on the
/// nearest neighbour and retries. Returns the refined octave-local `(x, y)`,
/// the fractional scale-layer index, the interpolated DoG contrast and the sample
/// it converged at `(x, y, layer)`, or `None` if it walks outside the valid
/// interior or fails to converge.
fn refine_extremum(
    dog: &[Vec<f32>],
    w: usize,
    h: usize,
    x0: usize,
    y0: usize,
    s0: usize,
) -> Option<(f32, f32, f32, f32, (usize, usize, usize))> {
    const MAX_ITERS: usize = 5;
    let s_lo = 1i32;
    let s_hi = dog.len() as i32 - 2;

    let mut x = x0 as i32;
    let mut y = y0 as i32;
    let mut s = s0 as i32;

    for _ in 0..MAX_ITERS {
        let (xi, yi, si) = (x as usize, y as usize, s as usize);
        let at = |ss: usize, yy: usize, xx: usize| dog[ss][yy * w + xx];
        let c = at(si, yi, xi);

        // 3D gradient (central differences in x, y, scale).
        let gx = 0.5 * (at(si, yi, xi + 1) - at(si, yi, xi - 1));
        let gy = 0.5 * (at(si, yi + 1, xi) - at(si, yi - 1, xi));
        let gs = 0.5 * (at(si + 1, yi, xi) - at(si - 1, yi, xi));

        // 3D Hessian.
        let dxx = at(si, yi, xi + 1) + at(si, yi, xi - 1) - 2.0 * c;
        let dyy = at(si, yi + 1, xi) + at(si, yi - 1, xi) - 2.0 * c;
        let dss = at(si + 1, yi, xi) + at(si - 1, yi, xi) - 2.0 * c;
        let dxy = 0.25 * (at(si, yi + 1, xi + 1) - at(si, yi + 1, xi - 1)
                        - at(si, yi - 1, xi + 1) + at(si, yi - 1, xi - 1));
        let dxs = 0.25 * (at(si + 1, yi, xi + 1) - at(si + 1, yi, xi - 1)
                        - at(si - 1, yi, xi + 1) + at(si - 1, yi, xi - 1));
        let dys = 0.25 * (at(si + 1, yi + 1, xi) - at(si + 1, yi - 1, xi)
                        - at(si - 1, yi + 1, xi) + at(si - 1, yi - 1, xi));

        let offset = solve3(
            [[dxx, dxy, dxs],
             [dxy, dyy, dys],
             [dxs, dys, dss]],
            [-gx, -gy, -gs],
        )?;
        let (ox, oy, os) = (offset[0], offset[1], offset[2]);

        // Converged: peak lies within half a sample of the current point.
        if ox.abs() < 0.5 && oy.abs() < 0.5 && os.abs() < 0.5 {
            let contrast = c + 0.5 * (gx * ox + gy * oy + gs * os);
            return Some((xi as f32 + ox, yi as f32 + oy, si as f32 + os, contrast, (xi, yi, si)));
        }

        // Otherwise re-centre on the nearest sample and retry.
        if ox >  0.5 { x += 1; } else if ox < -0.5 { x -= 1; }
        if oy >  0.5 { y += 1; } else if oy < -0.5 { y -= 1; }
        if os >  0.5 { s += 1; } else if os < -0.5 { s -= 1; }

        if x < 1 || x >= w as i32 - 1
        || y < 1 || y >= h as i32 - 1
        || s < s_lo || s > s_hi {
            return None;
        }
    }
    None
}

/// Whether `dog[s]` at (x, y) is not below the threshold and above, or below, all of its
/// 26 neighbours.
fn is_extremum(dog: &[Vec<f32>], w: usize, s: usize, y: usize, x: usize, threshold: f32) -> bool {
    let v = dog[s][y * w + x];
    if v.abs() < threshold { return false; }

    let mut is_max = true;
    let mut is_min = true;
    for ds in -1i32..=1 {
        let layer = &dog[(s as i32 + ds) as usize];
        for dy in -1i32..=1 {
            for dx in -1i32..=1 {
                if ds == 0 && dy == 0 && dx == 0 { continue; }
                let nv = layer[((y as i32 + dy) as usize) * w + (x as i32 + dx) as usize];
                if nv >= v { is_max = false; }
                if nv <= v { is_min = false; }
                if !is_max && !is_min { return false; }
            }
        }
    }
    true
}

/// `row_extrema` four columns at a time; returns the first column left.
#[cfg(target_feature = "simd128")]
#[inline(always)]
fn extrema_row4(
    dog: &[Vec<f32>], w: usize, s: usize, y: usize, threshold: f32, found: &mut Vec<usize>,
) -> usize {
    let mut x = 1;
    while x + 4 < w {
        let mut bits = lanes::extrema(dog, w, s, y, x, threshold);
        while bits != 0 {
            found.push(x + bits.trailing_zeros() as usize);
            bits &= bits - 1;
        }
        x += 4;
    }
    x
}

/// The columns of the extrema in the interior of row `y`, ascending, into `found`.
fn row_extrema<const LANES: bool>(
    dog: &[Vec<f32>], w: usize, s: usize, y: usize, threshold: f32, found: &mut Vec<usize>,
) {
    found.clear();
    let first = 1;
    #[cfg(target_feature = "simd128")]
    let first = if LANES { extrema_row4(dog, w, s, y, threshold, found) } else { first };
    found.extend((first..w - 1).filter(|&x| is_extremum(dog, w, s, y, x, threshold)));
}

/// Every extremum's keypoints in scan order, and each octave's layers to describe them from.
/// Not inlined: `detect_sift` and `detect` share the compiled code.
#[inline(never)]
fn sift_keypoints(
    gray: &[f32], width: usize, height: usize, contrast_threshold: f32, max_orientations: usize,
    subpixel: bool,
) -> (Vec<Kp>, Vec<Octave>) {
    let scales_per_octave = 3usize;
    let k        = f32::from_bits(0x3fa1_4518); // 2^(1/scales_per_octave), see BLUR_TAPS
    let sigma0   = 1.6f32;
    let num_gauss = BLUR_TAPS.len(); // scales_per_octave + 3: one extra on each end for clean DoG
    let max_octaves  = 5usize;
    let edge_threshold = 10.0f32;

    let mut kps = Vec::new();
    let mut octaves = Vec::with_capacity(max_octaves);
    // The samples refinement converged at, per octave: two discrete extrema that walk to
    // the same one would give bit-identical keypoints, which the near-duplicate pass
    // takes for orientation siblings and the ratio test for an ambiguous match.
    let mut converged: std::collections::HashSet<(usize, usize, usize)> = std::collections::HashSet::new();
    let mut found = Vec::new(); // a row's extrema
    let mut cur = gray.to_vec();
    let mut w = width;
    let mut h = height;

    for octave in 0..max_octaves {
        if w < 16 || h < 16 { break; }

        let scale_factor = (1usize << octave) as f32;
        converged.clear();

        // Gaussian scale-space for this octave, built INCREMENTALLY: level i is level
        // i-1 blurred by just the increment that takes σ_{i-1} → σ_i, rather than the
        // octave base re-blurred by the full σ_i. Gaussians compose in quadrature
        // (blur(σa)∘blur(σb) ≡ blur(√(σa²+σb²))), so the levels are the same, but the
        // increments are √(k²−1) ≈ 0.77× the absolute sigmas and the kernel radius is
        // 3σ — which cuts the octave from ~124 taps to ~82 (~71 for octaves 1+).
        //
        // The octave base already carries σ0: octave 0's is the σ0-blurred input, and
        // octaves 1+ inherit it from `gauss[scales_per_octave]` (σ = σ0·k³ = 2σ0)
        // halved by `downsample`. So level 0 IS the base — do not blur it again.
        let mut gauss: Vec<Vec<f32>> = Vec::with_capacity(num_gauss);
        gauss.push(if octave == 0 { blur(&cur, w, h, &blur_kernel(0)) } else { cur.clone() });
        for i in 1..num_gauss {
            gauss.push(blur(&gauss[i - 1], w, h, &blur_kernel(i)));
        }

        // Difference of Gaussians.
        let mut dog: Vec<Vec<f32>> = Vec::with_capacity(num_gauss - 1);
        for i in 0..num_gauss - 1 {
            dog.push(gauss[i + 1].iter().zip(&gauss[i]).map(|(a, b)| a - b).collect());
        }

        // Scan interior DoG layers for scale-space extrema.
        for s in 1..dog.len() - 1 {
            for y in 1..h - 1 {
                row_extrema::<true>(&dog, w, s, y, contrast_threshold, &mut found);
                for &x in &found {

                    // Sub-pixel / sub-scale localization: fit a 3D quadratic to
                    // the DoG around the discrete extremum and solve for the
                    // true peak offset.
                    let (rx, ry, rs, contrast, at) = match refine_extremum(&dog, w, h, x, y, s) {
                        Some(r) => r,
                        None    => continue, // failed to converge inside the volume
                    };
                    // Low-contrast rejection on the *interpolated* DoG value.
                    if contrast.abs() < contrast_threshold { continue; }
                    // `subpixel`: one keypoint per converged sample, and the edge test,
                    // orientation and descriptor at it. Off: the discrete extremum's.
                    let (x, y, s) = if subpixel {
                        if !converged.insert(at) { continue; }
                        at
                    } else {
                        (x, y, s)
                    };

                    // Edge-response rejection (2×2 spatial Hessian of the DoG), at the
                    // sample above, as the orientation and descriptor below read its layer.
                    let c   = dog[s][y * w + x];
                    let dxx = dog[s][y * w + x + 1] + dog[s][y * w + x - 1] - 2.0 * c;
                    let dyy = dog[s][(y + 1) * w + x] + dog[s][(y - 1) * w + x] - 2.0 * c;
                    let dxy = (dog[s][(y + 1) * w + x + 1] - dog[s][(y + 1) * w + x - 1]
                             - dog[s][(y - 1) * w + x + 1] + dog[s][(y - 1) * w + x - 1])
                             * 0.25;
                    let tr  = dxx + dyy;
                    let det = dxx * dyy - dxy * dxy;
                    if det <= 0.0 { continue; }
                    let r = edge_threshold;
                    if tr * tr / det >= (r + 1.0) * (r + 1.0) / r { continue; }

                    // Refined octave-local position and (fractional) scale.
                    let kx     = rx;
                    let ky     = ry;
                    let kscale = sigma0 * k.powf(rs);

                    // One keypoint per orientation; siblings share x/y/scale/response.
                    let angles = compute_orientations(&gauss[s], w, h, kx, ky, kscale, max_orientations, subpixel);
                    for angle in angles {
                        kps.push(Kp {
                            x:        kx * scale_factor,
                            y:        ky * scale_factor,
                            scale:    kscale * scale_factor,
                            response: contrast.abs(),
                            angle,
                            octave: octave as u8,
                            layer: s as u8,
                        });
                    }
                }
            }
        }

        // Next octave's base is the octave's mid-point Gaussian, halved.
        let (ds, nw, nh) = downsample(&gauss[scales_per_octave], w, h);
        // The extrema lie on levels 1..=scales_per_octave; the other levels and the
        // differences are freed with the octave.
        octaves.push(Octave { w, h, layers: gauss.drain(1..=scales_per_octave).collect() });
        cur = ds;
        w   = nw;
        h   = nh;
    }

    (kps, octaves)
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::report_panics::report_panics;

    #[test]
    fn detects_blobs() {
        let (w, h) = (96usize, 96usize);
        let mut rgba = vec![0u8; w * h * 4];
        for p in 0..w * h { rgba[p * 4 + 3] = 255; }

        for &(cx, cy, r) in &[(24usize, 24usize, 6usize), (64, 40, 4), (40, 70, 8)] {
            for y in cy - r..cy + r {
                for x in cx - r..cx + r {
                    let i = (y * w + x) * 4;
                    rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255;
                }
            }
        }

        let out = detect_sift(&rgba, w, h, 0.02, 1000, 2, false);
        // Two trailing sentinels (raw_found, suppressed) ⇒ (len - 2) is a STRIDE multiple.
        assert_eq!((out.len() - 2) % STRIDE, 0, "output must be groups of {} + 2", STRIDE);
        let kept = (out.len() - 2) / STRIDE;
        assert!(kept > 0, "expected keypoints on blobs");
        let raw = out[out.len() - 2];
        let suppressed = out[out.len() - 1];
        assert!(raw >= kept as f32, "raw-found count must be ≥ kept count");
        assert!(suppressed >= 0.0, "suppressed count must be non-negative");

        // No two kept keypoints may sit within the dedup radius of each other, except
        // orientation siblings (bit-identical x, y, scale).
        let kps: Vec<(f32, f32, f32)> = out[..out.len() - 2]
            .chunks(STRIDE)
            .map(|c| (c[0], c[1], c[2]))
            .collect();
        for i in 0..kps.len() {
            for j in i + 1..kps.len() {
                let sib = kps[i] == kps[j];
                let d = (kps[i].0 - kps[j].0).hypot(kps[i].1 - kps[j].1);
                assert!(sib || d > DEDUP_RADIUS_PX, "kept keypoints {i},{j} within dedup radius: {d}");
            }
        }

        for chunk in out[..out.len() - 2].chunks(STRIDE) {
            assert!(chunk[0] >= 0.0 && chunk[0] < w as f32, "x out of bounds");
            assert!(chunk[1] >= 0.0 && chunk[1] < h as f32, "y out of bounds");
            assert!(chunk[3] > 0.0, "response should be positive");
            // Descriptor values should be in [0, 1] after normalisation.
            for &d in &chunk[5..] {
                assert!((0.0..=1.0001).contains(&d), "descriptor value out of range: {}", d);
            }
        }
    }

    /// A smooth, asymmetric pattern centred at (ax, ay): one blob and a smaller one beside it.
    fn smooth_pattern(w: usize, h: usize, ax: f32, ay: f32) -> Vec<f32> {
        let mut g = vec![0f32; w * h];
        for y in 0..h { for x in 0..w {
            let (dx, dy) = (x as f32 - ax, y as f32 - ay);
            g[y * w + x] = (-(dx * dx + dy * dy) / 18.0).exp()
                + 0.5 * (-((dx - 4.0).powi(2) + (dy + 2.0).powi(2)) / 8.0).exp();
        } }
        g
    }

    // The descriptor's grid sits on the sub-pixel position: the pattern moved by 0.45 px
    // and described at the moved position matches the original far better than when the
    // grid stays on the pixel (what reading only the integer part of kx did).
    #[test]
    fn the_descriptor_follows_a_sub_pixel_shift() {
        let (w, h) = (64usize, 64usize);
        let base = smooth_pattern(w, h, 30.0, 31.0);
        let moved = smooth_pattern(w, h, 30.45, 31.3);
        let d0 = compute_descriptor::<true>(&base, w, h, 30.0, 31.0, 2.0, 0.3, true);
        let dist = |d: &[f32; DESC_LEN]| d.iter().zip(&d0).map(|(a, b)| (a - b).powi(2)).sum::<f32>().sqrt();
        let followed = dist(&compute_descriptor::<true>(&moved, w, h, 30.45, 31.3, 2.0, 0.3, true));
        let on_pixel = dist(&compute_descriptor::<true>(&moved, w, h, 30.0, 31.0, 2.0, 0.3, true));
        assert!(followed < 0.5 * on_pixel, "followed {followed}, on the pixel {on_pixel}");
        let h0 = orientation_histogram::<true>(&base, w, h, 30.0, 31.0, 2.0, true);
        let hd = |hh: &[f32; 36]| hh.iter().zip(&h0).map(|(a, b)| (a - b).powi(2)).sum::<f32>().sqrt();
        let followed = hd(&orientation_histogram::<true>(&moved, w, h, 30.45, 31.3, 2.0, true));
        let on_pixel = hd(&orientation_histogram::<true>(&moved, w, h, 30.0, 31.0, 2.0, true));
        assert!(followed < 0.5 * on_pixel, "orientation: followed {followed}, on the pixel {on_pixel}");
    }

    // With the flag off, the windows sit on the truncated pixel as before the fix: the
    // keypoint at (30.45, 31.3) is described exactly as one at (30, 31).
    #[test]
    fn without_subpixel_the_windows_stay_on_the_truncated_pixel() {
        let (w, h) = (64usize, 64usize);
        let g = smooth_pattern(w, h, 30.45, 31.3);
        assert_eq!(
            compute_descriptor::<true>(&g, w, h, 30.45, 31.3, 2.0, 0.3, false),
            compute_descriptor::<true>(&g, w, h, 30.0, 31.0, 2.0, 0.3, true),
        );
        assert_eq!(
            orientation_histogram::<true>(&g, w, h, 30.45, 31.3, 2.0, false),
            orientation_histogram::<true>(&g, w, h, 30.0, 31.0, 2.0, true),
        );
        assert_ne!(
            compute_descriptor::<true>(&g, w, h, 30.45, 31.3, 2.0, 0.3, false),
            compute_descriptor::<true>(&g, w, h, 30.45, 31.3, 2.0, 0.3, true),
        );
    }

    /// The pre-optimisation blur: naive, fully clamped, no border/interior split.
    /// Kept as the reference `blur` must reproduce.
    /// A normalised Gaussian of any width, for blurs other than the scale space's.
    fn gaussian_kernel(sigma: f32) -> Vec<f32> {
        let radius = (3.0 * sigma).ceil().max(1.0) as i32;
        let mut k = Vec::with_capacity((2 * radius + 1) as usize);
        let mut sum = 0.0f32;
        for i in -radius..=radius {
            let v = (-(i * i) as f32 / (2.0 * sigma * sigma)).exp();
            k.push(v);
            sum += v;
        }
        for v in k.iter_mut() { *v /= sum; }
        k
    }

    fn blur_naive(src: &[f32], w: usize, h: usize, sigma: f32) -> Vec<f32> {
        let k = gaussian_kernel(sigma);
        let radius = (k.len() / 2) as i32;
        let mut tmp = vec![0f32; w * h];
        for y in 0..h {
            for x in 0..w {
                let mut acc = 0.0f32;
                for (ki, &kv) in k.iter().enumerate() {
                    let sx = clampi(x as i32 + ki as i32 - radius, 0, w as i32 - 1) as usize;
                    acc += src[y * w + sx] * kv;
                }
                tmp[y * w + x] = acc;
            }
        }
        let mut out = vec![0f32; w * h];
        for y in 0..h {
            for x in 0..w {
                let mut acc = 0.0f32;
                for (ki, &kv) in k.iter().enumerate() {
                    let sy = clampi(y as i32 + ki as i32 - radius, 0, h as i32 - 1) as usize;
                    acc += tmp[sy * w + x] * kv;
                }
                out[y * w + x] = acc;
            }
        }
        out
    }

    fn ramp_image(w: usize, h: usize) -> Vec<f32> {
        (0..w * h)
            .map(|i| {
                let (x, y) = ((i % w) as f32, (i / w) as f32);
                (x * 0.7).sin() * (y * 0.3).cos() + x * 0.01
            })
            .collect()
    }

    /// The border/interior split and the row-accumulator vertical pass must be exactly
    /// the old naive blur. Sizes deliberately straddle the SIMD tail and the
    /// `w < 2·radius+1` no-interior case.
    #[test]
    fn blur_matches_naive_reference() {
        for &(w, h) in &[(37usize, 23usize), (64, 64), (9, 40), (5, 5)] {
            let src = ramp_image(w, h);
            for &sigma in &[0.8f32, 1.6, 3.2] {
                let got  = blur(&src, w, h, &gaussian_kernel(sigma));
                let want = blur_naive(&src, w, h, sigma);
                for i in 0..w * h {
                    assert!(
                        (got[i] - want[i]).abs() < 1e-4,
                        "blur mismatch at {i} ({w}×{h}, σ={sigma}): {} vs {}",
                        got[i], want[i]
                    );
                }
            }
        }
    }

    /// Gaussians compose in quadrature — the identity the incremental scale-space
    /// relies on. Blurring by σ0 then the increment must equal one blur by σ0·k.
    #[test]
    fn incremental_blur_composes_in_quadrature() {
        let (w, h) = (48usize, 48usize);
        // Deliberately smooth/low-frequency: the quadrature identity is exact for a
        // true Gaussian, so any gap here is 3σ-kernel truncation. A high-frequency
        // image would measure that truncation instead of the identity under test.
        let src: Vec<f32> = (0..w * h)
            .map(|i| {
                let (x, y) = ((i % w) as f32, (i / w) as f32);
                let (dx, dy) = (x - 24.0, y - 24.0);
                (-(dx * dx + dy * dy) / (2.0 * 9.0 * 9.0)).exp()
            })
            .collect();
        let sigma0 = 1.6f32;
        let k = 2f32.powf(1.0 / 3.0);

        let increment = sigma0 * (k * k - 1.0).sqrt();
        let staged = blur(&blur(&src, w, h, &gaussian_kernel(sigma0)), w, h, &gaussian_kernel(increment));
        let direct = blur(&src, w, h, &gaussian_kernel(sigma0 * k));

        // Interior only: clamp-to-edge borders are not quadrature-exact.
        let m = 12;
        for y in m..h - m {
            for x in m..w - m {
                let i = y * w + x;
                assert!(
                    (staged[i] - direct[i]).abs() < 2e-3,
                    "staged vs direct blur diverge at ({x},{y}): {} vs {}",
                    staged[i], direct[i]
                );
            }
        }
    }

    /// Not a correctness test — a stopwatch for the two blur optimisations.
    /// `cargo test --release -- --ignored --nocapture bench`
    #[test]
    #[ignore]
    fn bench_pyramid() {
        use std::time::Instant;

        let (w, h) = (2048usize, 2048usize);
        let src = ramp_image(w, h);
        let sigma0 = 1.6f32;
        let k = 2f32.powf(1.0 / 3.0);
        let num_gauss = 6;

        // Old: every level re-blurred from the octave base with its full absolute σ.
        let abs_sigmas: Vec<f32> = (0..num_gauss).map(|i| sigma0 * k.powi(i)).collect();
        // New: level 0 is the base; each later level adds only the increment.
        let inc_sigmas: Vec<f32> = (1..num_gauss)
            .map(|i| sigma0 * k.powi(i - 1) * (k * k - 1.0).sqrt())
            .collect();

        let taps = |ss: &[f32]| -> usize {
            ss.iter().map(|&s| gaussian_kernel(s).len()).sum()
        };
        println!("\n  taps/octave: old {} → new {} (+{} for octave 0's base σ0)",
                 taps(&abs_sigmas), taps(&inc_sigmas), gaussian_kernel(sigma0).len());

        let t = Instant::now();
        for &s in &abs_sigmas { std::hint::black_box(blur_naive(&src, w, h, s)); }
        let old_ms = t.elapsed().as_secs_f64() * 1e3;

        let t = Instant::now();
        let mut prev = blur(&src, w, h, &gaussian_kernel(sigma0));
        for &s in &inc_sigmas { prev = blur(&prev, w, h, &gaussian_kernel(s)); }
        std::hint::black_box(prev);
        let new_ms = t.elapsed().as_secs_f64() * 1e3;

        // Isolate the two effects: same σ, old vs new blur = the restructure/SIMD win.
        let t = Instant::now();
        std::hint::black_box(blur_naive(&src, w, h, sigma0));
        let naive_one = t.elapsed().as_secs_f64() * 1e3;
        let t = Instant::now();
        std::hint::black_box(blur(&src, w, h, &gaussian_kernel(sigma0)));
        let new_one = t.elapsed().as_secs_f64() * 1e3;

        println!("  one blur σ=1.6 @ {w}×{h}: naive {naive_one:.1}ms → new {new_one:.1}ms  ({:.2}×)",
                 naive_one / new_one);
        println!("  full octave  @ {w}×{h}: old {old_ms:.1}ms → new {new_ms:.1}ms  ({:.2}×)\n",
                 old_ms / new_ms);
    }

    /// Deterministic integer-only test image, byte-identical to the JS twin in
    /// `scripts/simd-parity.mjs` — the shared input for the wasm-SIMD parity check.
    /// Integer-only so both languages produce the same bytes exactly; blobs at several
    /// radii so the digest covers keypoints from every octave, not just fine texture.
    fn parity_image(w: usize, h: usize) -> Vec<u8> {
        let mut rgba = vec![0u8; w * h * 4];
        let blobs: [(usize, usize, usize); 7] = [
            (20, 18, 3), (48, 30, 5), (95, 22, 8), (130, 60, 12),
            (35, 80, 6), (75, 95, 4), (120, 100, 9),
        ];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                // Mild deterministic texture so flat regions still carry gradient.
                let mut v = 40 + ((x * 3 + y * 5 + ((x * y) % 17) * 2) % 24);
                for &(cx, cy, r) in &blobs {
                    let dx = x as i64 - cx as i64;
                    let dy = y as i64 - cy as i64;
                    if dx * dx + dy * dy < (r * r) as i64 {
                        v += 170;
                    }
                }
                let v = v.min(255) as u8;
                rgba[i] = v;
                rgba[i + 1] = ((v as usize * 3 + x) % 256) as u8;
                rgba[i + 2] = ((v as usize * 5 + y) % 256) as u8;
                rgba[i + 3] = 255;
            }
        }
        rgba
    }

    /// Prints a digest of `detect_sift` on a fixed input. The scalar-fallback half of
    /// the SIMD parity check: the wasm build must reproduce these numbers.
    /// `cargo test --release -- --ignored --nocapture parity_digest`
    #[test]
    #[ignore]
    fn parity_digest() {
        // Not a multiple of 4: exercises the f32x4 tail and the border/interior split.
        let (w, h) = (157usize, 113usize);
        let out = detect_sift(&parity_image(w, h), w, h, 0.02, 1000, 2, false);
        let kept = (out.len() - 2) / STRIDE;
        let sx: f64 = out[..out.len() - 2].chunks(STRIDE).map(|c| c[0] as f64).sum();
        let sy: f64 = out[..out.len() - 2].chunks(STRIDE).map(|c| c[1] as f64).sum();
        let sd: f64 = out[..out.len() - 2]
            .chunks(STRIDE)
            .map(|c| c[5..].iter().map(|&v| v as f64).sum::<f64>())
            .sum();
        println!(
            "\n  DIGEST kept={kept} raw={} sup={} sumX={sx:.4} sumY={sy:.4} sumDesc={sd:.4}\n",
            out[out.len() - 2], out[out.len() - 1]
        );
    }

    #[test]
    fn empty_on_flat_image() {
        let (w, h) = (48usize, 48usize);
        let rgba = vec![128u8; w * h * 4];
        let out = detect_sift(&rgba, w, h, 0.03, 1000, 2, false);
        // No extrema ⇒ just the two trailing sentinels (raw_found, suppressed), both 0.
        assert_eq!(out.len(), 2, "a flat image yields only the trailing sentinels");
        assert_eq!(out[0], 0.0, "raw-found count should be 0 on a flat image");
        assert_eq!(out[1], 0.0, "suppressed count should be 0 on a flat image");
    }

    // ── Multiple orientations per extremum (Lowe §5 / COLMAP max_num_orientations) ──

    fn hist_with(peaks: &[(usize, f32)]) -> [f32; 36] {
        let mut h = [0.1f32; 36];
        for &(b, v) in peaks { h[b] = v; }
        h
    }

    #[test]
    fn orientation_peaks_picks_dominant_then_strong_secondaries() {
        // Dominant at bin 5, a secondary at 85 % (bin 20) and a weak one at 70 % (bin 30).
        let h = hist_with(&[(5, 1.0), (20, 0.85), (30, 0.7)]);
        let one = orientation_peaks(&h, 1);
        let two = orientation_peaks(&h, 2);
        let four = orientation_peaks(&h, 4);
        assert_eq!(one.len(), 1);
        assert_eq!(two.len(), 2);
        assert_eq!(four.len(), 2, "a 70 % peak is below ORI_PEAK_RATIO");
        assert_eq!(two[0], one[0], "the dominant angle is unchanged by max_n");
        let bin_of = |a: f32| (((a + std::f32::consts::PI) / (2.0 * std::f32::consts::PI)) * 36.0) as usize;
        assert_eq!(bin_of(two[0]), 5);
        assert_eq!(bin_of(two[1]), 20);
        // Strongest secondaries first, capped at max_n.
        let h3 = hist_with(&[(2, 1.0), (12, 0.81), (24, 0.95)]);
        let p = orientation_peaks(&h3, 2);
        assert_eq!(bin_of(p[1]), 24, "the stronger secondary wins the one extra slot");
        // A flat histogram has no secondary peaks.
        assert_eq!(orientation_peaks(&[0.0f32; 36], 4).len(), 1);
    }

    #[test]
    fn single_orientation_output_is_a_subset_of_multi() {
        // max_orientations = 1 is the old detector; with 2, every one of its keypoints
        // must still be there (cap not binding), identical in every value.
        let (w, h) = (157usize, 113usize);
        let img = parity_image(w, h);
        let one = detect_sift(&img, w, h, 0.02, 0, 1, false);
        let two = detect_sift(&img, w, h, 0.02, 0, 2, false);
        let rows = |o: &Vec<f32>| -> Vec<Vec<u32>> {
            o[..o.len() - 2].chunks(STRIDE).map(|c| c.iter().map(|v| v.to_bits()).collect()).collect()
        };
        let (r1, r2) = (rows(&one), rows(&two));
        assert!(r2.len() > r1.len(), "expected some secondary orientations ({} vs {})", r2.len(), r1.len());
        let set2: std::collections::HashSet<Vec<u32>> = r2.into_iter().collect();
        for r in &r1 {
            assert!(set2.contains(r), "a single-orientation keypoint is missing from the multi output");
        }
        // 0 is treated as 1.
        assert_eq!(detect_sift(&img, w, h, 0.02, 0, 0, false), one);
    }

    #[test]
    fn siblings_share_position_and_differ_in_angle() {
        let (w, h) = (157usize, 113usize);
        let out = detect_sift(&parity_image(w, h), w, h, 0.02, 0, 2, false);
        let rows: Vec<&[f32]> = out[..out.len() - 2].chunks(STRIDE).collect();
        let mut groups: std::collections::HashMap<(u32, u32, u32), Vec<&[f32]>> = Default::default();
        for r in &rows { groups.entry((r[0].to_bits(), r[1].to_bits(), r[2].to_bits())).or_default().push(r); }
        let multi = groups.values().filter(|g| g.len() > 1).count();
        assert!(multi > 0, "the parity image should produce orientation siblings");
        for g in groups.values() {
            assert!(g.len() <= 2, "max_orientations = 2 caps each extremum at two keypoints");
            if g.len() == 2 {
                assert_eq!(g[0][3], g[1][3], "siblings share the response");
                let mut d = (g[0][4] - g[1][4]).abs();
                if d > std::f32::consts::PI { d = 2.0 * std::f32::consts::PI - d; }
                // Distinct local maxima of the 36-bin histogram are >= 2 bins apart.
                assert!(d > 1.5 * (2.0 * std::f32::consts::PI / 36.0), "sibling angles too close: {d}");
                assert_ne!(&g[0][5..], &g[1][5..], "siblings need their own descriptors");
            }
        }
    }

    #[test]
    fn duplicate_suppression_keeps_siblings_but_drops_them_with_their_extremum() {
        let kp = |x: f32, y: f32, scale: f32, response: f32, angle: f32| Kp {
            x, y, scale, response, angle, octave: 0, layer: 1,
        };
        // Response-desc order, as detect_sift feeds it: A + sibling, then B (+ sibling)
        // 1 px away from A at another scale (a second extremum of the same blob), then C far away.
        let list = vec![
            kp(10.0, 10.0, 2.0, 0.9, 0.1), kp(10.0, 10.0, 2.0, 0.9, 1.5),
            kp(11.0, 10.0, 3.0, 0.5, 0.2), kp(11.0, 10.0, 3.0, 0.5, 2.0),
            kp(40.0, 40.0, 2.0, 0.3, 0.0),
        ];
        let kept = suppress_duplicate_positions(list, DEDUP_RADIUS_PX);
        let angles: Vec<f32> = kept.iter().map(|k| k.angle).collect();
        assert_eq!(angles, vec![0.1, 1.5, 0.0]);
    }

    /// Values in [-0.5, 0.5) in steps of 1/64, so that neighbours are often equal; with
    /// `nans`, some are NaN.
    fn noise(n: usize, seed: u32, nans: bool) -> Vec<f32> {
        let mut s = seed;
        (0..n)
            .map(|_| {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                if nans && s.is_multiple_of(97) { f32::NAN } else { (s >> 26) as f32 / 64.0 - 0.5 }
            })
            .collect()
    }

    fn bits(v: &[f32]) -> Vec<u32> {
        v.iter().map(|x| x.to_bits()).collect()
    }

    // The next tests compare the SIMD paths with the scalar ones; a native build has no
    // SIMD path, so they mean something only as wasm (crates/wasm-test.mjs).

    #[test]
    fn windows_read_four_columns_at_a_time_give_the_scalar_bits() {
        report_panics();
        for (w, h) in [(16, 16), (17, 23), (30, 19), (45, 41)] {
            for nans in [false, true] {
                let img = noise(w * h, 7 + w as u32, nans);
                for (kx, ky) in [(0.3, 0.6), (1.0, 1.0), (w as f32 / 2.0 + 0.37, h as f32 / 2.0 - 0.21), (w as f32 - 1.2, h as f32 - 1.0)] {
                    for (scale, angle, subpixel) in [(0.4, 0.0, true), (1.7, -3.1, false), (3.9, 2.2, true)] {
                        let at = format!("{w}x{h} ({kx}, {ky}) scale {scale} angle {angle}");
                        assert_eq!(
                            bits(&orientation_histogram::<true>(&img, w, h, kx, ky, scale, subpixel)),
                            bits(&orientation_histogram::<false>(&img, w, h, kx, ky, scale, subpixel)),
                            "orientation {at}"
                        );
                        assert_eq!(
                            bits(&compute_descriptor::<true>(&img, w, h, kx, ky, scale, angle, subpixel)),
                            bits(&compute_descriptor::<false>(&img, w, h, kx, ky, scale, angle, subpixel)),
                            "descriptor {at}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn rows_scanned_four_columns_at_a_time_find_the_same_extrema() {
        report_panics();
        for w in [16, 17, 18, 19, 33] {
            for nans in [false, true] {
                let dog: Vec<Vec<f32>> = (0..3).map(|i| noise(w * 40, 11 * w as u32 + i, nans)).collect();
                let (mut lanes, mut scalar) = (Vec::new(), Vec::new());
                for y in 1..39 {
                    for threshold in [0.0, 0.3, f32::NAN] {
                        row_extrema::<true>(&dog, w, 1, y, threshold, &mut lanes);
                        row_extrema::<false>(&dog, w, 1, y, threshold, &mut scalar);
                        assert_eq!(lanes, scalar, "width {w}, row {y}, threshold {threshold}");
                    }
                }
            }
        }
    }

    #[test]
    fn blur_sums_its_taps_in_order() {
        report_panics();
        for (w, h) in [(1, 1), (5, 3), (16, 16), (19, 17), (64, 9), (101, 33)] {
            for sigma in [0.5, 1.6, 3.1] {
                let src = noise(w * h, w as u32 + h as u32, true);
                let k = gaussian_kernel(sigma);
                let r = k.len() as i32 / 2;
                // One pass, tap by tap, along the axis that `step` picks.
                let pass = |src: &[f32], step: (i32, i32)| -> Vec<f32> {
                    (0..w * h)
                        .map(|p| {
                            let (x, y) = ((p % w) as i32, (p / w) as i32);
                            k.iter().enumerate().fold(0.0f32, |acc, (i, &kv)| {
                                let t = i as i32 - r;
                                let sx = clampi(x + step.0 * t, 0, w as i32 - 1) as usize;
                                let sy = clampi(y + step.1 * t, 0, h as i32 - 1) as usize;
                                acc + src[sy * w + sx] * kv
                            })
                        })
                        .collect()
                };
                let want = pass(&pass(&src, (1, 0)), (0, 1));
                let got = blur(&src, w, h, &k);
                for (g, v) in got.iter().zip(&want) {
                    assert!(g.to_bits() == v.to_bits() || g.is_nan() && v.is_nan(), "{w}x{h} sigma {sigma}: {g} and {v}");
                }
            }
        }
    }
}
