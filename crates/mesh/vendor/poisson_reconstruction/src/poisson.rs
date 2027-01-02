use crate::blocks::{Blocks, Cursor};
use crate::hgrid::HGrid;
use crate::marching_cubes::{march_cube_idx, MeshBuffers};
use crate::par;
use crate::poisson_layer::{PoissonLayer, NONE};
use crate::poisson_vector_field::PoissonVectorField;
use crate::polynomial::{eval_bspline, eval_bspline_diff};
use crate::Real;
use na::{vector, Point3, Vector3};
use parry::bounding_volume::{Aabb, BoundingVolume};
use parry::shape::{TriMesh, TriMeshFlags};
use crate::fast_hash::FastMap;
use std::ops::{AddAssign, Mul};

/// An implicit surface reconstructed with the Screened Poisson reconstruction algorithm.
#[derive(Clone)]
pub struct PoissonReconstruction {
    layers: Vec<PoissonLayer>,
    isovalue: Real,
}

impl PoissonReconstruction {
    /// Reconstruct a surface using the Screened Poisson reconstruction algorithm,
    /// given a set of sample points and normals at these points.
    ///
    /// # Parameters
    /// - `points`: the sample points.
    /// - `normals`: the normals at the sample points. Must have the same length as `points`.
    /// - `screening`: the screening coefficient. Larger values increase the fitting of the
    ///   reconstructed surface relative to the sample point’s positions. Setting this to `0.0`
    ///   disables screening (but reduces computation times).
    /// - `density_estimation_depth`: the depth on the multigrid solver where point density estimation
    ///   is calculated. The estimation kernel radius will be equal to the maximum extent of the
    ///   input point’s AABB, divided by `2.pow(max_depth)`. Smaller value of this parameter results
    ///   in more robustness wrt. occasional holes and sampling irregularities, but reduces the
    ///   detail accuracies.
    /// - `max_depth`: the max depth of the multigrid solver. Larger values result in higher accuracy
    ///   (which requires higher sampling densities, or a `density_estimation_depth` set to a smaller
    ///   value). Higher values increases computation times.
    /// - `max_relaxation_iters`: the maximum number of iterations for the internal
    ///   conjugate-gradient solver. Values around `10` should be enough for most cases.
    pub fn from_points_and_normals(
        points: &[Point3<Real>],
        normals: &[Vector3<Real>],
        screening: Real,
        density_estimation_depth: usize,
        max_depth: usize,
        max_relaxation_iters: usize,
    ) -> Self {
        // Convenience wrapper over the staged [`PoissonBuilder`]: build the multigrid
        // octree + vector field, solve every layer, then finalize — all in one go. The
        // staged builder exists so a single-threaded (wasm, rayon-stripped) caller can
        // report progress between multigrid levels; this path just runs them straight
        // through.
        let (recon, _points, _sample_iso) = PoissonBuilder::new(
            points,
            normals,
            screening,
            density_estimation_depth,
            max_depth,
            max_relaxation_iters,
        )
        .finish();
        recon
    }

    /// Every layer's solved node coefficients, coarsest first. Node order is the octree
    /// build order, which is deterministic, so two solves of the same input compare
    /// entry by entry — how a restructured assembly is checked against the one it
    /// replaced. (Vendored patch, test support.)
    #[doc(hidden)]
    pub fn layer_weights(&self) -> Vec<Vec<Real>> {
        self.layers.iter().map(|l| l.node_weights.as_slice().to_vec()).collect()
    }

    /// Evaluates the value of the implicit function at the given 3D point.
    ///
    /// In order to get a meaningful value, the point must be located inside of the octree.
    pub fn eval(&self, pt: &Point3<Real>) -> Real {
        self.eval_near(pt, &mut self.around())
    }

