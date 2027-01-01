use crate::poisson_layer::{PoissonLayer, NONE};
use crate::polynomial::OverlapTable;
use crate::par;
use crate::Real;
use itertools::multizip;
use na::{vector, DVector, Point3, Vector3};
use parry::bounding_volume::Aabb;

const CORNERS: [Vector3<i64>; 8] = [
    vector![0, 0, 0],
    vector![1, 0, 0],
    vector![1, 1, 0],
    vector![0, 1, 0],
    vector![0, 0, 1],
    vector![1, 0, 1],
    vector![1, 1, 1],
    vector![0, 1, 1],
];

fn trilinear_coefficients(bcoords: Vector3<Real>) -> [Real; 8] {
    let map = |vals: Vector3<i64>| {
        vals.zip_map(&bcoords, |v, b| if v == 0 { 1.0 - b } else { b })
            .product()
    };

    [
        map(CORNERS[0]),
        map(CORNERS[1]),
        map(CORNERS[2]),
        map(CORNERS[3]),
        map(CORNERS[4]),
        map(CORNERS[5]),
        map(CORNERS[6]),
        map(CORNERS[7]),
    ]
}

pub struct PoissonVectorField {
    pub(crate) densities: Vec<Real>,
    layers_normals: Vec<Vec<Vector3<Real>>>,
    /// Per layer, the node ids that actually received a normal splat. Every other node
    /// contributes nothing to the right-hand side, and there are at most 8 of these per
    /// input sample across all layers (one trilinear splat = 8 corners) — which is what
    /// lets [`Self::build_rhs`] iterate sources instead of probing for them. (Vendored
    /// patch — see crate header.)
    nonzero_normals: Vec<Vec<usize>>,
}

impl PoissonVectorField {
    pub fn new(
        layers: &[PoissonLayer],
        points: &[Point3<Real>],
        normals: &[Vector3<Real>],
        density_estimation_depth: usize,
    ) -> Self {
        // Compute sample densities.
        let mut densities = vec![1.0; points.len()];
        let density_layer = &layers[density_estimation_depth];
        let mut splat_values = vec![0.0; density_layer.ordered_nodes.len()];
        let mut nodes = density_layer.nodes.cursor();

        for pt in points {
            let half_width = Vector3::repeat(density_layer.cell_width() / 2.0);
            // Subtract half-width so the ref_node is the bottom-left node of the trilinear interpolation.
            let ref_node = density_layer.grid.key(&(pt - half_width));

            // Barycentric coordinates of the points for trilinear interpolation.
            let cell_origin = density_layer.grid.cell_center(&ref_node);
            let bcoords = (pt - cell_origin) / density_layer.cell_width();
            let coeffs = trilinear_coefficients(bcoords);

            for (corner_shift, coeff) in CORNERS.iter().zip(coeffs.iter()) {
                let node = ref_node + corner_shift;
                // Every corner around a sample holds a node: NONE would not index.
                let id = nodes.get(&node) as usize;
                splat_values[id] += *coeff;
            }
        }

        let around = par::PerThread::new(|| density_layer.around());
        par::for_each_mut(&mut densities, |i, weight| {
            *weight = around.with(|a| a.eval_triquadratic(&points[i], &splat_values));
        });

        let avg_density = densities.iter().copied().sum::<Real>() / (points.len() as Real);
        let samples_depths: Vec<_> = densities
            .iter()
            .map(|d| {
                (((layers.len() - 1) as Real + (*d / avg_density).log(4.0))
                    .round()
                    .max(0.0) as usize)
                    .min(layers.len() - 1)
            })
            .collect();

        let mut layers_normals = vec![];

        for (layer_id, layer) in layers.iter().enumerate() {
            // Splat the normals into the grid.
            let mut grid_normals = vec![Vector3::zeros(); layer.ordered_nodes.len()];
            let mut nodes = layer.nodes.cursor();

            for (pt, n, w, depth) in multizip((points, normals, &densities, &samples_depths)) {
                if *depth == layer_id {
                    let half_width = Vector3::repeat(layer.grid.cell_width() / 2.0);
                    let ref_node = layer.grid.key(&(pt - half_width));

                    // Barycentric coordinates of the points for trilinear interpolation.
                    let cell_origin = layer.grid.cell_center(&ref_node);
                    let bcoords = (pt - cell_origin) / layer.grid.cell_width();
                    let coeffs = trilinear_coefficients(bcoords);

                    for (corner_shift, coeff) in CORNERS.iter().zip(coeffs.iter()) {
                        let node = ref_node + corner_shift;
                        let id = nodes.get(&node) as usize;
                        grid_normals[id] += *n * *coeff / *w;
                    }
                }
            }

            layers_normals.push(grid_normals);
        }

        let nonzero_normals = layers_normals
            .iter()
            .map(|normals| {
                normals
                    .iter()
                    .enumerate()
                    .filter(|(_, n)| **n != Vector3::zeros())
                    .map(|(id, _)| id)
                    .collect()
            })
            .collect();

        Self {
            densities,
            layers_normals,
            nonzero_normals,
        }
    }

