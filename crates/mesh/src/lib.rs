// Screened Poisson surface reconstruction → WASM. Wraps the vendored
// `poisson_reconstruction` crate behind flat-buffer wasm-bindgen entry points,
// matching the byte-buffer style of the other crates. Input is the dense cloud's
// oriented per-point normals (the reused PatchMatch plane normals) plus an optional
// per-sample support weight; output is one indexed triangle mesh.
//
// The solve itself is upstream's. What this file adds is everything PoissonRecon
// ships as a *second* program (SurfaceTrimmer) plus a floater filter, because a
// screened-Poisson surface over a photogrammetric cloud is not usable without them:
//   1. **Density trimming.** Every input sample — including a lone stray point — gets
//      octree leaves, and the solver's adaptive splat puts a sparse sample on a
//      *coarser* layer with a *larger* weight (Kazhdan's area weighting, right for an
//      under-sampled real surface). A floater therefore becomes a closed blob a few
//      coarse cells wide, and the watertight solution also extrapolates a hull far past
//      the data. Both lie where the samples' *support* is low, so we splat each
//      sample's support weight (how many raw points it stands for) onto a coarse grid
//      and drop triangles whose support falls below a fraction of the median sample's.
//   2. **Hole refill.** A small trimmed region that is closed and entirely surrounded by
//      kept surface is a hole the solve legitimately bridged; it goes back in
//      (PoissonRecon's `--aRatio`).
//   3. **Small-component removal.** What survives trimming but is not attached to the
//      main surface (a dense leftover cluster) is dropped by area share.
// The distance trim (`trim_dist`) predates these and is kept: it removes extrapolated
// sheets, but cannot remove a floater blob, which by construction lies within any trim
// radius of its own floater points.
//
// NOTE on parameters: the classic PoissonRecon `--samplesPerNode` knob is not
// exposed by this library; its closest quality lever is the *screening* weight.

use nalgebra::{Point3, Vector3};
use poisson_reconstruction::marching_cubes::{march_cell, Corners, MeshBuffers};
use poisson_reconstruction::{PoissonBuilder, PoissonReconstruction};
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use wasm_bindgen::prelude::*;

// The threaded build's pool (feature `threads`). JS gives each thread a worker that shares
// this module's memory and calls `pool_thread`, which waits, and then makes the pool
// (`pool_new`, which returns once every thread runs). The workers are JS's own, so that a
// thread which traps is caught where it runs and the caller, which waits for it, can be
// ended. The pool is the module's own and not rayon's global one, which never ends: after
// `pool_end` every `pool_thread` returns, and no worker is left blocked in a wait.
#[cfg(all(feature = "threads", target_arch = "wasm32"))]
mod pool {
    use std::sync::{Condvar, Mutex};
    use wasm_bindgen::prelude::*;

    // The threads of the pool that no worker runs yet, and the workers' wait for one.
    static WAITING: Mutex<Vec<rayon::ThreadBuilder>> = Mutex::new(Vec::new());
    static MADE: Condvar = Condvar::new();
    static POOL: Mutex<Option<rayon::ThreadPool>> = Mutex::new(None);

    /// A pool of `n` threads, on which the solves after this run.
    #[wasm_bindgen]
    pub fn pool_new(n: u32) {
        super::keep_panic_messages();
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(n as usize)
            .spawn_handler(|thread| {
                WAITING.lock().unwrap().push(thread);
                MADE.notify_one();
                Ok(())
            })
            .build();
        *POOL.lock().unwrap() = Some(pool.expect("the pool of the solve"));
    }

    /// Run one thread of the pool on the calling worker, until `pool_end`.
    #[wasm_bindgen]
    pub fn pool_thread() {
        let waiting = WAITING.lock().unwrap();
        let thread = MADE.wait_while(waiting, |w| w.is_empty()).unwrap().pop();
        if let Some(thread) = thread {
            thread.run();
        }
    }

    /// Tell the threads to end. It does not wait for them.
    #[wasm_bindgen]
    pub fn pool_end() {
        drop(POOL.lock().unwrap().take());
    }

    /// `work` on a thread of the pool, while the caller waits.
    pub fn on_pool<R: Send>(work: impl FnOnce() -> R + Send) -> R {
        POOL.lock().unwrap().as_ref().expect("pool_new comes first").install(work)
    }
}
#[cfg(all(feature = "threads", target_arch = "wasm32"))]
use pool::on_pool;

/// Without a pool of its own the module works where it is called.
#[cfg(not(all(feature = "threads", target_arch = "wasm32")))]
fn on_pool<R>(work: impl FnOnce() -> R) -> R {
    work()
}

// Density estimation runs this many octree levels coarser than max depth — a couple
// of levels back keeps the kernel robust to sampling holes without losing detail.
const DENSITY_DEPTH_BACKOFF: usize = 2;
// Conjugate-gradient iteration cap per multigrid level. A cap, not a count: the solve
// stops at a relative residual of 1e-6, which takes ≤ 10 on the test spheres.
const RELAXATION_ITERS: usize = 50;
// Two directions face the same way when they are within 60 degrees: the cosine of that.
const SAME_WAY: f64 = 0.5;
// The cells of the samples' outline (Footprint) that the reach of `near_keep` spans.
const FOOTPRINT_CELLS: usize = 6;
// The trimming support grid is this many octree levels coarser than the leaves (cell =
// leaf · 2^backoff), the same backoff the solver uses for its own density estimate. One
// leaf would make the support field as patchy as the sampling itself; four leaves
// averages ~16 surface samples per cell, which is what lets a single stray sample stand
// out against the surface by an order of magnitude.
const TRIM_DENSITY_BACKOFF: i32 = 2;

/// Post-solve cleanup. Every field ≤ 0 disables that stage, so `Default` is the raw,
/// untrimmed Poisson surface.
#[derive(Clone, Copy, Debug, Default)]
pub struct MeshOptions {
    /// World-unit radius: drop a triangle all of whose vertices are farther than this
    /// from every sample.
    pub trim_dist: f64,
    /// Drop a triangle whose mean vertex support is below this fraction of the median
    /// sample's support. Unit-free, so one value means the same on every scene.
    pub density_ratio: f64,
    /// Re-add a density-trimmed region that is closed, bordered by kept surface, and
    /// smaller than this fraction of the kept area (a hole the solve bridged).
    pub hole_area_ratio: f64,
    /// Drop a connected component smaller than this fraction of the largest one's area.
    pub min_component_share: f64,
    /// The median support the density trim is relative to, when it is given (> 0): a tile
    /// of a larger scene trims against the whole scene's median, not its own
    /// (core/products/meshTiles.js supportMedian). 0 = the median over these samples.
    pub median_support: f64,
    /// A triangle the density trim would remove is kept when it faces `up`, each of its
    /// corners has a sample within this distance that faces the way it does, and it lies
    /// within the outline of the samples seen from above (0 = off). Where the photos'
    /// coverage thins out, at the edges of a flight, the surface is measured by few points,
    /// which the support calls no surface. The outline keeps what the solve makes past the
    /// last sample out, the facing what it makes far from any.
    pub near_keep: f64,
    /// The scene's vertical, of unit length, for `near_keep` (zero = none, and nothing is
    /// kept).
    pub up: Vector3<f64>,
    /// The borders of a tile of a larger scene: the surface is then followed by the solve's
    /// values beside them ([`Seam`]).
    pub seam: Option<Seam>,
}

/// The borders of a tile to its neighbours. Each tile of a scene solves its own surface, and
/// where two meet they differ by a little. So a tile gives its triangles only of the cells
/// farther than `width` inside its core; beside a border it gives the values its solve has at
/// the corners of the leaf cells, and the join brings the tiles' values to one and makes the
/// surface there ([`march_cells`], core/products/meshTiles.js). What the trim removes is
/// given too, with a mark: holes are filled over the joined surface ([`fill_holes`]).
#[derive(Clone, Copy, Debug)]
pub struct Seam {
    /// The origin of the scene's leaf grid.
    pub origin: [f64; 3],
    /// The two axes the tiles are cut across.
    pub axes: [usize; 2],
    /// The tile's cells along each of them, from the first to past the last (infinite where
    /// it has no neighbour).
    pub core: [[f64; 2]; 2],
    /// The cells on each side of a border that the join makes.
    pub width: f64,
    /// Of those, the values are given of the ones within this many cells of the tile's own
    /// surface.
    pub reach: i32,
}

// The corners of a cell, in the order of the marching cubes tables.
const CORNERS: [[i32; 3]; 8] =
    [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];

