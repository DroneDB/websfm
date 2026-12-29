//! A window cell into a depth map: the frame's affine of the cell's tile, the projection,
//! the visibility test (orthoMosaic.js mapSight, holeMatch; orthoWindow.js looseTier) and
//! the lens warp
//! (core/sfm/displayFrame.js makeSampleMap), two cells at a time. The blocks of numbers
//! that describe them are laid out here and written by src/core/products/orthoKernel.js.

use crate::lanes::{splat, two, Two};

/// Math.round: the nearest integer, halves toward +∞ (not floor(x + 0.5), which rounds
/// the double below 0.5 up).
#[inline(always)]
pub fn round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

#[inline(always)]
fn round2(x: Two) -> Two {
    let f = x.floor();
    (x - f).ge(splat(0.5)).pick(f + splat(1.0), f)
}

/// A map's camera and depth (the block `CAM` of orthoKernel.js).
pub struct Map {
    r: [f64; 9],
    t: [f64; 3],
    pub fx: f64,
    fy: f64,
    cx: f64,
    cy: f64,
    centre: [f64; 3],
    up: [f64; 3],
    pub tol: f64,
    pub width: i32,
    height: i32,
    depth: *const f32,
    /// orthoWindow.js takesLoose.
    takes_loose: bool,
}

/// orthoWindow.js TIER_SCORE: a view that fails the depth test scores this much worse.
pub const TIER_SCORE: f64 = (1u32 << 24) as f64;

/// orthoWindow.js MOSAIC_HOLE_REACH.
const REACH: i32 = 2;

/// What two points of the ground are to a map: the lanes it sees, where it sees them.
pub struct Sight {
    pub seen: [bool; 2],
    /// 0 where the lane passes the depth test, else its looseTier.
    pub tier: [u8; 2],
    pub u: Two,
    pub v: Two,
    pub depth: Two,
    pub cos: Two,
}

#[inline(always)]
unsafe fn at(p: *const f64, i: usize) -> f64 {
    *p.add(i)
}

impl Map {
    /// # Safety
    ///
    /// `p` must point at the 27 numbers of a map, its depth pointer at `width × height` values.
    pub unsafe fn read(p: *const f64) -> Self {
        Map {
            r: core::array::from_fn(|i| at(p, i)),
            t: core::array::from_fn(|i| at(p, 9 + i)),
            fx: at(p, 12),
            fy: at(p, 13),
            cx: at(p, 14),
            cy: at(p, 15),
            centre: core::array::from_fn(|i| at(p, 16 + i)),
            up: core::array::from_fn(|i| at(p, 19 + i)),
            tol: at(p, 22),
            width: at(p, 23) as i32,
            height: at(p, 24) as i32,
            depth: at(p, 25) as usize as *const f32,
            takes_loose: at(p, 26) != 0.0,
        }
    }

    /// Per lane: whether the point lies before the camera and projects onto the map, the
    /// pixel it projects nearest to (column, row), its depth and where it projects.
    #[inline(always)]
    pub fn project(&self, p: &[Two; 3]) -> ([bool; 2], [f64; 2], [f64; 2], Two, Two, Two) {
        let r = &self.r;
        let row = |i: usize| splat(r[i]) * p[0] + splat(r[i + 1]) * p[1] + splat(r[i + 2]) * p[2];
        let zc = row(6) + splat(self.t[2]);
        let u = splat(self.fx) * ((row(0) + splat(self.t[0])) / zc) + splat(self.cx);
        let v = splat(self.fy) * ((row(3) + splat(self.t[1])) / zc) + splat(self.cy);
        let (ui, vi) = (round2(u), round2(v));
        // (a NaN is in no map)
        let on = zc
            .gt(splat(1e-9))
            .and(ui.ge(splat(0.0)))
            .and(vi.ge(splat(0.0)))
            .and(ui.lt(splat(self.width as f64)))
            .and(vi.lt(splat(self.height as f64)));
        (on.lanes(), ui.lanes(), vi.lanes(), zc, u, v)
    }

    /// The nearest depth that agrees within a hole's reach, never through a nearer surface
    /// (orthoMosaic.js holeMatch).
    unsafe fn hole_match(&self, ui: i32, vi: i32, zc: f64) -> bool {
        let near = zc * (1.0 - self.tol);
        for rr in 1..=REACH {
            let mut found = false;
            for dv in -rr..=rr {
                for du in -rr..=rr {
                    if du.abs().max(dv.abs()) != rr {
                        continue;
                    }
                    let (uu, vv) = (ui + du, vi + dv);
                    if uu < 0 || vv < 0 || uu >= self.width || vv >= self.height {
                        continue;
                    }
                    let sj = *self.depth.add((vv * self.width + uu) as usize) as f64;
                    if !(sj > 0.0) {
                        continue;
                    }
                    if sj < near {
                        return false;
                    }
                    if !found && (sj - zc).abs() <= self.tol * zc {
                        found = true;
                    }
                }
            }
            if found {
                return true;
            }
        }
        false
    }