    /// Accumulate the vector field's divergence against every node of `curr_layer`.
    ///
    /// **Vendored patch — scatter, not gather.** The original walked, for every node of
    /// `curr_layer` and every other layer, the cells of an AABB in that layer's grid.
    /// [`HGrid::cells_intersecting_aabb`] iterates every *integer cell in the coordinate
    /// range* and only filters to occupied cells afterwards, so its cost is the box
    /// VOLUME, not the occupancy. With a coarse `curr_layer` against the finest layer
    /// that box spans `3·2^max_depth + 3` cells per axis — 771³ ≈ 4.6e8 hash probes per
    /// node at depth 8, and 8× that per extra depth level. It dominated everything else
    /// by orders of magnitude and is why a depth-8 mesh took hours.
    ///
    /// The non-zero entries of `layers_normals` are the only sources that can contribute,
    /// and there are at most 8 per input sample, so we iterate *those* and scatter into
    /// the nodes they reach. Whichever enumeration of the target nodes is cheaper wins:
    /// the grid range when it is small (the usual case — a fine source into a coarse
    /// layer touches ~4³ cells), else a linear scan of the layer's own node list.
    ///
    /// This is an exact restructuring, not an approximation: [`TriQuadraticBspline::
    /// grad_grad`] returns zero as soon as the two supports are disjoint along any axis,
    /// so both formulations enumerate a superset of the same non-zero node pairs. Only
    /// the floating-point summation order changes.
    pub fn build_rhs(
        &self,
        layers: &[PoissonLayer],
        curr_layer_id: usize,
        rhs: &mut DVector<Real>,
    ) {
        let curr_layer = &layers[curr_layer_id];
        let curr_width = curr_layer.cell_width();

        for (other_layer_id, other_layer) in layers.iter().enumerate() {
            let other_width = other_layer.cell_width();
            let reach = Vector3::repeat(curr_width * 1.5 + other_width * 1.5);
            // `poly1.grad_grad(poly2, false, true)` with poly1 = the source node, poly2 =
            // the target node, by lattice offset (vendored patch — see `OverlapTable`).
            let table = OverlapTable::new(other_width, curr_width, false, true);

            // What one source can reach, as a count of candidates that any stretch of can
            // be walked by itself: the lattice cells of its box, or the layer's nodes.
            // The grid range is walked when it is smaller, else the node list: a source
            // much coarser than this layer has a reach that spans a huge cell range.
            let sources = &self.nonzero_normals[other_layer_id];
            let reach_of = |source: usize| {
                let other_node = other_layer.ordered_nodes[sources[source]];
                let center = other_layer.grid.cell_center(&other_node);
                let aabb = Aabb::from_half_extents(center, reach);
                if curr_layer.range_is_cheaper_than_scan(&aabb.mins, &aabb.maxs) {
                    // Of the box, the cells whose coefficient is not zero on every axis:
                    // the others add nothing.
                    let mut first = curr_layer.grid.key(&aabb.mins);
                    let mut last = curr_layer.grid.key(&aabb.maxs);
                    for axis in 0..3 {
                        let (low, high) = table.reach(other_node[axis]);
                        first[axis] = first[axis].max(low);
                        last[axis] = last[axis].min(high);
                    }
                    let size = (last - first).map(|e| (e + 1).max(0) as usize);
                    let count = size.x * size.y * size.z;
                    (Some((first, size)), count)
                } else {
                    (None, curr_layer.ordered_nodes.len())
                }
            };
            // Sources that follow one another lie close together, as do their targets.
            let cursors = par::PerThread::new(|| curr_layer.nodes.cursor());
            // `add(rhs_id, term)` for every node that candidates `from..to` of a source
            // overlap.
            let visit = |source: usize, from: usize, to: usize, add: &mut dyn FnMut(usize, Real)| {
                let other_node_id = sources[source];
                let normal = self.layers_normals[other_layer_id][other_node_id];
                let other_node = other_layer.ordered_nodes[other_node_id];
                let other_node_center = other_layer.grid.cell_center(&other_node);
                let mut accumulate = |curr_node: &Point3<i64>, rhs_id: usize| {
                    let coeff = table.grad_grad(&other_node, curr_node);
                    add(rhs_id, normal.dot(&coeff));
                };

                if let (Some((first, size)), _) = reach_of(source) {
                    cursors.with(|nodes| {
                        // x fastest, then y, then z.
                        for at in from..to {
                            let offset = vector![at % size.x, at / size.x % size.y, at / (size.x * size.y)];
                            let curr_node = first + offset.map(|e| e as i64);
                            // A grid cell is not necessarily a node, so look up rather than index.
                            let rhs_id = nodes.get(&curr_node);
                            if rhs_id != NONE {
                                accumulate(&curr_node, rhs_id as usize);
                            }
                        }
                    });
                } else {
                    for rhs_id in from..to {
                        let curr_node = &curr_layer.ordered_nodes[rhs_id];
                        let curr_node_center = curr_layer.grid.cell_center(curr_node);
                        let d = curr_node_center - other_node_center;
                        if d.x.abs() < reach.x && d.y.abs() < reach.y && d.z.abs() < reach.z {
                            accumulate(curr_node, rhs_id);
                        }
                    }
                }
            };
            add_sources(rhs, sources.len(), |source| reach_of(source).1, visit);
        }
    }