fn write_ints<'a>(out: &mut Vec<u8>, values: impl IntoIterator<Item = &'a i32>) {
    for v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

impl Seam {
    /// `[originX, originY, originZ, axisA, axisB, a0, a1, b0, b1, width, reach]`, or None for
    /// any other length.
    fn from_slice(v: &[f64]) -> Option<Self> {
        match *v {
            [x, y, z, a, b, a0, a1, b0, b1, width, reach] => Some(Self {
                origin: [x, y, z],
                axes: [a as usize, b as usize],
                core: [[a0, a1], [b0, b1]],
                width,
                reach: reach as i32,
            }),
            _ => None,
        }
    }

    /// How many cells inside the tile's core a cell lies (negative: outside it).
    fn inside(&self, cell: [i32; 3]) -> f64 {
        let mut least = f64::INFINITY;
        for (k, [from, to]) in self.core.into_iter().enumerate() {
            let c = f64::from(cell[self.axes[k]]);
            least = least.min(c - from).min(to - 1.0 - c);
        }
        least
    }

    /// Whether the join makes the surface of a cell.
    fn beside(&self, cell: [i32; 3]) -> bool {
        let d = self.inside(cell);
        d >= -self.width && d < self.width
    }

    /// The cells of the bands that stand against the tile's own cells and that the extraction
    /// may enter: those `within` reach of the samples.
    fn face(&self, cells: &mut Vec<[i32; 3]>, leaf: f64, points: &[Point3<f64>], within: &PointProximity) {
        let cell_of = |v: f64, k: usize| ((v - self.origin[k]) / leaf).floor() as i32;
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for p in points {
            for k in 0..3 {
                lo[k] = lo[k].min(cell_of(p[k], k));
                hi[k] = hi[k].max(cell_of(p[k], k));
            }
        }
        let margin = (within.radius2.sqrt() / leaf).ceil() as i32;
        for (side, across) in self.axes.into_iter().enumerate() {
            let [from, to] = self.core[side];
            for at in [from + self.width - 1.0, to - self.width] {
                if !at.is_finite() {
                    continue;
                }
                let (u, v) = ((across + 1) % 3, (across + 2) % 3);
                for i in lo[u] - margin..=hi[u] + margin {
                    for j in lo[v] - margin..=hi[v] + margin {
                        let mut cell = [0; 3];
                        (cell[across], cell[u], cell[v]) = (at as i32, i, j);
                        if self.inside(cell) != self.width - 1.0 {
                            continue;
                        }
                        let [x, y, z] =
                            [0, 1, 2].map(|k| self.origin[k] + (f64::from(cell[k]) + 0.5) * leaf);
                        if within.near(x, y, z) {
                            cells.push(cell);
                        }
                    }
                }
            }
        }
    }

    /// What follows the tile's mesh, the grid edge of each of its vertices and the trim's mark
    /// on each triangle: `[u32 cells] [i32 x,y,z of each] [f32 the 8 values of each]`, the cells
    /// in the order of x, with the implicit function less `iso` at their corners. The cells are those beside a border within
    /// `reach` of the surface as extracted, before any trim; and of the ones against the tile's
    /// own cells all that the extraction may enter (`within` of `points`; where nothing bounds
    /// the extraction, as with no trim, those as near them as the density trim would reach),
    /// whether or not this solve has a surface there: a neighbour's surface must meet these
    /// values at that face.
    fn append(
        &self,
        out: &mut Vec<u8>,
        poisson: &PoissonReconstruction,
        iso: f64,
        buffers: &MeshBuffers,
        corners: Option<&Corners>,
        points: &[Point3<f64>],
        within: Option<&PointProximity>,
    ) {
        let leaf = poisson.leaf_cell_width();
        let reach = f64::from(self.reach);
        let mut cells: Vec<[i32; 3]> = buffers.cells().to_vec();
        cells.retain(|&cell| {
            let d = self.inside(cell);
            d >= -self.width - reach && d < self.width + reach
        });
        cells.sort_unstable();
        cells.dedup();
        // The cells within `reach` of those, an axis at a time.
        for axis in 0..3 {
            for i in 0..cells.len() {
                for step in 1..=self.reach {
                    for to in [-step, step] {
                        let mut cell = cells[i];
                        cell[axis] += to;
                        cells.push(cell);
                    }
                }
            }
            cells.sort_unstable();
            cells.dedup();
        }
        cells.retain(|&cell| self.beside(cell));
        let unbounded;
        let within = match within {
            Some(within) => within,
            None => {
                let support = 2.0 * leaf * 2f64.powi(TRIM_DENSITY_BACKOFF) * 3f64.sqrt();
                unbounded = PointProximity::new(points, support + leaf * 3f64.sqrt() / 2.0);
                &unbounded
            }
        };
        self.face(&mut cells, leaf, points, within);
        cells.sort_unstable();
        cells.dedup();
        out.extend_from_slice(&(cells.len() as u32).to_le_bytes());
        write_ints(out, cells.iter().flatten());
        // The extraction has most of the corners worked out already.
        let mut known = corners.map(Corners::reader);
        let mut at: HashMap<[i32; 3], f32, Quick> = HashMap::default();
        for cell in &cells {
            for corner in CORNERS {
                let key = [0, 1, 2].map(|k| cell[k] + corner[k]);
                let value = match known.as_mut().and_then(|read| read(key)) {
                    Some(value) => (value - iso) as f32,
                    None => *at.entry(key).or_insert_with(|| {
                        let p = [0, 1, 2].map(|k| self.origin[k] + f64::from(key[k]) * leaf);
                        (poisson.eval(&Point3::from(p)) - iso) as f32
                    }),
                };
                out.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
}

/// The surface through leaf cells of the grid `[ox, oy, oz, leaf]` from the values at their
/// corners: `cells` three indices a cell, `values` eight a cell. Each triangle is judged by the
/// trim of [`PoissonMesher::finish`] against the samples around the cells (`pos`, `nrm`, `wgt`),
/// with `trim = [trimDist, densityRatio, medianSupport, nearKeep, upX, upY, upZ]`. Returns the
/// mesh, less what the distance trim drops, as [`poisson_mesh`] encodes it, followed by the
/// grid edge of each vertex (four i32)
/// and, of each triangle, its mark for [`fill_holes`] (u8).
#[wasm_bindgen]
pub fn march_cells(
    cells: &[i32],
    values: &[f64],
    grid: &[f64],
    pos: &[f32],
    nrm: &[f32],
    wgt: &[f32],
    trim: &[f64],
) -> Vec<u8> {
    keep_panic_messages();
    let leaf = grid[3];
    let mut buffers = MeshBuffers::default();
    for (c, v) in cells.as_chunks::<3>().0.iter().zip(values.as_chunks::<8>().0) {
        let mins = Point3::from([0, 1, 2].map(|k| grid[k] + f64::from(c[k]) * leaf));
        march_cell(mins, leaf, *c, v, &mut buffers);
    }
    let verts: Vec<[f64; 3]> = buffers.vertices().iter().map(|p| [p.x, p.y, p.z]).collect();
    let tris = buffers.indices();
    let opts = MeshOptions {
        trim_dist: trim[0],
        density_ratio: trim[1],
        median_support: trim[2],
        near_keep: trim[3],
        up: Vector3::new(trim[4], trim[5], trim[6]),
        ..MeshOptions::default()
    };
    let (points, normals) = to_nalgebra(pos, nrm);
    let weights = to_weights(wgt, pos.len() / 3);
    let support = (opts.density_ratio > 0.0)
        .then(|| SupportDensity::new(&points, &weights, leaf * 2f64.powi(TRIM_DENSITY_BACKOFF)));
    let mut class = vec![KEEP; tris.len() / 3];
    judge(
        &verts, tris, &mut class, support.as_ref(), &points, &normals, &opts, opts.median_support,
        &mut MeshStats::default(),
    );
    // What the distance trim drops is gone, as from a solve: a mark would let the hole filling
    // bring it back.
    let mut edges = buffers.edges();
    let (mut verts, mut tris) = (verts, tris.to_vec());
    if class.contains(&FAR) {
        let near = |ti: usize| class[ti] != FAR;
        edges = compact(&edges, &tris, near).0;
        (verts, tris) = compact(&verts, &tris, near);
        class.retain(|&c| c != FAR);
    }
    let mut out = encode_mesh(&verts, &tris);
    write_ints(&mut out, edges.iter().flatten());
    out.extend(class.iter().map(|&c| if c == KEEP { 0 } else { MARK_BAND }));
    out
}

/// The trim's hole filling over a surface joined from several solves: of the triangles with a
/// `mark` (without support: as a tile left or filled them, or of a band), those that fill a
/// hole of that surface are kept, as in one solve's [`PoissonMesher::finish`]. A hole is
/// filled whole or not at all, also where two tiles judged it differently: a tile does not
/// see a large hole whole, and what it left open of one stays open where that is most of
/// what the tiles saw of it. Returns `[u32 holes filled]` and one byte a triangle, 1 where
/// it stays.
#[wasm_bindgen]
pub fn fill_holes(pos: &[f32], idx: &[u32], mark: &[u8], ratio: f64) -> Vec<u8> {
    keep_panic_messages();
    let verts: Vec<[f64; 3]> =
        pos.as_chunks::<3>().0.iter().map(|p| p.map(f64::from)).collect();
    let mut class: Vec<u8> = mark.iter().map(|&m| if m != 0 { LOW } else { KEEP }).collect();
    if ratio > 0.0 {
        refill_holes(&verts, idx, &mut class, ratio, &mut MeshStats::default());
    }
    let tris = idx.as_chunks::<3>().0;
    let mut holes = UnionFind::new(verts.len());
    let filled = |ti: usize, class: &[u8]| mark[ti] != 0 && class[ti] == KEEP;
    for (ti, t) in tris.iter().enumerate() {
        if filled(ti, &class) {
            holes.union(t[0], t[1]);
            holes.union(t[1], t[2]);
        }
    }
    // Of each hole, the triangles the tiles filled less those they left.
    let mut said: HashMap<u32, i64, Quick> = HashMap::default();
    for (ti, t) in tris.iter().enumerate() {
        if filled(ti, &class) {
            *said.entry(holes.find(t[0])).or_insert(0) += match mark[ti] {
                MARK_FILLED => 1,
                MARK_LEFT => -1,
                _ => 0,
            };
        }
    }
    for (ti, t) in tris.iter().enumerate() {
        if filled(ti, &class) && said[&holes.find(t[0])] < 0 {
            class[ti] = LOW;
        }
    }
    let n = said.values().filter(|&&v| v >= 0).count();
    let mut out = (n as u32).to_le_bytes().to_vec();
    out.extend(class.iter().map(|&c| u8::from(c == KEEP)));
    out
}

/// What each cleanup stage did, for the caller's log and run record. Exposed to JS as a
/// flat `Float64Array` in [`MeshStats::to_vec`] order.
#[derive(Clone, Copy, Debug, Default)]
pub struct MeshStats {
    pub extracted_tris: usize,
    pub distance_removed_tris: usize,
    pub density_removed_tris: usize,
    pub holes_filled: usize,
    pub hole_tris: usize,
    pub components: usize,
    pub components_dropped: usize,
    pub component_dropped_tris: usize,
    pub kept_tris: usize,
    pub median_support: f64,
    pub leaf_width: f64,
}

impl MeshStats {
    /// `[extractedTris, distanceRemovedTris, densityRemovedTris, holesFilled, holeTris,
    ///   components, componentsDropped, componentDroppedTris, keptTris, medianSupport,
    ///   leafWidth]` — the order `src/core/products/mesh.js` `parseMeshStats` reads.
    pub fn to_vec(&self) -> Vec<f64> {
        vec![
            self.extracted_tris as f64,
            self.distance_removed_tris as f64,
            self.density_removed_tris as f64,
            self.holes_filled as f64,
            self.hole_tris as f64,
            self.components as f64,
            self.components_dropped as f64,
            self.component_dropped_tris as f64,
            self.kept_tris as f64,
            self.median_support,
            self.leaf_width,
        ]
    }
}

// The normal of a triangle by its winding, of unit length (zero for a triangle with no area).
fn face_normal(verts: &[[f64; 3]], t: &[u32; 3]) -> Vector3<f64> {
    let [a, b, c] = t.map(|v| Vector3::from(verts[v as usize]));
    (b - a).cross(&(c - a)).try_normalize(0.0).unwrap_or_else(Vector3::zeros)
}

fn to_nalgebra(pos: &[f32], nrm: &[f32]) -> (Vec<Point3<f64>>, Vec<Vector3<f64>>) {
    let n = pos.len() / 3;
    (
        (0..n)
            .map(|i| Point3::new(pos[i * 3] as f64, pos[i * 3 + 1] as f64, pos[i * 3 + 2] as f64))
            .collect(),
        (0..n)
            .map(|i| Vector3::new(nrm[i * 3] as f64, nrm[i * 3 + 1] as f64, nrm[i * 3 + 2] as f64))
            .collect(),
    )
}

// Per-sample support weights; anything but exactly one per sample means "all 1"
// (represented as an empty vec, which every consumer reads as 1).
fn to_weights(wgt: &[f32], n: usize) -> Vec<f64> {
    if wgt.len() != n {
        return Vec::new();
    }
    wgt.iter().map(|&w| if w.is_finite() && w > 0.0 { w as f64 } else { 0.0 }).collect()
}

fn new_builder(
    points: &[Point3<f64>],
    normals: &[Vector3<f64>],
    max_depth: usize,
    screening: f64,
) -> PoissonBuilder {
    let density_depth = max_depth.saturating_sub(DENSITY_DEPTH_BACKOFF).max(1).min(max_depth);
    PoissonBuilder::new(points, normals, screening, density_depth, max_depth, RELAXATION_ITERS)
}

// As new_builder, on the leaf grid `[ox, oy, oz, leaf]` (a tile of a larger scene).
fn new_builder_on_grid(
    points: &[Point3<f64>],
    normals: &[Vector3<f64>],
    max_depth: usize,
    screening: f64,
    grid: &[f64],
) -> PoissonBuilder {
    let density_depth = max_depth.saturating_sub(DENSITY_DEPTH_BACKOFF).max(1).min(max_depth);
    PoissonBuilder::new_on_grid(
        points,
        normals,
        screening,
        density_depth,
        max_depth,
        RELAXATION_ITERS,
        Point3::new(grid[0], grid[1], grid[2]),
        grid[3],
    )
}

/// Screened Poisson mesh from oriented points, distance trim only. `pos`/`nrm` are flat
/// `3·N` f32 (world-space; `nrm` unit). `max_depth` is the octree depth (detail vs cost),
/// `screening` the point-fitting weight (0 disables), `trim_dist` the world-unit radius
/// past which a triangle entirely far from the input cloud is culled (≤0 disables).
/// Returns ONE byte buffer, little-endian:
///   header  [u32 nVerts, u32 nTris]
///   f32     positions  (3·nVerts)
///   u32     indices    (3·nTris)
/// An empty / degenerate result returns a header of zeros.
#[wasm_bindgen]
pub fn poisson_mesh(
    pos: &[f32],
    nrm: &[f32],
    max_depth: u32,
    screening: f32,
    trim_dist: f32,
) -> Vec<u8> {
    let opts = MeshOptions { trim_dist: trim_dist as f64, ..Default::default() };
    on_pool(|| poisson_mesh_with(pos, nrm, &[], max_depth, screening, &opts)).0
}

/// [`poisson_mesh`] with support weights and the full cleanup. Rust-side entry for the
/// tests; the app drives the staged [`PoissonMesher`].
pub fn poisson_mesh_with(
    pos: &[f32],
    nrm: &[f32],
    wgt: &[f32],
    max_depth: u32,
    screening: f32,
    opts: &MeshOptions,
) -> (Vec<u8>, MeshStats) {
    let n = pos.len() / 3;
    if n == 0 || nrm.len() < n * 3 || max_depth == 0 {
        return (empty_mesh(), MeshStats::default());
    }
    let (points, normals) = to_nalgebra(pos, nrm);
    let weights = to_weights(wgt, n);
    let builder = new_builder(&points, &normals, max_depth as usize, screening as f64);
    let (poisson, points, iso) = builder.finish_weighted(&weights);
    finalize_mesh(&poisson, &points, &normals, &weights, iso, opts)
}

// What a triangle of a solve in tiles carries to the join's hole filling (0: nothing, it is
// surface): without support, as its tile saw it with its holes filled or not, or from a
// band, which no tile's hole filling has seen.
const MARK_LEFT: u8 = 1;
const MARK_FILLED: u8 = 2;
const MARK_BAND: u8 = 3;

const KEEP: u8 = 0;
const FAR: u8 = 1; // distance-trimmed — final
const LOW: u8 = 2; // density-trimmed — may come back as a hole
const SMALL: u8 = 3; // dropped with a small component

/// Marks in `class` what the trim removes of a surface: the triangles far from every sample
/// (`FAR`), and those without support among the samples (`LOW`), less the thinly covered
/// ground that `near_keep` holds. `median` is what the support is relative to.
fn judge(
    verts: &[[f64; 3]],
    tris: &[u32],
    class: &mut [u8],
    support: Option<&SupportDensity>,
    points: &[Point3<f64>],
    normals: &[Vector3<f64>],
    opts: &MeshOptions,
    median: f64,
    stats: &mut MeshStats,
) {
    // Distance trim: drop any triangle all of whose vertices lie farther than
    // `trim_dist` from every input point.
    if opts.trim_dist > 0.0 {
        let near = PointProximity::new(points, opts.trim_dist);
        let vert_near: Vec<bool> = verts.iter().map(|v| near.near(v[0], v[1], v[2])).collect();
        for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
            if t.iter().all(|&v| !vert_near[v as usize]) {
                class[ti] = FAR;
                stats.distance_removed_tris += 1;
            }
        }
    }

    let Some(s) = support else { return };
    let thr = opts.density_ratio * median;
    let vs: Vec<f64> = verts.iter().map(|v| s.eval(v[0], v[1], v[2])).collect();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] != KEEP {
            continue;
        }
        let mean = (vs[t[0] as usize] + vs[t[1] as usize] + vs[t[2] as usize]) / 3.0;
        if mean < thr {
            class[ti] = LOW;
            stats.density_removed_tris += 1;
        }
    }
    if opts.near_keep > 0.0 && opts.up != Vector3::zeros() {
        let near = PointProximity::new(points, opts.near_keep);
        let cell = opts.near_keep / FOOTPRINT_CELLS as f64;
        let outline = Footprint::new(points, &opts.up, cell, FOOTPRINT_CELLS);
        for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
            if class[ti] != LOW {
                continue;
            }
            let facing = face_normal(verts, t);
            let c = [0, 1, 2].map(|k| t.iter().map(|&v| verts[v as usize][k]).sum::<f64>() / 3.0);
            if facing.dot(&opts.up) >= SAME_WAY
                && outline.holds(c)
                && t.iter().all(|&v| near.facing(verts[v as usize], &facing, normals))
            {
                class[ti] = KEEP;
                stats.density_removed_tris -= 1;
            }
        }
    }
}