    /// The tier of a view that fails the depth test at (ui, vi), its depth there `stored`
    /// (orthoWindow.js looseTier).
    unsafe fn loose_tier(&self, stored: f64, ui: i32, vi: i32, zc: f64) -> u8 {
        if stored > 0.0 {
            return 2;
        }
        let near = zc * (1.0 - self.tol);
        for dv in -REACH..=REACH {
            for du in -REACH..=REACH {
                let (uu, vv) = (ui + du, vi + dv);
                if uu < 0 || vv < 0 || uu >= self.width || vv >= self.height {
                    continue;
                }
                let d = *self.depth.add((vv * self.width + uu) as usize) as f64;
                if d > 0.0 && d < near {
                    return 2;
                }
            }
        }
        1
    }

    /// Which of the lanes `live` the map sees from above the surface (orthoMosaic.js
    /// mapSight, the matching cost apart: the caller's runs have no cost limit). A lane
    /// marked `loose` is seen where it fails the depth test too.
    ///
    /// # Safety
    ///
    /// The depth pointer must be the map's.
    #[inline(always)]
    pub unsafe fn see(&self, p: &[Two; 3], live: [bool; 2], loose: [bool; 2]) -> Sight {
        let (on, ui, vi, zc, u, v) = self.project(p);
        let mut seen = [live[0] && on[0], live[1] && on[1]];
        let mut tier = [0u8; 2];
        let depths = zc.lanes();
        for k in 0..2 {
            if !seen[k] {
                continue;
            }
            let (c, r, z) = (ui[k] as i32, vi[k] as i32, depths[k]);
            let stored = *self.depth.add((r * self.width + c) as usize) as f64;
            let passes = if stored > 0.0 {
                !((stored - z).abs() > self.tol * z)
            } else {
                self.hole_match(c, r, z)
            };
            if !passes {
                if loose[k] && self.takes_loose {
                    tier[k] = self.loose_tier(stored, c, r, z);
                } else {
                    seen[k] = false;
                }
            }
        }
        let mut cos = splat(0.0);
        if seen[0] || seen[1] {
            let dx = splat(self.centre[0]) - p[0];
            let dy = splat(self.centre[1]) - p[1];
            let dz = splat(self.centre[2]) - p[2];
            let up = &self.up;
            cos = (splat(up[0]) * dx + splat(up[1]) * dy + splat(up[2]) * dz)
                / (dx * dx + dy * dy + dz * dz).sqrt();
            let above = cos.gt(splat(1e-3)).lanes();
            seen = [seen[0] && above[0], seen[1] && above[1]];
        }
        Sight { seen, tier, u, v, depth: zc, cos }
    }
}

/// A block window on the grid, with the affines of its tiles (the block `WIN`).
pub struct Window {
    x0: i32,
    y0: i32,
    pub width: i32,
    gsd: f64,
    origin_x: f64,
    origin_y: f64,
    pub data: *const f32,
    pub mask: *const u8,
    tiles: *const f64,
    across: i32,
    shift_x: i32,
    shift_y: i32,
}

/// Cells a side of a tile (orthoWindow.js WIN_TILE).
const TILE: i32 = 64;

/// P = P0 + A·(c − c0), the frame's affine or a tile's: 15 numbers.
#[derive(Clone, Copy)]
struct Affine {
    c0: [f64; 3],
    p0: [f64; 3],
    a: [f64; 9],
}

impl Window {
    /// # Safety
    ///
    /// `p` must point at the 13 numbers of a window; its pointers at the window's arrays.
    pub unsafe fn read(p: *const f64) -> Self {
        Window {
            x0: at(p, 0) as i32,
            y0: at(p, 1) as i32,
            width: at(p, 2) as i32,
            gsd: at(p, 4),
            origin_x: at(p, 5),
            origin_y: at(p, 6),
            data: at(p, 7) as usize as *const f32,
            mask: at(p, 8) as usize as *const u8,
            tiles: at(p, 9) as usize as *const f64,
            across: at(p, 10) as i32,
            shift_x: at(p, 11) as i32,
            shift_y: at(p, 12) as i32,
        }
    }

    /// Which of the cells i and i + 1 (the second only where `both`) have a surface, and
    /// their heights.
    ///
    /// # Safety
    ///
    /// The cells must be in the window.
    #[inline(always)]
    pub unsafe fn pair(&self, i: usize, both: bool) -> ([bool; 2], Two) {
        let j = if both { i + 1 } else { i };
        (
            [*self.mask.add(i) != 0, both && *self.mask.add(j) != 0],
            two(*self.data.add(i) as f64, *self.data.add(j) as f64),
        )
    }

