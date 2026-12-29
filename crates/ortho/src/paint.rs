//! The colour samples: the photo's cut (orthoWindow.js sampleCut), the hard-seam mosaic of
//! pass 2 (orthoMosaic.js blendFromMap), the ring of pass 3 (orthoPaint.js) and the
//! blended window back in sRGB.

use crate::camera::{round, Lens, Map, Window};
use wasm_bindgen::prelude::wasm_bindgen;

const NONE: u16 = 0xffff;
/// Cells a side of a tile of the cut, and a tile's bytes (orthoWindow.js).
const SIDE: i32 = 32;
const TILE_BYTES: usize = 3 * 32 * 32;

/// A decoded photo cut to its tiles (the block `PHOTO`): tile t of the table is the t-th
/// 32 × 32 packed RGB tile of the bytes, or −1.
struct Photo {
    width: i32,
    height: i32,
    bytes: *const u8,
    tiles: *const i32,
    /// sRGB → linear, 257 steps (colourGains.js)
    linear: *const f64,
}

impl Photo {
    unsafe fn read(p: *const f64) -> Self {
        Photo {
            width: *p as i32,
            height: *p.add(1) as i32,
            bytes: *p.add(2) as usize as *const u8,
            tiles: *p.add(3) as usize as *const i32,
            linear: *p.add(4) as usize as *const f64,
        }
    }

    #[inline(always)]
    unsafe fn pixel(&self, x: i32, y: i32) -> Option<*const u8> {
        let across = (self.width + SIDE - 1) / SIDE;
        let t = *self.tiles.add((y / SIDE * across + x / SIDE) as usize);
        (t >= 0).then(|| {
            self.bytes
                .add(t as usize * TILE_BYTES + 3 * ((y % SIDE) * SIDE + x % SIDE) as usize)
        })
    }

    /// colourGains.js srgbToLinear of a sample as samplePhoto stores it (a Float32Array).
    #[inline(always)]
    unsafe fn to_linear(&self, v: f32) -> f64 {
        let v = v as f64;
        if !(v > 0.0) {
            return 0.0;
        }
        if v >= 255.0 {
            return 1.0;
        }
        let f = v.floor();
        let a = *self.linear.add(f as usize);
        a + (*self.linear.add(f as usize + 1) - a) * (v - f)
    }

    /// The sample at (qx, qy) in linear light: None where the photo does not reach, Err
    /// where the cut does not hold a pixel it takes.
    #[inline(always)]
    unsafe fn sample(&self, qx: f64, qy: f64) -> Result<Option<[f64; 3]>, ()> {
        let (w, h) = (self.width as f64, self.height as f64);
        if !(qx >= -0.5 && qy >= -0.5 && qx <= w - 0.5 && qy <= h - 0.5) {
            return Ok(None);
        }
        let (right, bottom) = (self.width - 1, self.height - 1);
        let x0 = (qx.floor() as i32).min(right).max(0);
        let y0 = (qy.floor() as i32).min(bottom).max(0);
        let (fx, fy) = (qx - x0 as f64, qy - y0 as f64);
        let (x1, y1) = ((x0 + 1).min(right), (y0 + 1).min(bottom));
        let (Some(a), Some(b), Some(c), Some(d)) = (
            self.pixel(x0, y0),
            self.pixel(x1, y0),
            self.pixel(x0, y1),
            self.pixel(x1, y1),
        ) else {
            return Err(());
        };
        Ok(Some(core::array::from_fn(|k| {
            let top = *a.add(k) as f64 * (1.0 - fx) + *b.add(k) as f64 * fx;
            let bot = *c.add(k) as f64 * (1.0 - fx) + *d.add(k) as f64 * fx;
            self.to_linear((top * (1.0 - fy) + bot * fy) as f32)
        })))
    }
}