/// Extract, clean up, and encode a mesh from a solved reconstruction. Shared by the
/// one-shot entry points and the staged [`PoissonMesher::finish`].
fn finalize_mesh(
    poisson: &PoissonReconstruction,
    points: &[Point3<f64>],
    normals: &[Vector3<f64>],
    weights: &[f64],
    iso: f64,
    opts: &MeshOptions,
) -> (Vec<u8>, MeshStats) {
    let mut stats = MeshStats::default();
    let leaf = poisson.leaf_cell_width();
    stats.leaf_width = leaf;
    // `iso` is the sample-average iso, not 0: screened Poisson's true surface is the
    // average of the implicit function at the input samples, so extracting at 0 inflates
    // the surface (an ~8% radius bias on a test sphere). Kazhdan's PoissonRecon does the
    // same. It is support-weighted (`finish_weighted`), so stray samples don't move it.
    let trimming = opts.trim_dist > 0.0;
    let support = (opts.density_ratio > 0.0 && leaf > 0.0)
        .then(|| SupportDensity::new(points, weights, leaf * 2f64.powi(TRIM_DENSITY_BACKOFF)));

    // Bound the isosurface walk by what the cleanup will keep, so extraction stops
    // chasing the extrapolated hull into empty space instead of generating millions of
    // triangles for us to discard. A triangle survives only if it passes every active
    // trim, so the tightest active reach is a valid bound. Each reach is conservative: a
    // cell's triangles lie inside its AABB, hence `+ half the cell diagonal`. The support
    // field is exactly zero beyond `support_radius` of every sample, and a kept triangle
    // has a vertex with non-zero support. Holes that will be refilled lie within the
    // support reach of their rim, so the bound extracts them whole; a region the bound
    // does clip ends in an open edge and is never mistaken for a hole.
    let half_diag = leaf * 3f64.sqrt() / 2.0;
    let mut reach = f64::INFINITY;
    if trimming {
        reach = reach.min(opts.trim_dist + half_diag);
    }
    if let Some(s) = &support {
        reach = reach.min(s.support_radius() + half_diag);
    }
    let reach_near = reach.is_finite().then(|| PointProximity::new(points, reach));
    let mut buffers = match &reach_near {
        Some(near) => poisson.reconstruct_mesh_buffers_iso_within(iso, &|c| near.near(c.x, c.y, c.z)),
        None => poisson.reconstruct_mesh_buffers_iso(iso),
    };
    // What a tile gives of the bands, while the extraction's corner values are there; the
    // rest of the work does without them.
    let corners = buffers.take_corners();
    let mut band = Vec::new();
    if let Some(seam) = opts.seam {
        seam.append(&mut band, poisson, iso, &buffers, corners.as_ref(), points, reach_near.as_ref());
    }
    drop(corners);
    let verts: Vec<[f64; 3]> = buffers.vertices().iter().map(|p| [p.x, p.y, p.z]).collect();
    let tris: Vec<u32> = buffers.indices().to_vec();
    stats.extracted_tris = tris.len() / 3;
    if verts.is_empty() || tris.len() < 3 {
        return (empty_mesh(), stats);
    }

    let mut class = vec![KEEP; tris.len() / 3];
    if let Some(s) = &support {
        stats.median_support =
            if opts.median_support > 0.0 { opts.median_support } else { s.median_at(points) };
    }
    judge(
        &verts, &tris, &mut class, support.as_ref(), points, normals, opts, stats.median_support,
        &mut stats,
    );
    // A tile's join reads what its hole filling put back.
    let trimmed = opts.seam.map(|_| class.clone());
    if support.is_some() && opts.hole_area_ratio > 0.0 {
        refill_holes(&verts, &tris, &mut class, opts.hole_area_ratio, &mut stats);
    }

    if opts.min_component_share > 0.0 {
        // Two leaves: a sample on the surface is within a leaf of an extracted vertex.
        let reach = 2.0 * leaf;
        drop_small_components(
            &verts, &tris, &mut class, opts.min_component_share, points, weights, reach, &mut stats,
        );
    }

    // A tile gives the triangles of the cells that are its alone, the join makes the rest;
    // those without support too, with their marks, for the join's hole filling.
    let own = |ti: usize| match opts.seam {
        Some(seam) => class[ti] != FAR && seam.inside(buffers.cells()[ti]) >= seam.width,
        None => class[ti] == KEEP,
    };
    let mark = |ti: usize| match trimmed.as_deref().map(|t| (t[ti], class[ti])) {
        Some((LOW, KEEP)) => MARK_FILLED,
        Some((LOW, _)) => MARK_LEFT,
        _ => 0,
    };
    let (out_verts, out_tris) = compact(&verts, &tris, &own);
    stats.kept_tris = out_tris.len() / 3;
    let mut bytes = if out_verts.is_empty() || out_tris.len() < 3 {
        empty_mesh()
    } else {
        encode_mesh(&out_verts, &out_tris)
    };
    if opts.seam.is_some() {
        if bytes.len() > 8 {
            write_ints(&mut bytes, compact(&buffers.edges(), &tris, &own).0.iter().flatten());
            bytes.extend((0..class.len()).filter(|&ti| own(ti)).map(mark));
        }
        bytes.append(&mut band);
    }
    (bytes, stats)
}

// The message of the last panic. The release build aborts on panic, which reaches JS as a
// bare `RuntimeError: unreachable`; the hook keeps the reason for `last_panic`.
static LAST_PANIC: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

fn keep_panic_messages() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            if let Ok(mut last) = LAST_PANIC.lock() {
                *last = info.to_string();
            }
        }))
    });
}