    /// What [`Self::eval_near`] keeps between points, for each layer. (Vendored patch.)
    fn around(&self) -> Vec<Around<'_>> {
        self.layers.iter().map(PoissonLayer::around).collect()
    }

    /// [`Self::eval`], quicker for points that follow one another closely. (Vendored patch.)
    fn eval_near(&self, pt: &Point3<Real>, around: &mut [Around<'_>]) -> Real {
        let mut result = 0.0;

        for (layer, around) in self.layers.iter().zip(around) {
            result += around.eval_triquadratic(pt, layer.node_weights.as_slice());
        }

        result - self.isovalue
    }

    /// Evaluates the value of the implicit function’s gradient at the given 3D point.
    ///
    /// In order to get a meaningful value, the point must be located inside of the octree.
    pub fn eval_gradient(&self, pt: &Point3<Real>) -> Vector3<Real> {
        let mut result = Vector3::zeros();

        for layer in &self.layers {
            result += layer.eval_triquadratic_gradient(pt);
        }

        result
    }

    /// Reconstructs a mesh from this implicit function using a simple marching-cubes, extracting
    /// the isosurface at 0.
    #[deprecated = "use `reconstruct_mesh_buffers` or `reconstruct_trimesh` instead"]
    pub fn reconstruct_mesh(&self) -> Vec<Point3<Real>> {
        self.reconstruct_mesh_buffers().result_as_triangle_soup()
    }

    /// Reconstructs a `TriMesh` from this implicit function using a simple marching-cubes, extracting
    /// the isosurface at 0.
    pub fn reconstruct_trimesh(&self, flags: TriMeshFlags) -> Option<TriMesh> {
        self.reconstruct_mesh_buffers().result(flags)
    }

    /// Reconstructs a mesh from this implicit function using a simple marching-cubes, extracting
    /// the isosurface at 0.
    pub fn reconstruct_mesh_buffers(&self) -> MeshBuffers {
        self.reconstruct_mesh_buffers_iso(0.0)
    }

    /// Like [`Self::reconstruct_mesh_buffers`] but extracts the isosurface at an
    /// arbitrary `iso` level. The screened-Poisson solution's true surface is not the
    /// zero level set but the *average of the implicit function at the input samples*;
    /// extracting at 0 systematically offsets (inflates/deflates) the surface, so the
    /// caller passes that sample-average iso here. (Vendored patch — see crate header.)
    pub fn reconstruct_mesh_buffers_iso(&self, iso: Real) -> MeshBuffers {
        self.reconstruct_mesh_buffers_iso_within(iso, &|_| true)
    }

    /// The width of one leaf (finest-layer) cell. Callers sizing a bound for
    /// [`Self::reconstruct_mesh_buffers_iso_within`] need it. (Vendored patch.)
    pub fn leaf_cell_width(&self) -> Real {
        self.layers.last().map_or(0.0, |l| l.cell_width())
    }

    /// Like [`Self::reconstruct_mesh_buffers_iso`], but stops the isosurface walk from
    /// entering cells whose centre fails `in_bounds`. (Vendored patch.)
    ///
    /// After seeding from the octree leaves, extraction floods outward through every
    /// neighbouring cell that shows a sign change. The Poisson solution is defined over
    /// all space — the coarse layers' basis functions have support far wider than the
    /// data — so that walk chases extrapolated sheets a long way past the samples: on a
    /// 129k-node depth-7 octree it visited 17.4M cells, 134× the data, and made
    /// extraction the slowest phase of the pipeline. A caller that is going to discard
    /// far-from-data triangles anyway can say so here and skip generating them.
    ///
    /// The predicate must be *conservative*: it takes a cell centre and must accept any
    /// cell that could contain a triangle the caller intends to keep. A cell's triangles
    /// lie within its AABB, so a keep-radius `r` around the samples means passing
    /// `r + half the cell diagonal` here.
    pub fn reconstruct_mesh_buffers_iso_within(
        &self,
        iso: Real,
        in_bounds: &dyn Fn(&Point3<Real>) -> bool,
    ) -> MeshBuffers {
        let mut result = MeshBuffers::default();
        // The leaf cells looked at and whether the surface crosses them, which gives the
        // cells the walk starts from.
        let mut visited: FastMap<Point3<i64>, bool> = FastMap::default();
        // Corner cache (vendored patch): every cube corner is shared by up to 8
        // neighbouring cells, and one `eval` sums a tri-quadratic over ~27 nodes of
        // *every* layer — the single most expensive thing in extraction. Corners sit
        // exactly on the leaf lattice (cell centre ± half a width), so rounding
        // `(corner − origin) / width` recovers an exact integer key to memoize on.
        // Upstream left this as a `PERF:` note.
        // In blocks, NaN where there is none yet (vendored patch): a NaN worked out is
        // worked out again, to the same value.
        let mut corners: Blocks<Real> = Blocks::new(Real::NAN);
        let mut around = self.around();

        if let Some(last_layer) = self.layers.last() {
            let grid_origin = *last_layer.grid.origin();
            let leaf_width = last_layer.grid.cell_width();
            if par::threads() > 1 {
                self.eval_leaf_corners(last_layer, &mut corners);
            }
            // Check all the existing leaves.
            let mut corner_values = corners.writer();
            let mut eval_cell = |key: Point3<i64>| {
                let aabb = cell_box(last_layer, &key);
                let mut vertex_values = [0.0; 8];

                for (pt, val) in aabb.vertices().iter().zip(vertex_values.iter_mut()) {
                    let corner = corner_values.at(&corner_key(pt, &grid_origin, leaf_width));
                    if corner.is_nan() {
                        *corner = self.eval_near(pt, &mut around);
                    }
                    *val = *corner;
                }

                let len_before = result.indices().len();
                march_cube_idx(
                    &aabb,
                    &vertex_values,
                    key.cast::<i32>().into(),
                    iso,
                    &mut result,
                );
                result.indices().len() != len_before
            };

            // The cells looked at, in blocks: the walk asks for 27 of them at a time.
            let mut looked: Blocks<bool> = Blocks::new(false);
            let mut looked = looked.writer();
            for &cell in &last_layer.ordered_nodes {
                *looked.at(&cell) = true;
                let has_sign_change = eval_cell(cell);
                visited.insert(cell, has_sign_change);
            }

            // Checking only the leaves isn’t enough, isosurfaces might escape leaves through levels
            // at a coarser level. So we also check adjacent leaves that experienced a sign change.
            // PERF: instead of traversing ALL the adjacent leaves, only traverse the ones adjacent
            //       to an edge that actually experienced a sign change.
            // PERF: don’t re-evaluate vertices that were already evaluated.
            let mut stack: Vec<_> = visited
                .iter()
                .filter(|(_key, sign_change)| **sign_change)
                .map(|e| *e.0)
                .collect();

            while let Some(cell) = stack.pop() {
                for i in -1..=1 {
                    for j in -1..=1 {
                        for k in -1..=1 {
                            let new_cell = cell + Vector3::new(i, j, k);

                            if !*looked.at(&new_cell) {
                                // Don't chase the isosurface into regions the caller is
                                // going to discard anyway (vendored patch — see
                                // `reconstruct_mesh_buffers_iso_within`).
                                if !in_bounds(&last_layer.grid.cell_center(&new_cell)) {
                                    continue;
                                }
                                *looked.at(&new_cell) = true;
                                if eval_cell(new_cell) {
                                    stack.push(new_cell);
                                }
                            }
                        }
                    }
                }
            }
        }

        result.keep_corners(corners);
        result
    }
}