    /// The centres of cells (c, r) and, where `both`, (c + 1, r) in the model's frame,
    /// each by the affine of its own tile.
    ///
    /// # Safety
    ///
    /// The cells must be in the window.
    #[inline(always)]
    pub unsafe fn points(&self, c: i32, r: i32, z: Two, both: bool) -> [Two; 3] {
        let tile = self.tile(c, r);
        let p = self.point(&self.affine(tile), c, r, z);
        let next = if both { self.tile(c + 1, r) } else { tile };
        if next == tile {
            return p;
        }
        let q = self.point(&self.affine(next), c, r, z);
        let second = two(0.0, 1.0).gt(splat(0.5));
        core::array::from_fn(|i| second.pick(q[i], p[i]))
    }

    #[inline(always)]
    fn tile(&self, c: i32, r: i32) -> i32 {
        (r + self.shift_y) / TILE * self.across + (c + self.shift_x) / TILE
    }

    /// The affine of tile `t`.
    #[inline(always)]
    unsafe fn affine(&self, t: i32) -> Affine {
        let p = self.tiles.add(15 * t as usize);
        Affine {
            c0: [at(p, 0), at(p, 1), at(p, 2)],
            p0: [at(p, 3), at(p, 4), at(p, 5)],
            a: core::array::from_fn(|i| at(p, 6 + i)),
        }
    }

    #[inline(always)]
    fn point(&self, aff: &Affine, c: i32, r: i32, z: Two) -> [Two; 3] {
        let x = |c: i32| self.origin_x + ((self.x0 + c) as f64 + 0.5) * self.gsd;
        let y = self.origin_y - ((self.y0 + r) as f64 + 0.5) * self.gsd;
        let dx = two(x(c), x(c + 1)) - splat(aff.c0[0]);
        let dy = splat(y - aff.c0[1]);
        let dz = z - splat(aff.c0[2]);
        let (a, p0) = (&aff.a, &aff.p0);
        core::array::from_fn(|i| {
            splat(p0[i]) + splat(a[3 * i]) * dx + splat(a[3 * i + 1]) * dy + splat(a[3 * i + 2]) * dz
        })
    }
}

/// A lens model's coefficients: k1 to k6, p1, p2, b1, b2 (Brown or rational).
#[derive(Clone, Copy)]
struct Brown([f64; 10]);

impl Brown {
    /// distortion.js distortPixel over the camera (fx, fy, cx, cy).
    #[inline(always)]
    fn apply(&self, k: &[f64; 4], u: Two, v: Two) -> (Two, Two) {
        let [k1, k2, k3, k4, k5, k6, p1, p2, b1, b2] = self.0;
        let [fx, fy, cx, cy] = *k;
        let (x, y) = ((u - splat(cx)) / splat(fx), (v - splat(cy)) / splat(fy));
        let r2 = x * x + y * y;
        let poly = |a: f64, b: f64, c: f64| splat(1.0) + r2 * (splat(a) + r2 * (splat(b) + r2 * splat(c)));
        let radial = poly(k1, k2, k3) / poly(k4, k5, k6);
        let xy = x * y;
        let xd = x * radial + splat(2.0 * p1) * xy + splat(p2) * (r2 + splat(2.0) * x * x);
        let yd = y * radial + splat(p1) * (r2 + splat(2.0) * y * y) + splat(2.0 * p2) * xy;
        let px = if b1 != 0.0 || b2 != 0.0 {
            splat(fx + b1) * xd + splat(b2) * yd + splat(cx)
        } else {
            splat(fx) * xd + splat(cx)
        };
        (px, splat(fy) * yd + splat(cy))
    }
}

/// A rolling-shutter photo's warp (rollingShutter.js rollingShutterPixel).
struct Shutter {
    w: [f64; 3],
    tau: f64,
    depth: f64,
    plane: Option<([f64; 3], f64)>,
    axis: i32,
    rows: f64,
}