/// orthoMosaic.js blendFromMap over the box [x0, x1) × [y0, y1) of a window, for a map with
/// no matching cost limit: its cells and the cells of its seam band into `sums`, the cells
/// it stands in for into `fallback`. → 1 where a sample fell outside the photo's cut.
///
/// # Safety
///
/// Every pointer must point at what the JavaScript side lays out for the window.
#[wasm_bindgen]
pub unsafe fn colour(
    map: *const f64,
    win: *const f64,
    lens: *const f64,
    photo: *const f64,
    bx0: i32,
    by0: i32,
    bx1: i32,
    by1: i32,
    seam3: i32,
    mi: u16,
    g0: f64,
    g1: f64,
    g2: f64,
    raw: *const u16,
    label: *const u16,
    dist: *const u16,
    sums: *mut f32,
    fallback: *mut f32,
    flags: *mut u8,
) -> u32 {
    let (map, win) = (Map::read(map), Window::read(win));
    let (lens, photo) = (Lens::read(lens), Photo::read(photo));
    let gains = [g0, g1, g2];
    for r in by0..by1 {
        let row = (r * win.width) as usize;
        let mut c = bx0;
        while c < bx1 {
            let both = c + 1 < bx1;
            // per lane: the distance to the map's own cells, whether it stands in, and
            // whether the cell takes its colour at all
            let mut dist_of = [0i32; 2];
            let mut in_band = [false; 2];
            let mut stands_in = [false; 2];
            let mut own = [false; 2];
            let mut wanted = [false; 2];
            for k in 0..=usize::from(both) {
                let idx = row + c as usize + k;
                if *win.mask.add(idx) == 0 {
                    continue;
                }
                own[k] = *label.add(idx) == mi;
                dist_of[k] = if seam3 != 0 {
                    *dist.add(idx) as i32
                } else if own[k] {
                    0
                } else {
                    0xffff
                };
                in_band[k] = dist_of[k] == 0 || dist_of[k] < seam3;
                stands_in[k] = !own[k] && *raw.add(idx) == mi;
                wanted[k] = in_band[k] || stands_in[k];
            }
            if wanted[0] || wanted[1] {
                let (_, z) = win.pair(row + c as usize, both);
                // The cell's own pass-1 choice may be a view that fails the depth test.
                let loose: [bool; 2] =
                    core::array::from_fn(|k| wanted[k] && *raw.add(row + c as usize + k) == mi);
                let sight = map.see(&win.points(c, r, z, both), wanted, loose);
                if sight.seen[0] || sight.seen[1] {
                    let (qx, qy) = lens.apply(sight.u, sight.v);
                    let (qx, qy) = (qx.lanes(), qy.lanes());
                    for k in 0..2 {
                        if !sight.seen[k] {
                            continue;
                        }
                        let px = match photo.sample(qx[k], qy[k]) {
                            Ok(Some(px)) => px,
                            Ok(None) => continue,
                            Err(()) => return 1,
                        };
                        let idx = row + c as usize + k;
                        let lin: [f64; 3] = core::array::from_fn(|j| gains[j] * px[j]);
                        if in_band[k] {
                            let d = dist_of[k];
                            let wt = if d == 0 { 1.0 } else { (seam3 - d) as f64 / seam3 as f64 };
                            let s = sums.add(4 * idx);
                            for j in 0..3 {
                                *s.add(j) = (*s.add(j) as f64 + wt * lin[j]) as f32;
                            }
                            *s.add(3) = (*s.add(3) as f64 + wt) as f32;
                            if own[k] {
                                *flags.add(idx) |= 1;
                            }
                        }
                        if stands_in[k] {
                            for j in 0..3 {
                                *fallback.add(3 * idx + j) = lin[j] as f32;
                            }
                            *flags.add(idx) |= 2;
                        }
                    }
                }
            }
            c += 2;
        }
    }
    0
}