/// The box of a cell of a layer.
fn cell_box(layer: &PoissonLayer, key: &Point3<i64>) -> Aabb {
    let half_width = Vector3::repeat(layer.grid.cell_width() / 2.0);
    Aabb::from_half_extents(layer.grid.cell_center(key), half_width)
}

/// The lattice point a cell corner lies on, the key of the corner cache.
fn corner_key(corner: &Point3<Real>, origin: &Point3<Real>, width: Real) -> Point3<i64> {
    Point3::from((corner - origin).map(|e| (e / width).round() as i64))
}

impl PoissonReconstruction {
    /// Evaluates the corners of the leaf cells together, before the walk reads them one
    /// by one. (Vendored patch.) Cells that share a corner can name it by points that
    /// differ in the last bit, so each is evaluated at the point of the first cell that
    /// has it, in the order of the walk: the values the walk would have cached.
    fn eval_leaf_corners(&self, leaves: &PoissonLayer, corners: &mut Blocks<Real>) {
        let (origin, width) = (*leaves.grid.origin(), leaves.grid.cell_width());
        let mut open: Vec<(Point3<i64>, Point3<Real>, Real)> = Vec::new();
        let mut corners = corners.writer();
        for cell in &leaves.ordered_nodes {
            for pt in cell_box(leaves, cell).vertices() {
                let key = corner_key(&pt, &origin, width);
                // Zero until the value is in.
                let corner = corners.at(&key);
                if corner.is_nan() {
                    *corner = 0.0;
                    open.push((key, pt, 0.0));
                }
            }
        }
        let around = par::PerThread::new(|| self.around());
        par::for_each_mut(&mut open, |_, (_, pt, value)| {
            *value = around.with(|around| self.eval_near(pt, around))
        });
        for &(key, _, value) in &open {
            *corners.at(&key) = value;
        }
    }
}