/// Why the solver last panicked ("" if it never did), for the error the caller reports.
#[wasm_bindgen]
pub fn last_panic() -> String {
    LAST_PANIC.lock().map(|s| s.clone()).unwrap_or_default()
}

/// Staged, JS-driven wrapper around the screened-Poisson solve. Exposes the phases the
/// worker steps through so it can paint per-layer progress (the whole solve is a single
/// blocking wasm call otherwise — the "stuck at Poisson solve" symptom) and keep the
/// largest uninterruptible unit of work down to one multigrid layer:
///
/// ```text
///   let m = PoissonMesher.build(pos, nrm, wgt, depth, screening) // octree + field
///   for _ in 0..m.num_layers() { m.solve_step() }                 // solve, report progress
///   let bytes = m.finish(trim, densityRatio, holeRatio, minShare, median) // extract + clean + encode
///   let stats = m.stats()                                          // MeshStats::to_vec
///   m.free()
/// ```
#[wasm_bindgen]
pub struct PoissonMesher {
    builder: Option<PoissonBuilder>,
    weights: Vec<f64>,
    stats: MeshStats,
}

#[wasm_bindgen]
impl PoissonMesher {
    /// Build the multigrid octree + vector field (no layer solved yet). `pos`/`nrm` are
    /// flat `3·N` f32 (world-space; `nrm` unit); `wgt` is one support weight per sample
    /// (raw points it stands for) or empty for all-1; `max_depth`/`screening` as in
    /// [`poisson_mesh`]. An empty / degenerate input yields a mesher with zero layers
    /// whose `finish` returns an empty mesh.
    pub fn build(pos: &[f32], nrm: &[f32], wgt: &[f32], max_depth: u32, screening: f32) -> PoissonMesher {
        keep_panic_messages();
        let n = pos.len() / 3;
        if n == 0 || nrm.len() < n * 3 || max_depth == 0 {
            return PoissonMesher { builder: None, weights: Vec::new(), stats: MeshStats::default() };
        }
        let builder = on_pool(|| {
            let (points, normals) = to_nalgebra(pos, nrm);
            new_builder(&points, &normals, max_depth as usize, screening as f64)
        });
        PoissonMesher { builder: Some(builder), weights: to_weights(wgt, n), stats: MeshStats::default() }
    }

    /// As [`Self::build`], on a given leaf grid `grid = [ox, oy, oz, leaf]` rather than the
    /// samples' own bounding box: a tile of a larger scene, solved on the scene's grid so
    /// neighbouring tiles' vertices fall on the same lattice edges. `max_depth` is the
    /// number of coarser layers above the leaf. A grid that is not 4 finite numbers with a
    /// positive leaf builds an empty mesher.
    pub fn build_on_grid(
        pos: &[f32],
        nrm: &[f32],
        wgt: &[f32],
        max_depth: u32,
        screening: f32,
        grid: &[f64],
    ) -> PoissonMesher {
        keep_panic_messages();
        let n = pos.len() / 3;
        let grid_ok = grid.len() == 4 && grid.iter().all(|v| v.is_finite()) && grid[3] > 0.0;
        if n == 0 || nrm.len() < n * 3 || max_depth == 0 || !grid_ok {
            return PoissonMesher { builder: None, weights: Vec::new(), stats: MeshStats::default() };
        }
        let builder = on_pool(|| {
            let (points, normals) = to_nalgebra(pos, nrm);
            new_builder_on_grid(&points, &normals, max_depth as usize, screening as f64, grid)
        });
        PoissonMesher { builder: Some(builder), weights: to_weights(wgt, n), stats: MeshStats::default() }
    }

    /// Number of multigrid layers to solve (`== max_depth + 1`, or 0 for a degenerate
    /// build). Drives the caller's progress denominator.
    pub fn num_layers(&self) -> usize {
        self.builder.as_ref().map_or(0, |b| b.num_layers())
    }

    /// Solve the next multigrid layer (coarsest first). Returns `true` while more layers
    /// remain. A no-op (`false`) once every layer is solved or on a degenerate build.
    pub fn solve_step(&mut self) -> bool {
        self.builder.as_mut().is_some_and(|b| on_pool(|| b.solve_step()))
    }

    /// Solve any remaining layers, then extract, clean up (see [`MeshOptions`]; each
    /// argument ≤ 0 disables its stage) and encode the mesh to the little-endian wire
    /// buffer described on [`poisson_mesh`]. Consumes the internal builder — call once.
    pub fn finish(
        &mut self,
        trim_dist: f32,
        density_ratio: f32,
        hole_area_ratio: f32,
        min_component_share: f32,
        median_support: f64,
        near_keep: f64,
        up: &[f64],
        seam: &[f64],
    ) -> Vec<u8> {
        let Some(mut builder) = self.builder.take() else {
            return empty_mesh();
        };
        let opts = MeshOptions {
            trim_dist: trim_dist as f64,
            density_ratio: density_ratio as f64,
            hole_area_ratio: hole_area_ratio as f64,
            min_component_share: min_component_share as f64,
            median_support: if median_support.is_finite() { median_support } else { 0.0 },
            near_keep,
            up: match up {
                &[x, y, z] => Vector3::new(x, y, z).try_normalize(0.0).unwrap_or_else(Vector3::zeros),
                _ => Vector3::zeros(),
            },
            seam: Seam::from_slice(seam),
        };
        let (bytes, stats) = on_pool(|| {
            let normals = if opts.near_keep > 0.0 { builder.take_normals() } else { Vec::new() };
            let (poisson, points, iso) = builder.finish_weighted(&self.weights);
            finalize_mesh(&poisson, &points, &normals, &self.weights, iso, &opts)
        });
        self.stats = stats;
        bytes
    }

    /// What the last `finish` did, in [`MeshStats::to_vec`] order.
    pub fn stats(&self) -> Vec<f64> {
        self.stats.to_vec()
    }
}

fn empty_mesh() -> Vec<u8> {
    vec![0u8; 8] // two u32 zeros
}

// Little-endian [nVerts u32][nTris u32][pos f32 ×3nVerts][idx u32 ×3nTris].
fn encode_mesh(verts: &[[f64; 3]], tris: &[u32]) -> Vec<u8> {
    let n_verts = verts.len() as u32;
    let n_tris = (tris.len() / 3) as u32;
    let mut out = Vec::with_capacity(8 + verts.len() * 12 + tris.len() * 4);
    out.extend_from_slice(&n_verts.to_le_bytes());
    out.extend_from_slice(&n_tris.to_le_bytes());
    for v in verts {
        out.extend_from_slice(&(v[0] as f32).to_le_bytes());
        out.extend_from_slice(&(v[1] as f32).to_le_bytes());
        out.extend_from_slice(&(v[2] as f32).to_le_bytes());
    }
    for &i in tris {
        out.extend_from_slice(&i.to_le_bytes());
    }
    out
}

/// Keep the triangles `keep(ti)` accepts and renumber their vertices densely.
fn compact<T: Copy>(
    verts: &[T],
    tris: &[u32],
    keep: impl Fn(usize) -> bool,
) -> (Vec<T>, Vec<u32>) {
    let mut remap = vec![u32::MAX; verts.len()];
    let mut out_verts: Vec<T> = Vec::new();
    let mut out_tris: Vec<u32> = Vec::with_capacity(tris.len());
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if !keep(ti) {
            continue;
        }
        for &vi in t {
            let vi = vi as usize;
            if remap[vi] == u32::MAX {
                remap[vi] = out_verts.len() as u32;
                out_verts.push(verts[vi]);
            }
            out_tris.push(remap[vi]);
        }
    }
    (out_verts, out_tris)
}

fn tri_area(verts: &[[f64; 3]], t: &[u32]) -> f64 {
    let a = verts[t[0] as usize];
    let b = verts[t[1] as usize];
    let c = verts[t[2] as usize];
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let x = u[1] * v[2] - u[2] * v[1];
    let y = u[2] * v[0] - u[0] * v[2];
    let z = u[0] * v[1] - u[1] * v[0];
    0.5 * (x * x + y * y + z * z).sqrt()
}

/// Union-find over vertex ids (path halving + union by size).
struct UnionFind {
    parent: Vec<u32>,
    size: Vec<u32>,
}

impl UnionFind {
    fn new(n: usize) -> Self {
        Self { parent: (0..n as u32).collect(), size: vec![1; n] }
    }
    fn find(&mut self, mut x: u32) -> u32 {
        while self.parent[x as usize] != x {
            let p = self.parent[x as usize];
            self.parent[x as usize] = self.parent[p as usize];
            x = self.parent[x as usize];
        }
        x
    }
    fn union(&mut self, a: u32, b: u32) {
        let (mut ra, mut rb) = (self.find(a), self.find(b));
        if ra == rb {
            return;
        }
        if self.size[ra as usize] < self.size[rb as usize] {
            std::mem::swap(&mut ra, &mut rb);
        }
        self.parent[rb as usize] = ra;
        self.size[ra as usize] += self.size[rb as usize];
    }
}

// A quick hash for the tables of the hole filling, whose keys are vertex numbers: the
// standard one, made to withstand chosen keys, took most of the join of a solve in tiles.
#[derive(Default)]
struct Mix(u64);

impl Hasher for Mix {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.write_u32(u32::from(b));
        }
    }

    fn write_u32(&mut self, v: u32) {
        self.0 = (self.0.rotate_left(26) ^ u64::from(v)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
}

type Quick = BuildHasherDefault<Mix>;

/// Re-add density-trimmed (`LOW`) regions that are holes the solve bridged: connected
/// (through shared vertices), **closed** — every edge shared by two non-distance-trimmed
/// triangles, so the region is not cut by the extraction bound or a distance trim — and
/// no larger than `ratio` × the area of the kept piece it borders.
///
/// The comparison is against the *bordering piece*, never the whole mesh: a floater
/// blob is also a closed low region attached to kept surface (the dense speck that
/// seeded it), and next to the whole mesh it is small — measured on the floater fixture,
/// refill against total area restored 9 of 29 blobs. Next to its own speck it is
/// enormous. A hole is the reverse: small against the surface around it. A lone blob
/// with no kept part borders nothing and stays out.
fn refill_holes(
    verts: &[[f64; 3]],
    tris: &[u32],
    class: &mut [u8],
    ratio: f64,
    stats: &mut MeshStats,
) {
    // Only the edges of the regions are asked about.
    let mut edge_uses: HashMap<(u32, u32), u8, Quick> = HashMap::default();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] == LOW {
            for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
                edge_uses.insert((a.min(b), a.max(b)), 0);
            }
        }
    }
    let mut low = UnionFind::new(verts.len());
    let mut kept = UnionFind::new(verts.len());
    let mut on_kept = vec![false; verts.len()];
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] == FAR {
            continue;
        }
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            if let Some(n) = edge_uses.get_mut(&(a.min(b), a.max(b))) {
                *n = n.saturating_add(1);
            }
        }
        let uf = match class[ti] {
            KEEP => {
                for &v in t {
                    on_kept[v as usize] = true;
                }
                &mut kept
            }
            LOW => &mut low,
            _ => continue,
        };
        uf.union(t[0], t[1]);
        uf.union(t[1], t[2]);
    }
    let mut kept_area: HashMap<u32, f64, Quick> = HashMap::default();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] == KEEP {
            *kept_area.entry(kept.find(t[0])).or_insert(0.0) += tri_area(verts, t);
        }
    }

    #[derive(Default)]
    struct Region {
        area: f64,
        open: bool,
        border_area: f64, // largest kept piece this region touches
    }
    let mut regions: HashMap<u32, Region, Quick> = HashMap::default();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] != LOW {
            continue;
        }
        let r = regions.entry(low.find(t[0])).or_default();
        r.area += tri_area(verts, t);
        if !r.open {
            r.open = [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])]
                .iter()
                .any(|&(a, b)| edge_uses.get(&(a.min(b), a.max(b))).copied().unwrap_or(0) < 2);
        }
        for &v in t {
            if on_kept[v as usize] {
                let a = kept_area[&kept.find(v)];
                if a > r.border_area {
                    r.border_area = a;
                }
            }
        }
    }
    let mut filled: Vec<u32> = Vec::new();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] != LOW {
            continue;
        }
        let root = low.find(t[0]);
        let r = &regions[&root];
        if !r.open && r.border_area > 0.0 && r.area <= ratio * r.border_area {
            class[ti] = KEEP;
            stats.density_removed_tris -= 1;
            stats.hole_tris += 1;
            filled.push(root);
        }
    }
    filled.sort_unstable();
    filled.dedup();
    stats.holes_filled = filled.len();
}