/// orthoPaint.js add, its ring: over `n` rectangles, each inside a tile, the map's colour
/// difference to the base of the cells within the ring of its own, into the box's `d`
/// (3 floats a cell, box [x0, y0, bw]). → 1 where a sample fell outside the photo's cut.
///
/// # Safety
///
/// As `colour`.
#[wasm_bindgen]
pub unsafe fn ring(
    map: *const f64,
    win: *const f64,
    lens: *const f64,
    photo: *const f64,
    rects: *const i32,
    n: usize,
    x0: i32,
    y0: i32,
    bw: i32,
    ring3: u32,
    g0: f64,
    g1: f64,
    g2: f64,
    eff: *const u16,
    dist: *const u16,
    base: *const f32,
    d: *mut f32,
) -> u32 {
    let (map, win) = (Map::read(map), Window::read(win));
    let (lens, photo) = (Lens::read(lens), Photo::read(photo));
    let gains = [g0, g1, g2];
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
                let both = c + 1 < c1;
                let mut wanted = [false; 2];
                for k in 0..=usize::from(both) {
                    let i = row + c as usize + k;
                    let dd = *dist.add(i) as u32;
                    wanted[k] = !(dd == 0 || dd > ring3 || *eff.add(i) == NONE);
                }
                if wanted[0] || wanted[1] {
                    let (_, z) = win.pair(row + c as usize, both);
                    // The ring takes only views that pass the depth test.
                    let sight = map.see(&win.points(c, r, z, both), wanted, [false; 2]);
                    if sight.seen[0] || sight.seen[1] {
                        let (qx, qy) = lens.apply(sight.u, sight.v);
                        let (qx, qy) = (qx.lanes(), qy.lanes());
                        for k in 0..2 {
                            if !sight.seen[k] {
                                continue;
                            }
                            let px = match photo.sample(qx[k], qy[k]) {
                                Ok(Some(px)) => px,
                                Ok(None) => continue,
                                Err(()) => return 1,
                            };
                            let i = row + c as usize + k;
                            let q = d.add(3 * ((r - y0) * bw + c + k as i32 - x0) as usize);
                            for j in 0..3 {
                                *q.add(j) = (gains[j] * px[j] - *base.add(4 * i + j) as f64) as f32;
                            }
                        }
                    }
                }
                c += 2;
            }
        }
    }
    0
}

/// colourGains.js highlightScale: the factor on a pixel's linear channels, its brightest
/// being `m`; `white` is where the shoulder puts a photo's own white (highlightWhite).
fn highlight_scale(m: f64, knee: f64, white: f64, top: f64) -> f64 {
    if !(top > 1.0 && m > knee) {
        return 1.0;
    }
    if m > 1.0 {
        return (white + (1.0 - white) * ((m - 1.0) / (top - 1.0)).min(1.0)) / m;
    }
    let d = m - knee;
    (m - ((1.0 - white) / ((1.0 - knee) * (1.0 - knee))) * d * d) / m
}

/// The blended window: each cell's label and, where it has one, its colour as sRGB bytes
/// (colourGains.js encodeLinear: the highlight shoulder, then linearToSrgb's table of
/// 65,537 steps).
///
/// # Safety
///
/// Every array must hold `n` cells.
#[wasm_bindgen]
pub unsafe fn compose(
    eff: *const u16,
    base: *const f32,
    table: *const u8,
    n: usize,
    knee: f64,
    white: f64,
    top: f64,
    labels: *mut u16,
    rgba: *mut u8,
) {
    const STEPS: f64 = 65536.0;
    for i in 0..n {
        let l = *eff.add(i);
        *labels.add(i) = l;
        if l == NONE {
            continue;
        }
        let linear: [f64; 3] = core::array::from_fn(|k| *base.add(4 * i + k) as f64);
        let scale = highlight_scale(linear[0].max(linear[1]).max(linear[2]), knee, white, top);
        for (k, &channel) in linear.iter().enumerate() {
            let v = channel * scale;
            let at = if v > 0.0 {
                if v < 1.0 {
                    round(v * STEPS) as usize
                } else {
                    STEPS as usize
                }
            } else {
                0
            };
            *rgba.add(4 * i + k) = *table.add(at);
        }
        *rgba.add(4 * i + 3) = 255;
    }
}