impl Shutter {
    #[inline(always)]
    fn apply(&self, k: &[f64; 4], x: Two, y: Two) -> (Two, Two) {
        let [fx, fy, cx, cy] = *k;
        let (rx, ry) = ((x - splat(cx)) / splat(fx), (y - splat(cy)) / splat(fy));
        let mut z = splat(self.depth);
        if let Some((n, d)) = self.plane {
            // the plane's depth, unless the ray grazes it (then the median)
            let den = splat(n[0]) * rx + splat(n[1]) * ry + splat(n[2]);
            let zp = splat(d) / den;
            let take = den
                .gt(splat(0.0))
                .and(zp.gt(splat(self.depth / 4.0)))
                .and(zp.lt(splat(self.depth * 4.0)));
            z = take.pick(zp, z);
        }
        let (px, py) = (z * rx, z * ry);
        let (mut u, mut v) = (x, y);
        let (m, rows) = (splat(0.5 * self.rows), splat(self.rows));
        // the lanes whose point went behind the camera keep the pixel given
        let mut behind = splat(0.0).gt(splat(0.0));
        for _ in 0..4 {
            // geometry.js readoutFraction
            let fraction = match self.axis {
                0 => (v - m) / rows,
                1 => (m - v) / rows,
                2 => (u - m) / rows,
                _ => (m - u) / rows,
            };
            let s = splat(self.tau) * fraction;
            let zc = z - s * splat(self.w[2]);
            behind = behind.or(zc.gt(splat(1e-9)).not());
            u = (splat(fx) * (px - s * splat(self.w[0]))) / zc + splat(cx);
            v = (splat(fy) * (py - s * splat(self.w[1]))) / zc + splat(cy);
        }
        (behind.pick(x, u), behind.pick(y, v))
    }
}

/// A film scan's affine and frame (fiducials.js canonicalToScan).
struct Film {
    a: [f64; 6],
    pitch: f64,
    origin: [f64; 2],
    y_down: bool,
}

/// Depth-map pixel → photo pixel: makeSampleMap's chain, for what of it is arithmetic.
pub struct Lens {
    identity: bool,
    out_x: f64,
    out_y: f64,
    k: [f64; 4],
    shutter: Option<Shutter>,
    self_cal: Option<Brown>,
    dist: Option<Brown>,
    film: Option<Film>,
    src_x: f64,
    src_y: f64,
}

impl Lens {
    /// # Safety
    ///
    /// `p` must point at the 56 numbers of a lens (orthoKernel.js writes them).
    pub unsafe fn read(p: *const f64) -> Self {
        let block = |i: usize| Brown(core::array::from_fn(|j| at(p, i + j)));
        Lens {
            identity: at(p, 0) != 0.0,
            out_x: at(p, 1),
            out_y: at(p, 2),
            src_x: at(p, 3),
            src_y: at(p, 4),
            k: [at(p, 5), at(p, 6), at(p, 7), at(p, 8)],
            self_cal: (at(p, 9) != 0.0).then(|| block(10)),
            dist: (at(p, 20) != 0.0).then(|| block(21)),
            shutter: (at(p, 31) != 0.0).then(|| Shutter {
                w: [at(p, 32), at(p, 33), at(p, 34)],
                tau: at(p, 35),
                depth: at(p, 36),
                plane: (at(p, 37) != 0.0).then(|| ([at(p, 38), at(p, 39), at(p, 40)], at(p, 41))),
                axis: at(p, 42) as i32,
                rows: at(p, 43),
            }),
            film: (at(p, 44) != 0.0).then(|| Film {
                a: core::array::from_fn(|i| at(p, 45 + i)),
                pitch: at(p, 51),
                origin: [at(p, 52), at(p, 53)],
                y_down: at(p, 54) != 0.0,
            }),
        }
    }

    #[inline(always)]
    pub fn apply(&self, u: Two, v: Two) -> (Two, Two) {
        if self.identity {
            return (u, v);
        }
        // geometry.js fromScaledPx, toScaledPx; a factor of 1 is left alone, bits and all
        let from = |x: Two, s: f64| if s == 1.0 { x } else { (x + splat(0.5)) / splat(s) - splat(0.5) };
        let (mut x, mut y) = (from(u, self.out_x), from(v, self.out_y));
        if let Some(rs) = &self.shutter {
            (x, y) = rs.apply(&self.k, x, y);
        }
        if let Some(lens) = &self.self_cal {
            (x, y) = lens.apply(&self.k, x, y);
        }
        if let Some(lens) = &self.dist {
            (x, y) = lens.apply(&self.k, x, y);
        }
        if let Some(film) = &self.film {
            let mm_x = x * splat(film.pitch) + splat(film.origin[0]);
            let mm_y = if film.y_down {
                splat(film.origin[1]) - y * splat(film.pitch)
            } else {
                y * splat(film.pitch) + splat(film.origin[1])
            };
            let [a, b, c, d, e, f] = film.a;
            let det = splat(a * e - b * d);
            let (rx, ry) = (mm_x - splat(c), mm_y - splat(f));
            x = (splat(e) * rx - splat(b) * ry) / det;
            y = (splat(-d) * rx + splat(a) * ry) / det;
        }
        let to = |x: Two, s: f64| if s == 1.0 { x } else { (x + splat(0.5)) * splat(s) - splat(0.5) };
        (to(x, self.src_x), to(y, self.src_y))
    }
}