/// Drop kept triangles whose connected component (through shared vertices — the
/// marching-cubes output is welded) explains less than `share` of the support the
/// best-supported component explains.
///
/// A component's **support** is the summed weight of the input samples whose nearest
/// kept vertex (within `reach`) belongs to it — how much of the evidence that piece
/// accounts for. Not its area: Poisson inflates a 20-sample speck into a closed ball a
/// few cells across, and on the floater fixture those balls were each ~1 % of the main
/// surface's area while explaining 0.25 % of its samples. A piece no sample lies near
/// (an extrapolated sheet) has zero support and goes. If no component is supported at
/// all (degenerate input), fall back to area so the filter never empties a mesh.
fn drop_small_components(
    verts: &[[f64; 3]],
    tris: &[u32],
    class: &mut [u8],
    share: f64,
    points: &[Point3<f64>],
    weights: &[f64],
    reach: f64,
    stats: &mut MeshStats,
) {
    let mut uf = UnionFind::new(verts.len());
    let mut on_kept = vec![false; verts.len()];
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] == KEEP {
            uf.union(t[0], t[1]);
            uf.union(t[1], t[2]);
            for &v in t {
                on_kept[v as usize] = true;
            }
        }
    }
    let mut area: HashMap<u32, f64> = HashMap::new();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] == KEEP {
            *area.entry(uf.find(t[0])).or_insert(0.0) += tri_area(verts, t);
        }
    }
    stats.components = area.len();
    if area.len() <= 1 {
        return;
    }

    // Each sample → its nearest kept vertex within `reach` → that vertex's component.
    let inv = 1.0 / reach;
    let key = |x: f64, y: f64, z: f64| {
        ((x * inv).floor() as i64, (y * inv).floor() as i64, (z * inv).floor() as i64)
    };
    let mut grid: HashMap<(i64, i64, i64), Vec<u32>> = HashMap::new();
    for (vi, v) in verts.iter().enumerate() {
        if on_kept[vi] {
            grid.entry(key(v[0], v[1], v[2])).or_default().push(vi as u32);
        }
    }
    let r2 = reach * reach;
    let mut support: HashMap<u32, f64> = HashMap::new();
    for (i, p) in points.iter().enumerate() {
        let w = weights.get(i).copied().unwrap_or(1.0);
        if w <= 0.0 {
            continue;
        }
        let (cx, cy, cz) = key(p.x, p.y, p.z);
        let mut best = (r2, u32::MAX);
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    let Some(ids) = grid.get(&(cx + dx, cy + dy, cz + dz)) else { continue };
                    for &vi in ids {
                        let v = verts[vi as usize];
                        let d2 = (v[0] - p.x).powi(2) + (v[1] - p.y).powi(2) + (v[2] - p.z).powi(2);
                        if d2 <= best.0 {
                            best = (d2, vi);
                        }
                    }
                }
            }
        }
        if best.1 != u32::MAX {
            *support.entry(uf.find(best.1)).or_insert(0.0) += w;
        }
    }

    let by_support = support.values().any(|&s| s > 0.0);
    let measure = |root: u32| -> f64 {
        if by_support {
            support.get(&root).copied().unwrap_or(0.0)
        } else {
            area[&root]
        }
    };
    let largest = area.keys().map(|&r| measure(r)).fold(0.0, f64::max);
    let min = share * largest;
    stats.components_dropped = area.keys().filter(|&&r| measure(r) < min).count();
    for (ti, t) in tris.as_chunks::<3>().0.iter().enumerate() {
        if class[ti] == KEEP && measure(uf.find(t[0])) < min {
            class[ti] = SMALL;
            stats.component_dropped_tris += 1;
        }
    }
}


/// Support density: each sample's weight (raw points it stands for) splatted trilinearly
/// onto a lattice of `cell` spacing, evaluated trilinearly. Exactly zero farther than
/// two cells along any axis from every sample — the property the extraction bound uses.
struct SupportDensity {
    inv: f64,
    cell: f64,
    nodes: HashMap<(i64, i64, i64), f64>,
}

impl SupportDensity {
    fn new(points: &[Point3<f64>], weights: &[f64], cell: f64) -> Self {
        let inv = 1.0 / cell;
        let mut nodes: HashMap<(i64, i64, i64), f64> = HashMap::with_capacity(points.len() * 2);
        for (i, p) in points.iter().enumerate() {
            let w = weights.get(i).copied().unwrap_or(1.0);
            if w <= 0.0 {
                continue;
            }
            let (base, f) = Self::locate(inv, p.x, p.y, p.z);
            for c in 0..8 {
                let (dx, dy, dz) = (c & 1, (c >> 1) & 1, (c >> 2) & 1);
                let k = Self::corner_weight(&f, dx, dy, dz);
                if k > 0.0 {
                    *nodes
                        .entry((base.0 + dx as i64, base.1 + dy as i64, base.2 + dz as i64))
                        .or_insert(0.0) += w * k;
                }
            }
        }
        Self { inv, cell, nodes }
    }

    fn locate(inv: f64, x: f64, y: f64, z: f64) -> ((i64, i64, i64), [f64; 3]) {
        let (gx, gy, gz) = (x * inv, y * inv, z * inv);
        let (bx, by, bz) = (gx.floor(), gy.floor(), gz.floor());
        ((bx as i64, by as i64, bz as i64), [gx - bx, gy - by, gz - bz])
    }

    fn corner_weight(f: &[f64; 3], dx: usize, dy: usize, dz: usize) -> f64 {
        let ax = if dx == 1 { f[0] } else { 1.0 - f[0] };
        let ay = if dy == 1 { f[1] } else { 1.0 - f[1] };
        let az = if dz == 1 { f[2] } else { 1.0 - f[2] };
        ax * ay * az
    }

    fn eval(&self, x: f64, y: f64, z: f64) -> f64 {
        let (base, f) = Self::locate(self.inv, x, y, z);
        let mut s = 0.0;
        for c in 0..8 {
            let (dx, dy, dz) = (c & 1, (c >> 1) & 1, (c >> 2) & 1);
            if let Some(v) = self
                .nodes
                .get(&(base.0 + dx as i64, base.1 + dy as i64, base.2 + dz as i64))
            {
                s += v * Self::corner_weight(&f, dx, dy, dz);
            }
        }
        s
    }

    /// Beyond this distance from every sample the field is exactly zero: a query's
    /// corner nodes and a sample's splat nodes can only coincide within two cells per
    /// axis.
    fn support_radius(&self) -> f64 {
        2.0 * self.cell * 3f64.sqrt()
    }

    /// Median of the field over the samples themselves — the "typical surface" level
    /// the trim ratio is relative to.
    fn median_at(&self, points: &[Point3<f64>]) -> f64 {
        let mut v: Vec<f64> = points.iter().map(|p| self.eval(p.x, p.y, p.z)).collect();
        if v.is_empty() {
            return 0.0;
        }
        let mid = v.len() / 2;
        let (_, m, _) = v.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
        *m
    }
}

/// Voxel-hash proximity index over the input points: "is this position within `radius`
/// of any sample?". Cells are `radius`-sized so the answer is a scan of 27 cells. Same
/// packed-cell idea as the JS fusion accumulator.
/// Where the samples are, seen along `up`: the cells that hold one, closed (dilated by
/// `radius` cells and eroded again), so that gaps up to twice that wide are filled and the
/// outline stays. The cells lie on whole multiples of their size, so that the tiles of a
/// scene, each with the samples around it, find the same outline where they meet.
struct Footprint {
    e1: Vector3<f64>,
    e2: Vector3<f64>,
    min: [f64; 2],
    cell: f64,
    w: usize,
    h: usize,
    held: Vec<u8>,
}

impl Footprint {
    fn new(points: &[Point3<f64>], up: &Vector3<f64>, cell: f64, radius: usize) -> Self {
        let other = if up.x.abs() < 0.9 { Vector3::x() } else { Vector3::y() };
        let e1 = up.cross(&other).normalize();
        let e2 = up.cross(&e1);
        let (mut min, mut max) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
        for p in points {
            for (k, v) in [p.coords.dot(&e1), p.coords.dot(&e2)].into_iter().enumerate() {
                min[k] = min[k].min(v);
                max[k] = max[k].max(v);
            }
        }
        let pad = 2 * radius;
        let min = min.map(|v| ((v / cell).floor() - pad as f64) * cell);
        let size = [0, 1].map(|k| ((max[k] - min[k]) / cell) as usize + 1 + pad);
        let [w, h] = size;
        let mut held = vec![0u8; w * h];
        for p in points {
            let x = ((p.coords.dot(&e1) - min[0]) / cell) as usize;
            let y = ((p.coords.dot(&e2) - min[1]) / cell) as usize;
            held[y * w + x] = 1;
        }
        // One pass along rows and one along columns: a cell becomes `to` where a cell within
        // the radius is.
        let spread = |held: &mut Vec<u8>, to: u8| {
            for (lines, len, step, stride) in [(h, w, 1, w), (w, h, w, 1)] {
                let mut line = vec![0u8; len];
                for l in 0..lines {
                    for (i, v) in line.iter_mut().enumerate() {
                        *v = held[l * stride + i * step];
                    }
                    let mut last = None;
                    for i in 0..len {
                        if line[i] == to {
                            last = Some(i);
                        }
                        if last.is_some_and(|j| i - j <= radius) {
                            held[l * stride + i * step] = to;
                        }
                    }
                    let mut next = None;
                    for i in (0..len).rev() {
                        if line[i] == to {
                            next = Some(i);
                        }
                        if next.is_some_and(|j| j - i <= radius) {
                            held[l * stride + i * step] = to;
                        }
                    }
                }
            }
        };
        spread(&mut held, 1);
        spread(&mut held, 0);
        Self { e1, e2, min, cell, w, h, held }
    }