/// Staged driver for the Screened Poisson solve. [`PoissonReconstruction::from_points_and_normals`]
/// runs build → per-layer solve → finish in one call; this type exposes those phases
/// separately so a caller that cannot use threads (the plain wasm build) can
/// report progress between multigrid levels and keep the largest uninterruptible unit
/// of work down to a single layer solve.
pub struct PoissonBuilder {
    layers: Vec<PoissonLayer>,
    vector_field: PoissonVectorField,
    points: Vec<Point3<Real>>,
    normals: Vec<Vector3<Real>>,
    screening: Real,
    max_relaxation_iters: usize,
    next_layer: usize,
    // Σ of the solved layers' implicit function at each sample (vendored patch — see
    // the screening note in `PoissonLayer::solve`).
    coarse_at_points: Vec<Real>,
    // Every solved layer's solution in the next layer's basis (vendored patch — see
    // `PoissonLayer::prolong`).
    prolonged: Blocks<Real>,
}

impl PoissonBuilder {
    /// Build the multigrid octree layers and the Poisson vector field. No layer is
    /// solved yet; call [`Self::solve_step`] `num_layers()` times, or [`Self::finish`]
    /// (which solves any remaining layers).
    pub fn new(
        points: &[Point3<Real>],
        normals: &[Vector3<Real>],
        screening: Real,
        density_estimation_depth: usize,
        max_depth: usize,
        max_relaxation_iters: usize,
    ) -> Self {
        assert_eq!(
            points.len(),
            normals.len(),
            "Exactly one normal per point must be provided."
        );
        assert!(density_estimation_depth <= max_depth);
        let mut root_aabb = Aabb::from_points(points);
        let max_extent = root_aabb.extents().max();
        let leaf_cell_width = max_extent / (2.0 as Real).powi(max_depth as i32);
        root_aabb.loosen(leaf_cell_width);
        let grid_origin = root_aabb.mins;
        Self::new_on_grid(
            points,
            normals,
            screening,
            density_estimation_depth,
            max_depth,
            max_relaxation_iters,
            grid_origin,
            leaf_cell_width,
        )
    }

    /// As [`Self::new`], on a given leaf grid (`grid_origin`, `leaf_cell_width`) instead of
    /// the points' own bounding box. Solves of neighbouring tiles of one scene on the same
    /// grid extract vertices on the same lattice edges, which is what lets them be welded
    /// (websfm: core/products/meshTiles.js). `new` is this grid for the points' own box.
    #[allow(clippy::too_many_arguments)]
    pub fn new_on_grid(
        points: &[Point3<Real>],
        normals: &[Vector3<Real>],
        screening: Real,
        density_estimation_depth: usize,
        max_depth: usize,
        max_relaxation_iters: usize,
        grid_origin: Point3<Real>,
        leaf_cell_width: Real,
    ) -> Self {
        assert_eq!(
            points.len(),
            normals.len(),
            "Exactly one normal per point must be provided."
        );
        assert!(density_estimation_depth <= max_depth);
        let mut layers = vec![];
        layers.push(PoissonLayer::from_points(points, grid_origin, leaf_cell_width));

        for i in 0..max_depth {
            let layer = PoissonLayer::from_next_layer(points, &layers[i]);
            layers.push(layer);
        }

        // Reverse so the coarser layers go first.
        layers.reverse();

        let vector_field =
            PoissonVectorField::new(&layers, points, normals, density_estimation_depth);

        Self {
            layers,
            vector_field,
            points: points.to_vec(),
            normals: normals.to_vec(),
            screening,
            max_relaxation_iters,
            next_layer: 0,
            coarse_at_points: vec![0.0; points.len()],
            prolonged: Blocks::new(0.0),
        }
    }