    pub fn area_approximation(&self) -> Real {
        self.densities.iter().map(|d| 1.0 / *d).sum()
    }
}

/// Adds to `rhs` what `visit` gives for the `count(source)` candidates of each source. A
/// source names a node once at most. On several threads, stretches of candidates are walked
/// side by side into a buffer, and the buffer is added in the order of the sources, so each
/// node takes its terms as from one thread. (Vendored patch.)
fn add_sources(
    rhs: &mut DVector<Real>,
    sources: usize,
    count: impl Fn(usize) -> usize,
    visit: impl Fn(usize, usize, usize, &mut dyn FnMut(usize, Real)) + Sync,
) {
    #[cfg(feature = "threads")]
    if par::threads() > 1 {
        // Candidates in one stretch, and in the stretches walked before they are added.
        const STRETCH: usize = 4096;
        const ROUND: usize = 256 * STRETCH;
        struct Stretch {
            source: usize,
            from: usize,
            to: usize,
            found: usize,
        }
        let mut terms: Vec<(usize, Real)> = Vec::new();
        let mut round: Vec<Stretch> = Vec::new();
        let mut candidates = 0;
        let mut walk = |round: &mut Vec<Stretch>, candidates: &mut usize| {
            terms.resize(terms.len().max(*candidates), (0, 0.0));
            let mut free = terms.as_mut_slice();
            let mut jobs: Vec<(&mut Stretch, &mut [(usize, Real)])> = Vec::with_capacity(round.len());
            for stretch in round.iter_mut() {
                let (own, rest) = free.split_at_mut(stretch.to - stretch.from);
                jobs.push((stretch, own));
                free = rest;
            }
            par::for_each_mut(&mut jobs, |_, (stretch, own)| {
                let mut found = 0;
                visit(stretch.source, stretch.from, stretch.to, &mut |rhs_id, term| {
                    own[found] = (rhs_id, term);
                    found += 1;
                });
                stretch.found = found;
            });
            for (stretch, own) in &jobs {
                for &(rhs_id, term) in &own[..stretch.found] {
                    rhs[rhs_id] += term;
                }
            }
            drop(jobs);
            round.clear();
            *candidates = 0;
        };
        for source in 0..sources {
            let n = count(source);
            for from in (0..n).step_by(STRETCH) {
                let to = n.min(from + STRETCH);
                if candidates + (to - from) > ROUND {
                    walk(&mut round, &mut candidates);
                }
                candidates += to - from;
                round.push(Stretch { source, from, to, found: 0 });
            }
        }
        walk(&mut round, &mut candidates);
        return;
    }
    for source in 0..sources {
        visit(source, 0, count(source), &mut |rhs_id, term| rhs[rhs_id] += term);
    }
}