    fn holds(&self, p: [f64; 3]) -> bool {
        let p = Vector3::from(p);
        let x = ((p.dot(&self.e1) - self.min[0]) / self.cell).floor();
        let y = ((p.dot(&self.e2) - self.min[1]) / self.cell).floor();
        x >= 0.0
            && y >= 0.0
            && (x as usize) < self.w
            && (y as usize) < self.h
            && self.held[y as usize * self.w + x as usize] == 1
    }
}

struct PointProximity<'a> {
    grid: HashMap<(i64, i64, i64), Vec<usize>>,
    points: &'a [Point3<f64>],
    inv: f64,
    radius2: f64,
}

impl<'a> PointProximity<'a> {
    fn new(points: &'a [Point3<f64>], radius: f64) -> Self {
        let inv = 1.0 / radius;
        let mut grid: HashMap<(i64, i64, i64), Vec<usize>> = HashMap::new();
        for (i, p) in points.iter().enumerate() {
            let key = (
                (p.x * inv).floor() as i64,
                (p.y * inv).floor() as i64,
                (p.z * inv).floor() as i64,
            );
            grid.entry(key).or_default().push(i);
        }
        Self { grid, points, inv, radius2: radius * radius }
    }

    /// Whether a sample within the radius of `p` has a normal that faces the way `dir` does.
    fn facing(&self, p: [f64; 3], dir: &Vector3<f64>, normals: &[Vector3<f64>]) -> bool {
        let [cx, cy, cz] = p.map(|v| (v * self.inv).floor() as i64);
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    let Some(ids) = self.grid.get(&(cx + dx, cy + dy, cz + dz)) else { continue };
                    for &i in ids {
                        let q = self.points[i];
                        let d2 = (q.x - p[0]).powi(2) + (q.y - p[1]).powi(2) + (q.z - p[2]).powi(2);
                        if d2 <= self.radius2 && normals[i].dot(dir) >= SAME_WAY * normals[i].norm() {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    fn near(&self, x: f64, y: f64, z: f64) -> bool {
        let cx = (x * self.inv).floor() as i64;
        let cy = (y * self.inv).floor() as i64;
        let cz = (z * self.inv).floor() as i64;
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    if let Some(ids) = self.grid.get(&(cx + dx, cy + dy, cz + dz)) {
                        for &i in ids {
                            let p = &self.points[i];
                            let (ex, ey, ez) = (p.x - x, p.y - y, p.z - z);
                            if ex * ex + ey * ey + ez * ez <= self.radius2 {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        false
    }
}

// Keep a triangle if ANY of its vertices is within trim_dist of ANY input point.
// Returns the compacted (verts, idx). The reference the bounded-extraction test
// compares `finalize_mesh` against.
#[cfg(test)]
fn trim_far_triangles(
    verts: &[[f64; 3]],
    tris: &[u32],
    near: &PointProximity,
) -> (Vec<[f64; 3]>, Vec<u32>) {
    let vert_near: Vec<bool> = verts.iter().map(|v| near.near(v[0], v[1], v[2])).collect();
    compact(verts, tris, |ti| {
        let t = &tris[ti * 3..ti * 3 + 3];
        t.iter().any(|&v| vert_near[v as usize])
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // A mesh as a sorted list of triangles, each a sorted triple of vertex positions —
    // identity that survives a renumbering of the vertex buffer. Bit patterns are used
    // as the sort key (positions are copied verbatim, never recomputed).
    fn canonical_triangles(pos: &[[f32; 3]], idx: &[u32]) -> Vec<[[u32; 3]; 3]> {
        let bits = |v: [f32; 3]| [v[0].to_bits(), v[1].to_bits(), v[2].to_bits()];
        let mut tris: Vec<[[u32; 3]; 3]> = idx
            .as_chunks::<3>().0.iter()
            .map(|t| {
                let mut v = [
                    bits(pos[t[0] as usize]),
                    bits(pos[t[1] as usize]),
                    bits(pos[t[2] as usize]),
                ];
                v.sort();
                v
            })
            .collect();
        tris.sort();
        tris
    }

    // Decode the byte buffer back into (nVerts, nTris, positions, indices).
    fn decode(bytes: &[u8]) -> (u32, u32, Vec<[f32; 3]>, Vec<u32>) {
        let n_verts = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
        let n_tris = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        let mut off = 8;
        let mut pos = Vec::new();
        for _ in 0..n_verts {
            let x = f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
            let y = f32::from_le_bytes(bytes[off + 4..off + 8].try_into().unwrap());
            let z = f32::from_le_bytes(bytes[off + 8..off + 12].try_into().unwrap());
            pos.push([x, y, z]);
            off += 12;
        }
        let mut idx = Vec::new();
        for _ in 0..n_tris * 3 {
            idx.push(u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap()));
            off += 4;
        }
        (n_verts, n_tris, pos, idx)
    }

    // A densely-sampled unit sphere with outward normals should reconstruct to a
    // closed surface centred at the origin whose vertices sit near radius 1. Run in
    // release (`cargo test -p mesh --release`) — the multigrid solve is far too slow
    // unoptimized. Kept small (depth 5, ~2k pts) so release runtime is a few seconds.
    // On the grid the crate would choose itself (the samples' box, loosened by a leaf),
    // build_on_grid is build: the same mesh, triangle for triangle. That is what makes a
    // tile solved on the scene's grid comparable with the untiled solve.
    #[test]
    fn build_on_grid_with_the_own_grid_is_build() {
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        let n = 1500usize;
        let ga = std::f64::consts::PI * (3.0 - 5.0_f64.sqrt());
        for i in 0..n {
            let y = 1.0 - (i as f64 / (n - 1) as f64) * 2.0;
            let r = (1.0 - y * y).max(0.0).sqrt();
            let (x, z) = ((ga * i as f64).cos() * r, (ga * i as f64).sin() * r);
            pos.extend_from_slice(&[x as f32, y as f32, z as f32]);
            nrm.extend_from_slice(&[x as f32, y as f32, z as f32]);
        }
        let depth = 5u32;
        let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
        for p in pos.as_chunks::<3>().0 {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k] as f64);
                hi[k] = hi[k].max(p[k] as f64);
            }
        }
        let ext = (0..3).map(|k| hi[k] - lo[k]).fold(0.0, f64::max);
        let leaf = ext / 2f64.powi(depth as i32);
        let grid = [lo[0] - leaf, lo[1] - leaf, lo[2] - leaf, leaf];
        let run = |m: &mut PoissonMesher| {
            for _ in 0..m.num_layers() {
                m.solve_step();
            }
            decode(&m.finish(0.0, 0.1, 0.05, 0.01, 0.0, 0.0, &[], &[]))
        };
        let a = run(&mut PoissonMesher::build(&pos, &nrm, &[], depth, 4.0));
        let b = run(&mut PoissonMesher::build_on_grid(&pos, &nrm, &[], depth, 4.0, &grid));
        assert!(a.1 > 100);
        assert_eq!(canonical_triangles(&a.2, &a.3), canonical_triangles(&b.2, &b.3));
        // A grid that is not one is refused, not solved.
        let bad = PoissonMesher::build_on_grid(&pos, &nrm, &[], depth, 4.0, &[0.0, 0.0, 0.0]);
        assert_eq!(bad.num_layers(), 0);
    }

    #[test]
    fn reconstructs_sphere_near_unit_radius() {
        let mut pos: Vec<f32> = Vec::new();
        let mut nrm: Vec<f32> = Vec::new();
        // Fibonacci sphere for a near-uniform sampling.
        let n = 2000usize;
        let ga = std::f64::consts::PI * (3.0 - 5.0_f64.sqrt());
        for i in 0..n {
            let y = 1.0 - (i as f64 / (n - 1) as f64) * 2.0;
            let r = (1.0 - y * y).max(0.0).sqrt();
            let theta = ga * i as f64;
            let (x, z) = (theta.cos() * r, theta.sin() * r);
            pos.extend_from_slice(&[x as f32, y as f32, z as f32]);
            nrm.extend_from_slice(&[x as f32, y as f32, z as f32]); // outward = position on unit sphere
        }

        let bytes = poisson_mesh(&pos, &nrm, 5, 4.0, 0.0);
        let (n_verts, n_tris, verts, idx) = decode(&bytes);
        assert!(n_verts > 100, "too few vertices: {n_verts}");
        assert!(n_tris > 100, "too few triangles: {n_tris}");
        assert_eq!(idx.len(), (n_tris * 3) as usize);
        // Vertices should lie close to the unit sphere. Report mean radius (bias) and
        // RMS deviation (spread) — a systematic inflation would show in the mean.
        let mut sum_r = 0.0f64;
        let mut sse = 0.0f64;
        for v in &verts {
            let r = ((v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) as f64).sqrt();
            sum_r += r;
            sse += (r - 1.0).powi(2);
        }
        let mean_r = sum_r / verts.len() as f64;
        let rms = (sse / verts.len() as f64).sqrt();
        eprintln!("sphere: {n_verts} verts, {n_tris} tris, mean radius {mean_r:.3}, RMS {rms:.3}");
        // The 1.08 / 0.19 this used to accept was the unconverged CG (x₀ = b, see the
        // vendored conjugate_gradient.rs): spurious cell-sized shells around the sphere.
        // Converged, depth 5 sits within a few thousandths of the unit sphere.
        assert!((mean_r - 1.0).abs() < 0.01, "sphere radius wrong: mean {mean_r:.4}");
        assert!(rms < 0.01, "vertices not near unit sphere: RMS {rms:.4}");
    }

    // Bounding the isosurface walk to the region trimming would keep must not change
    // the trimmed mesh — it may only skip work. This pins the equivalence claim behind
    // `reconstruct_mesh_buffers_iso_within`: extract bounded then trim (what
    // `finalize_mesh` does) against extract everywhere then trim (what it used to do).
    // A too-tight bound shows up here as a smaller mesh; the naive "stay inside the
    // octree AABB" bound fails it, because the coarse multigrid layers have support far
    // wider than the finest layer's extent.
    #[test]
    fn bounded_extraction_matches_unbounded_after_trimming() {
        // A hemisphere-ish cap: an open surface, so Poisson extrapolates hard past the
        // rim and there is genuinely far-from-data isosurface for the bound to skip.
        let mut pos: Vec<f32> = Vec::new();
        let mut nrm: Vec<f32> = Vec::new();
        let n = 3000usize;
        let ga = std::f64::consts::PI * (3.0 - 5.0_f64.sqrt());
        for i in 0..n {
            let y = 1.0 - (i as f64 / (n - 1) as f64); // upper half only
            let r = (1.0 - y * y).max(0.0).sqrt();
            let theta = ga * i as f64;
            let (x, z) = (theta.cos() * r, theta.sin() * r);
            pos.extend_from_slice(&[x as f32, y as f32, z as f32]);
            nrm.extend_from_slice(&[x as f32, y as f32, z as f32]);
        }

        let (points, normals) = to_nalgebra(&pos, &nrm);
        let (poisson, points, iso) = PoissonBuilder::new(&points, &normals, 4.0, 3, 5, 10).finish();
        let trim = 0.15f32;

        // What finalize_mesh produces: bounded extraction, then trim.
        let opts = MeshOptions { trim_dist: trim as f64, ..Default::default() };
        let (bounded, _) = finalize_mesh(&poisson, &points, &[], &[], iso, &opts);

        // Reference: extract over the whole domain, then trim.
        let buffers = poisson.reconstruct_mesh_buffers_iso(iso);
        let verts: Vec<[f64; 3]> = buffers.vertices().iter().map(|p| [p.x, p.y, p.z]).collect();
        let tris: Vec<u32> = buffers.indices().to_vec();
        let near = PointProximity::new(&points, trim as f64);
        let (rverts, rtris) = trim_far_triangles(&verts, &tris, &near);
        let reference = encode_mesh(&rverts, &rtris);

        let (bv, bt, bpos, bidx) = decode(&bounded);
        let (rv, rt, rpos, ridx) = decode(&reference);
        eprintln!("bounded: {bv} verts / {bt} tris; unbounded+trim: {rv} verts / {rt} tris");
        assert!(bt > 100, "degenerate test fixture: only {bt} triangles survived");
        // Compare the geometry, not the buffer: skipping cells changes the order the
        // flood visits them in, so the same triangles come out under a different vertex
        // numbering. Canonicalize to a sorted list of sorted vertex triples.
        assert_eq!(
            canonical_triangles(&bpos, &bidx),
            canonical_triangles(&rpos, &ridx),
            "bounding the walk changed the trimmed mesh"
        );
    }

    // Trimming keeps the mesh over a well-sampled plane and never emits a triangle
    // whose vertices are all far from the input cloud.
    #[test]
    fn trim_drops_only_far_triangles() {
        // A dense flat grid on z=0 with +z normals.
        let mut pos: Vec<f32> = Vec::new();
        let mut nrm: Vec<f32> = Vec::new();
        let side = 40;
        for i in 0..side {
            for j in 0..side {
                let x = (i as f32 / side as f32) * 2.0 - 1.0;
                let y = (j as f32 / side as f32) * 2.0 - 1.0;
                pos.extend_from_slice(&[x, y, 0.0]);
                nrm.extend_from_slice(&[0.0, 0.0, 1.0]);
            }
        }
        let trim = 0.2f32;
        let bytes = poisson_mesh(&pos, &nrm, 5, 4.0, trim);
        let (n_verts, n_tris, verts, idx) = decode(&bytes);
        assert!(n_tris > 0, "trim removed everything");
        // Every surviving triangle must have at least one vertex within `trim` of the
        // input plane (|z| small and within the [-1,1]² footprint, generously padded).
        for t in idx.as_chunks::<3>().0 {
            let ok = t.iter().any(|&vi| {
                let v = verts[vi as usize];
                v[2].abs() <= trim + 1e-3 && v[0].abs() <= 1.0 + trim && v[1].abs() <= 1.0 + trim
            });
            assert!(ok, "a fully-far triangle survived trimming");
        }
        let _ = n_verts;
    }

    // ── Cleanup fixtures (density trim / hole refill / small components) ──────────

    // Deterministic xorshift64 so the fixtures are reproducible.
    struct Rng(u64);
    impl Rng {
        fn uniform(&mut self) -> f64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 >> 11) as f64 / (1u64 << 53) as f64
        }
        fn gauss(&mut self) -> f64 {
            let u = self.uniform().max(1e-12);
            let v = self.uniform();
            (-2.0 * u.ln()).sqrt() * (2.0 * std::f64::consts::PI * v).cos()
        }
    }

    // Fibonacci unit sphere with outward normals and radial Gaussian noise `sigma`,
    // minus the points `skip` rejects.
    fn sphere_samples(
        n: usize,
        sigma: f64,
        rng: &mut Rng,
        skip: impl Fn(f64, f64, f64) -> bool,
        pos: &mut Vec<f32>,
        nrm: &mut Vec<f32>,
    ) {
        let ga = std::f64::consts::PI * (3.0 - 5.0_f64.sqrt());
        for i in 0..n {
            let y = 1.0 - (i as f64 / (n - 1) as f64) * 2.0;
            let r = (1.0 - y * y).max(0.0).sqrt();
            let theta = ga * i as f64;
            let (x, z) = (theta.cos() * r, theta.sin() * r);
            if skip(x, y, z) {
                continue;
            }
            let s = 1.0 + sigma * rng.gauss();
            pos.extend_from_slice(&[(x * s) as f32, (y * s) as f32, (z * s) as f32]);
            nrm.extend_from_slice(&[x as f32, y as f32, z as f32]);
        }
    }

    #[derive(Debug)]
    #[allow(dead_code)] // fields are read through the Debug print
    struct Report {
        tris: usize,
        components: usize,
        largest_share: f64, // largest component's share of the area
        off_share: f64,     // share of the area farther than 3 leaves from the unit sphere
        boundary_edges: usize,
        mean_r: f64,
    }

    fn analyse(bytes: &[u8], leaf: f64) -> Report {
        let (nv, nt, pos, idx) = decode(bytes);
        let verts: Vec<[f64; 3]> = pos.iter().map(|p| [p[0] as f64, p[1] as f64, p[2] as f64]).collect();
        let mut uf = UnionFind::new(nv as usize);
        let mut edges: HashMap<(u32, u32), u32> = HashMap::new();
        for t in idx.as_chunks::<3>().0 {
            uf.union(t[0], t[1]);
            uf.union(t[1], t[2]);
            for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
                *edges.entry((a.min(b), a.max(b))).or_insert(0) += 1;
            }
        }
        let (mut total, mut off) = (0.0, 0.0);
        let mut comp: HashMap<u32, f64> = HashMap::new();
        for t in idx.as_chunks::<3>().0 {
            let a = tri_area(&verts, t);
            total += a;
            *comp.entry(uf.find(t[0])).or_insert(0.0) += a;
            let c: Vec<f64> = (0..3)
                .map(|k| t.iter().map(|&v| verts[v as usize][k]).sum::<f64>() / 3.0)
                .collect();
            let r = (c[0] * c[0] + c[1] * c[1] + c[2] * c[2]).sqrt();
            if (r - 1.0).abs() > 3.0 * leaf {
                off += a;
            }
        }
        let mean_r = verts
            .iter()
            .map(|v| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt())
            .sum::<f64>()
            / verts.len().max(1) as f64;
        let largest = comp.values().copied().fold(0.0, f64::max);
        Report {
            tris: nt as usize,
            components: comp.len(),
            largest_share: if total > 0.0 { largest / total } else { 0.0 },
            off_share: if total > 0.0 { off / total } else { 0.0 },
            boundary_edges: edges.values().filter(|&&c| c == 1).count(),
            mean_r,
        }
    }

    // The eagle failure in miniature: a noisy sphere plus fusion-style noise off the
    // surface — lone strays and small coherent patches. Poisson closes each patch into a
    // blob; the cleanup must leave one component on the sphere.
    #[test]
    fn cleanup_removes_floater_blobs() {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        sphere_samples(8000, 0.003, &mut rng, |_, _, _| false, &mut pos, &mut nrm);
        let mut floaters = 0;
        while floaters < 320 {
            let p = [0, 1, 2].map(|_| (rng.uniform() * 2.0 - 1.0) * 1.6);
            let r = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
            if (r - 1.0).abs() < 0.2 {
                continue;
            }
            let n = [0, 1, 2].map(|_| rng.gauss());
            let nl = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt().max(1e-9);
            pos.extend(p.iter().map(|&v| v as f32));
            nrm.extend(n.iter().map(|&v| (v / nl) as f32));
            floaters += 1;
        }
        // Lone strays are not what survives fusion, though — a converged solve ignores
        // them. Fusion noise is small coherent patches (a speck of background fused from
        // a few pixels, normals consistent), and Poisson closes each into a blob. 30
        // discs of 20 samples, radius 0.06, off the sphere.
        let mut patches = 0;
        while patches < 30 {
            let c = [0, 1, 2].map(|_| (rng.uniform() * 2.0 - 1.0) * 1.5);
            let r = (c[0] * c[0] + c[1] * c[1] + c[2] * c[2]).sqrt();
            if (r - 1.0).abs() < 0.3 {
                continue;
            }
            let n = [0, 1, 2].map(|_| rng.gauss());
            let nl = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt().max(1e-9);
            let n = n.map(|v| v / nl);
            // Two tangents spanning the disc.
            let a = if n[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
            let t1 = [n[1] * a[2] - n[2] * a[1], n[2] * a[0] - n[0] * a[2], n[0] * a[1] - n[1] * a[0]];
            let l1 = (t1[0] * t1[0] + t1[1] * t1[1] + t1[2] * t1[2]).sqrt();
            let t1 = t1.map(|v| v / l1);
            let t2 = [n[1] * t1[2] - n[2] * t1[1], n[2] * t1[0] - n[0] * t1[2], n[0] * t1[1] - n[1] * t1[0]];
            for _ in 0..20 {
                let (u, v) = loop {
                    let (u, v) = (rng.uniform() * 2.0 - 1.0, rng.uniform() * 2.0 - 1.0);
                    if u * u + v * v <= 1.0 {
                        break (u * 0.06, v * 0.06);
                    }
                };
                pos.extend((0..3).map(|k| (c[k] + u * t1[k] + v * t2[k]) as f32));
                nrm.extend(n.iter().map(|&v| v as f32));
            }
            patches += 1;
        }

        let (raw, raw_stats) = poisson_mesh_with(&pos, &nrm, &[], 6, 4.0, &MeshOptions::default());
        let raw_r = analyse(&raw, raw_stats.leaf_width);
        let opts = MeshOptions {
            density_ratio: 0.1,
            hole_area_ratio: 0.01,
            min_component_share: 0.01,
            ..Default::default()
        };
        let (clean, stats) = poisson_mesh_with(&pos, &nrm, &[], 6, 4.0, &opts);
        let clean_r = analyse(&clean, stats.leaf_width);
        eprintln!("floaters raw:   {raw_r:?}");
        eprintln!("floaters clean: {clean_r:?}\n  stats {stats:?}");

        assert!(raw_r.components > 1, "fixture no longer reproduces floater blobs: {raw_r:?}");
        assert_eq!(clean_r.components, 1, "floater pieces survived: {clean_r:?}");
        assert!(clean_r.off_share < 0.01, "off-surface area survived: {clean_r:?}");
        assert!(clean_r.largest_share > 0.99);
        assert!((clean_r.mean_r - 1.0).abs() < 0.15, "surface moved: {clean_r:?}");
        // The support bound may only skip work, never add triangles.
        assert!(stats.extracted_tris <= raw_stats.extracted_tris);
    }

    // Flat ground that the photos cover well and then thinly, as at the edge of a flight: the
    // support calls the thin part no surface. A sample within reach that faces the way the
    // surface does keeps it, where the surface faces up.
    #[test]
    fn thinly_covered_surface_is_kept_where_it_faces_up() {
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        let mut plane = |x0: f64, x1: f64, step: f64| {
            let (nx, ny) = (((x1 - x0) / step).round() as usize, (0.6 / step).round() as usize);
            for i in 0..nx {
                for j in 0..ny {
                    let (x, y) = (x0 + (i as f64 + 0.5) * step, (j as f64 + 0.5) * step);
                    pos.extend_from_slice(&[x as f32, y as f32, 0.0]);
                    nrm.extend_from_slice(&[0.0f32, 0.0, 1.0]);
                }
            }
        };
        plane(0.0, 0.6, 0.006);
        plane(0.6, 1.0, 0.06);
        // The area seen from above between x = 0.7 and 0.95.
        let thin_area = |near_keep: f64, up: Vector3<f64>, of: std::ops::Range<f64>| {
            let opts = MeshOptions { density_ratio: 0.1, near_keep, up, ..Default::default() };
            let (bytes, _) = poisson_mesh_with(&pos, &nrm, &[], 6, 4.0, &opts);
            let (_, _, verts, idx) = decode(&bytes);
            idx.as_chunks::<3>()
                .0
                .iter()
                .map(|t| {
                    let [a, b, c] = t.map(|v| verts[v as usize].map(f64::from));
                    let x = (a[0] + b[0] + c[0]) / 3.0;
                    let area = ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2.0;
                    if of.contains(&x) && area > 0.0 { area } else { 0.0 }
                })
                .sum::<f64>()
        };
        let whole = 0.25 * 0.6;
        let thin = 0.7..0.95;
        let off = thin_area(0.0, Vector3::z(), thin.clone());
        let up = thin_area(0.1, Vector3::z(), thin.clone());
        let down = thin_area(0.1, -Vector3::z(), thin.clone());
        let past = thin_area(0.1, Vector3::z(), 1.01..1.2);
        assert!(past < 0.01 * whole, "kept past the last sample: {past}");
        assert!(off < 0.2 * whole, "the thin part was not trimmed: {off}");
        assert!(up > 0.9 * whole, "the thin part was not kept: {up} of {whole}");
        assert_eq!(down, off, "a surface that faces down was kept");
        assert_eq!(thin_area(0.1, Vector3::zeros(), thin), off, "kept with no vertical");
    }

    // A tile holds the samples up to twice the closing radius (and a cell) past its core:
    // what it says of a place in the core is what the whole says.
    #[test]
    fn the_outline_of_a_part_is_that_of_the_whole() {
        let mut rng = Rng(11);
        // Thin and patchy, so that the closing decides.
        let points: Vec<Point3<f64>> = (0..110)
            .map(|_| Point3::new(rng.uniform() * 9.7, rng.uniform() * 9.7, 0.0))
            .collect();
        let (cell, radius) = (0.1, 6);
        let reach = (2 * radius + 1) as f64 * cell;
        let core = 3.0..6.0;
        let part: Vec<Point3<f64>> = points
            .iter()
            .copied()
            .filter(|p| [p.x, p.y].iter().all(|v| (core.start - reach..core.end + reach).contains(v)))
            .collect();
        let whole = Footprint::new(&points, &Vector3::z(), cell, radius);
        let tile = Footprint::new(&part, &Vector3::z(), cell, radius);
        let mut held = 0;
        for i in 0..300 {
            for j in 0..300 {
                let p = [core.start + i as f64 * 0.01 + 0.005, core.start + j as f64 * 0.01 + 0.005, 0.0];
                assert_eq!(whole.holds(p), tile.holds(p), "at {p:?}");
                held += usize::from(whole.holds(p));
            }
        }
        assert!(held > 0 && held < 90_000, "the outline decides nothing here: {held}");
    }

    // A sphere with an unobserved cap: density trimming opens the bridged cap, hole
    // refill closes it again; without refill the trimmed mesh has a boundary.
    // The pool changes nothing: the same solution of every level and the same bytes on 2, 4
    // and 8 threads as on 1, where the solve takes the loops of the build without threads.
    // A thinned cap puts samples on coarser levels, so that both ways of walking a sample's
    // reach run.
    #[cfg(feature = "threads")]
    #[test]
    fn mesh_is_the_same_on_any_number_of_threads() {
        let mut rng = Rng(5);
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        sphere_samples(9000, 0.004, &mut rng, |_, y, _| y > 0.5, &mut pos, &mut nrm);
        sphere_samples(400, 0.004, &mut rng, |_, y, _| y <= 0.5, &mut pos, &mut nrm);
        let (points, normals) = to_nalgebra(&pos, &nrm);
        let opts = MeshOptions { density_ratio: 0.1, hole_area_ratio: 0.1, min_component_share: 0.01, ..Default::default() };
        let solve = |threads: usize| {
            let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().unwrap();
            pool.install(|| {
                let (poisson, points, iso) = new_builder(&points, &normals, 6, 4.0).finish_weighted(&[]);
                let levels: Vec<u64> = poisson.layer_weights().concat().iter().map(|w| w.to_bits()).collect();
                (levels, finalize_mesh(&poisson, &points, &[], &[], iso, &opts).0)
            })
        };
        let one = solve(1);
        assert!(decode(&one.1).1 > 1000, "no surface");
        for threads in [2, 4, 8] {
            assert!(solve(threads) == one, "{threads} threads differ");
        }
    }

    #[test]
    fn hole_refill_closes_a_bridged_cap() {
        let mut rng = Rng(7);
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        let cap = 0.4f64.cos(); // angular radius 0.4 rad around +y (~4% of the sphere)
        sphere_samples(8000, 0.0, &mut rng, |_, y, _| y > cap, &mut pos, &mut nrm);

        let trim_only = MeshOptions { density_ratio: 0.1, ..Default::default() };
        let (open, open_stats) = poisson_mesh_with(&pos, &nrm, &[], 6, 4.0, &trim_only);
        let open_r = analyse(&open, open_stats.leaf_width);
        let refill = MeshOptions { hole_area_ratio: 0.1, ..trim_only };
        let (closed, closed_stats) = poisson_mesh_with(&pos, &nrm, &[], 6, 4.0, &refill);
        let closed_r = analyse(&closed, closed_stats.leaf_width);
        eprintln!("cap trimmed: {open_r:?}\ncap refilled: {closed_r:?}\n  stats {closed_stats:?}");

        assert!(open_stats.density_removed_tris > 0, "the cap was not trimmed");
        assert!(open_r.boundary_edges > 0, "trimming should open the cap");
        assert_eq!(closed_stats.holes_filled, 1);
        assert_eq!(closed_r.boundary_edges, 0, "the refilled cap is still open");
        assert_eq!(closed_r.components, 1);
    }

    // Solver-assembly equivalence harness. `WEBSFM_WEIGHTS=write` records every layer's
    // solved coefficients for a fixed noisy sphere (screening on) to a file; a later run
    // with `WEBSFM_WEIGHTS=check` compares against it. Used to show that a restructured
    // assembly solves the same system as the one it replaced. Run with
    //   WEBSFM_WEIGHTS=write cargo test -p mesh --release --lib solver_weights -- --ignored
    #[test]
    #[ignore]
    fn solver_weights_reference() {
        let mode = std::env::var("WEBSFM_WEIGHTS").unwrap_or_default();
        let path = std::env::var("WEBSFM_WEIGHTS_FILE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir().join("websfm_mesh_weights.bin"));
        let mut rng = Rng(11);
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        sphere_samples(6000, 0.01, &mut rng, |_, y, _| y > 0.9, &mut pos, &mut nrm);
        let (points, normals) = to_nalgebra(&pos, &nrm);
        let t0 = std::time::Instant::now();
        let (poisson, _, _) = new_builder(&points, &normals, 6, 4.0).finish();
        eprintln!("solve: {:.2}s", t0.elapsed().as_secs_f64());
        let w: Vec<f64> = poisson.layer_weights().into_iter().flatten().collect();
        match mode.as_str() {
            "write" => {
                let bytes: Vec<u8> = w.iter().flat_map(|v| v.to_le_bytes()).collect();
                std::fs::write(&path, bytes).unwrap();
                eprintln!("wrote {} weights to {}", w.len(), path.display());
            }
            "check" => {
                let bytes = std::fs::read(&path).unwrap();
                let r: Vec<f64> = bytes
                    .as_chunks::<8>().0.iter()
                    .map(|c| f64::from_le_bytes(*c))
                    .collect();
                assert_eq!(r.len(), w.len(), "node count changed");
                let scale = r.iter().fold(0.0f64, |m, v| m.max(v.abs()));
                let diff = r.iter().zip(&w).fold(0.0f64, |m, (a, b)| m.max((a - b).abs()));
                eprintln!("{} weights, max |Δ| = {diff:.3e} (max |w| = {scale:.3e})", w.len());
                assert!(diff <= 1e-9 * scale, "solution moved: {diff:e} vs {scale:e}");
            }
            _ => eprintln!("set WEBSFM_WEIGHTS=write|check"),
        }
    }

    #[test]
    #[ignore]
    fn sweep_cg_iterations() {
        let mut rng = Rng(7);
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        sphere_samples(8000, 0.0, &mut rng, |_, _, _| false, &mut pos, &mut nrm);
        let (points, normals) = to_nalgebra(&pos, &nrm);
        for &iters in &[10usize, 30, 100] {
            let t0 = std::time::Instant::now();
            let b = PoissonBuilder::new(&points, &normals, 4.0, 4, 6, iters);
            let (poisson, pts, iso) = b.finish_weighted(&[]);
            let (bytes, st) = finalize_mesh(&poisson, &pts, &[], &[], iso, &MeshOptions::default());
            let r = analyse(&bytes, st.leaf_width);
            let (_, _, vp, _) = decode(&bytes);
            let rms = (vp.iter().map(|v| {
                let rr = ((v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) as f64).sqrt();
                (rr - 1.0).powi(2)
            }).sum::<f64>() / vp.len().max(1) as f64).sqrt();
            eprintln!("iters {iters:4}: {:.1}s rms {rms:.4} {r:?}", t0.elapsed().as_secs_f64());
        }
    }

    // All-1 support weights are the unweighted solve, bit for bit (the weighted iso
    // average must reduce to the plain mean the solver used before).
    #[test]
    fn unit_weights_match_unweighted() {
        let mut rng = Rng(3);
        let (mut pos, mut nrm) = (Vec::new(), Vec::new());
        sphere_samples(2000, 0.0, &mut rng, |_, _, _| false, &mut pos, &mut nrm);
        let ones = vec![1.0f32; pos.len() / 3];
        let opts = MeshOptions { density_ratio: 0.1, min_component_share: 0.01, ..Default::default() };
        let (a, _) = poisson_mesh_with(&pos, &nrm, &[], 5, 4.0, &opts);
        let (b, _) = poisson_mesh_with(&pos, &nrm, &ones, 5, 4.0, &opts);
        // Geometry, not buffer: extraction floods through a randomly seeded HashMap,
        // so vertex numbering differs run to run (see the bounded-extraction test).
        let (_, _, ap, ai) = decode(&a);
        let (_, _, bp, bi) = decode(&b);
        assert_eq!(canonical_triangles(&ap, &ai), canonical_triangles(&bp, &bi));
    }
}