    /// Number of multigrid layers (`== max_depth + 1`).
    pub fn num_layers(&self) -> usize {
        self.layers.len()
    }

    /// Solve the next unsolved multigrid layer (coarsest first). Returns `true` while
    /// more layers remain to be solved, `false` once the last layer has been solved.
    pub fn solve_step(&mut self) -> bool {
        if self.next_layer >= self.layers.len() {
            return false;
        }
        let i = self.next_layer;
        let result = PoissonLayer::solve(
            &self.layers,
            i,
            &self.vector_field,
            &self.points,
            &self.normals,
            self.screening,
            self.max_relaxation_iters,
            &self.coarse_at_points,
            &self.prolonged,
        );
        self.layers[i].node_weights = result;
        self.next_layer += 1;
        // Only the screening term reads it, and only for a layer still to come.
        if self.screening != 0.0 && self.next_layer < self.layers.len() {
            let layer = &self.layers[i];
            let points = &self.points;
            let around = par::PerThread::new(|| layer.around());
            par::for_each_mut(&mut self.coarse_at_points, |i, acc| {
                *acc += around.with(|a| a.eval_triquadratic(&points[i], layer.node_weights.as_slice()));
            });
        }
        if self.next_layer < self.layers.len() {
            self.prolonged =
                PoissonLayer::prolong(&self.layers[i + 1], &self.layers[i], &self.prolonged);
        }
        self.next_layer < self.layers.len()
    }

    /// Solve any remaining layers and take the sample normals, which only the solve reads,
    /// out of the builder: the caller's trim reads them too, without a second copy standing
    /// beside the solve. (Vendored patch.)
    pub fn take_normals(&mut self) -> Vec<Vector3<Real>> {
        while self.solve_step() {}
        std::mem::take(&mut self.normals)
    }

    /// Solve any remaining layers, compute the density-weighted isovalue, and return the
    /// reconstruction together with the input points (the caller needs them to trim far
    /// triangles) and the **sample-average iso level** to extract at.
    ///
    /// That last value is the vendored patch: the caller wants the plain (unweighted)
    /// average of the implicit function over the input samples, and used to obtain it
    /// with a second full `eval` pass over every point — the same ~27-nodes-per-layer
    /// evaluation this loop is already doing. It is accumulated here instead, in the
    /// pass that has to happen anyway. Returned already expressed relative to
    /// `isovalue`, so it can go straight to [`PoissonReconstruction::
    /// reconstruct_mesh_buffers_iso`].
    pub fn finish(self) -> (PoissonReconstruction, Vec<Point3<Real>>, Real) {
        self.finish_weighted(&[])
    }

    /// [`Self::finish`] with a per-sample **support weight** for the sample-average iso
    /// (vendored patch). `weights[i]` is how many raw points sample `i` stands for after
    /// the caller's voxel subsample; empty means every sample weighs 1, which is exactly
    /// `finish`. Without it a few hundred stray single-point samples count as much as
    /// the well-supported surface samples and pull the extraction level off the surface.
    /// Accumulated in the same pass that already evaluates every sample.
    pub fn finish_weighted(
        mut self,
        weights: &[Real],
    ) -> (PoissonReconstruction, Vec<Point3<Real>>, Real) {
        while self.solve_step() {}

        let mut result = PoissonReconstruction {
            layers: self.layers,
            isovalue: 0.0,
        };
        let mut isovalue = 0.0;
        let mut total_weight = 0.0;
        let mut support_sum = 0.0;
        let mut support_total = 0.0;
        // `isovalue` is still 0 here, so these are the raw implicit function.
        let around = par::PerThread::new(|| result.around());
        par::in_order(
            self.points.len(),
            || 0.0,
            |i, value| *value = around.with(|around| result.eval_near(&self.points[i], around)),
            |i, &mut value| {
                let w = self.vector_field.densities[i];
                isovalue += value / w;
                total_weight += 1.0 / w;
                let s = weights.get(i).copied().unwrap_or(1.0);
                support_sum += value * s;
                support_total += s;
            },
        );
        result.isovalue = if total_weight != 0.0 {
            isovalue / total_weight
        } else {
            0.0
        };
        let sample_iso = if support_total > 0.0 {
            support_sum / support_total - result.isovalue
        } else {
            0.0
        };
        (result, self.points, sample_iso)
    }
}

/// The nodes around a cell of a layer, kept for the next point (vendored patch): points
/// that follow one another mostly lie in one cell of a coarse layer, and in cells next to
/// one another of a fine one.
pub struct Around<'a> {
    grid: HGrid,
    nodes: Cursor<'a, u32>,
    cell: Option<Point3<i64>>,
    // The node ids of the 27 cells around `cell`, x outermost.
    ids: [u32; 27],
}

impl<'a> Around<'a> {
    pub fn new(grid: HGrid, nodes: &'a Blocks<u32>) -> Self {
        Self { grid, nodes: nodes.cursor(), cell: None, ids: [NONE; 27] }
    }

    /// The function of the layer with the coefficients `node_weights` at `pt`.
    pub fn eval_triquadratic<T: Mul<Real, Output = T> + AddAssign + Copy + Default>(
        &mut self,
        pt: &Point3<Real>,
        node_weights: &[T],
    ) -> T {
        let cell_width = self.grid.cell_width();
        let ref_cell = self.grid.key(pt);
        if self.cell.replace(ref_cell) != Some(ref_cell) {
            let ids = &mut self.ids;
            self.nodes.cube::<3>(&(ref_cell - vector![1, 1, 1]), |i, j, k, id| ids[9 * i + 3 * j + k] = id);
        }
        // A spline of a cell is a product of one per axis, three of each.
        let [cx, cy, cz] = self.grid.centers_around::<3>(&ref_cell);
        let valx = cx.map(|c| eval_bspline(pt.x, c, cell_width));
        let valy = cy.map(|c| eval_bspline(pt.y, c, cell_width));
        let valz = cz.map(|c| eval_bspline(pt.z, c, cell_width));

        let mut result = T::default();
        for (at, &node_id) in self.ids.iter().enumerate() {
            if node_id != NONE {
                result += node_weights[node_id as usize] * valx[at / 9] * valy[at / 3 % 3] * valz[at % 3];
            }
        }
        result
    }
}

pub fn eval_triquadratic_gradient(
    pt: &Point3<Real>,
    grid: &HGrid,
    nodes: &mut Cursor<'_, u32>,
    node_weights: &[Real],
) -> Vector3<Real> {
    let cell_width = grid.cell_width();
    let ref_cell = grid.key(pt);
    let mut result = Vector3::default();

    for i in -1..=1 {
        for j in -1..=1 {
            for k in -1..=1 {
                let curr_cell = ref_cell + vector![i, j, k];
                let node_id = nodes.get(&curr_cell);

                if node_id != NONE {
                    let spline_origin = grid.cell_center(&curr_cell);

                    let valx = eval_bspline(pt.x, spline_origin.x, cell_width);
                    let valy = eval_bspline(pt.y, spline_origin.y, cell_width);
                    let valz = eval_bspline(pt.z, spline_origin.z, cell_width);

                    let diffx = eval_bspline_diff(pt.x, spline_origin.x, cell_width);
                    let diffy = eval_bspline_diff(pt.y, spline_origin.y, cell_width);
                    let diffz = eval_bspline_diff(pt.z, spline_origin.z, cell_width);

                    result += Vector3::new(
                        diffx * valy * valz,
                        valx * diffy * valz,
                        valx * valy * diffz,
                    ) * node_weights[node_id as usize];
                }
            }
        }
    }

    result
}
