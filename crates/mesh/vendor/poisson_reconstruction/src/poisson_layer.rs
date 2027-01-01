use crate::blocks::{Blocks, Cursor, Writer};
use crate::conjugate_gradient::solve_conjugate_gradient;
use crate::hgrid::HGrid;
use crate::poisson_vector_field::PoissonVectorField;
use crate::polynomial::OverlapTable;
use crate::poisson::{self, Around};
use crate::{polynomial, Real};
use na::{vector, DVector, Point3, Vector3};
use nalgebra_sparse::CscMatrix;
use crate::fast_hash::FastMap;
use crate::par;

/// The id of a cell that holds no node.
pub const NONE: u32 = u32::MAX;

#[derive(Clone)]
pub struct PoissonLayer {
    pub grid: HGrid,
    /// The id of the node of each cell, [`NONE`] where there is none. (Vendored patch.)
    pub nodes: Blocks<u32>,
    pub ordered_nodes: Vec<Point3<i64>>,
    // The samples in the cell of node `n`, in their order:
    // `point_ids[point_starts[n]..point_starts[n + 1]]`. (Vendored patch.)
    point_starts: Vec<u32>,
    point_ids: Vec<u32>,
    pub node_weights: DVector<Real>,
}

/// Makes the node of `cell` if the layer has none, numbered in the order they are made.
#[inline]
fn add_node(nodes: &mut Writer<'_, u32>, ordered: &mut Vec<Point3<i64>>, cell: Point3<i64>) {
    let id = nodes.at(&cell);
    if *id == NONE {
        *id = ordered.len() as u32;
        ordered.push(cell);
    }
}

impl PoissonLayer {
    pub fn cell_width(&self) -> Real {
        self.grid.cell_width()
    }

    /// Would enumerating this layer's cells over the `[mins, maxs]` lattice range cost
    /// less than a linear scan of its node list? `HGrid::cells_intersecting_aabb` walks
    /// every integer cell in the range (one hash probe each) regardless of how few are
    /// occupied, so a box far larger than the cell width is better answered by scanning.
    /// (Vendored patch — see the note on `PoissonVectorField::build_rhs`.)
    pub(crate) fn range_is_cheaper_than_scan(
        &self,
        mins: &Point3<Real>,
        maxs: &Point3<Real>,
    ) -> bool {
        let start = self.grid.key(mins);
        let end = self.grid.key(maxs);
        let mut volume: u128 = 1;
        for dim in 0..3 {
            volume *= (end[dim] - start[dim] + 1).max(0) as u128;
        }
        volume <= self.ordered_nodes.len() as u128
    }
}

impl PoissonLayer {
    pub fn from_points(
        points: &[Point3<Real>],
        grid_origin: Point3<Real>,
        cell_width: Real,
    ) -> Self {
        let grid = HGrid::new(grid_origin, cell_width);
        let mut nodes = Blocks::new(NONE);
        let mut ordered_nodes = vec![];

        // TODO: do we still need this when using the multigrid solver?
        let mut writer = nodes.writer();
        let mut last = None;
        for pt in points {
            let ref_node = grid.key(pt);
            // (Vendored patch) the nodes around the last cell are there.
            if last.replace(ref_node) == Some(ref_node) {
                continue;
            }

            for i in -2..=2 {
                for j in -2..=2 {
                    for k in -2..=2 {
                        add_node(&mut writer, &mut ordered_nodes, ref_node + vector![i, j, k]);
                    }
                }
            }
        }

        Self::from_populated_grid(grid, nodes, ordered_nodes, points)
    }

    pub fn from_next_layer(points: &[Point3<Real>], layer: &Self) -> Self {
        let cell_width = layer.cell_width() * 2.0;
        let grid = HGrid::new(*layer.grid.origin(), cell_width);
        let mut nodes = Blocks::new(NONE);
        let mut ordered_nodes = vec![];

        // Add nodes to the new grid to form a comforming "octree".
        let mut writer = nodes.writer();
        let mut last = None;
        for sub_node_key in &layer.ordered_nodes {
            let pt = layer.grid.cell_center(sub_node_key);
            let my_key = grid.key(&pt);
            let my_center = grid.cell_center(&my_key);
            let quadrant = pt - my_center;

            // The 4 × 4 × 4 cells from `first`: two on the side of the quadrant, one on the
            // other. (Vendored patch) those of the last node's are there.
            let first = my_key + quadrant.map(|x| if x < 0.0 { -2 } else { -1 });
            if last.replace(first) == Some(first) {
                continue;
            }

            for i in 0..4 {
                for j in 0..4 {
                    for k in 0..4 {
                        add_node(&mut writer, &mut ordered_nodes, first + vector![i, j, k]);
                    }
                }
            }
        }

        Self::from_populated_grid(grid, nodes, ordered_nodes, points)
    }

    fn from_populated_grid(
        grid: HGrid,
        nodes: Blocks<u32>,
        ordered_nodes: Vec<Point3<i64>>,
        points: &[Point3<Real>],
    ) -> Self {
        // The samples by node (a counting sort). Every cell with a sample holds a node.
        let mut point_starts = vec![0u32; ordered_nodes.len() + 1];
        let mut point_ids = vec![0u32; points.len()];
        let mut cursor = nodes.cursor();
        let mut node_of = |pt: &Point3<Real>| {
            let ref_center = grid.cell_center(&grid.key(pt));
            cursor.get(&grid.key(&ref_center)) as usize
        };
        for pt in points {
            point_starts[node_of(pt) + 1] += 1;
        }
        for n in 0..ordered_nodes.len() {
            point_starts[n + 1] += point_starts[n];
        }
        // Each start runs through its node's samples and ends at the next one's.
        for (pid, pt) in points.iter().enumerate() {
            let next = &mut point_starts[node_of(pt)];
            point_ids[*next as usize] = pid as u32;
            *next += 1;
        }
        point_starts.copy_within(0..ordered_nodes.len(), 1);
        point_starts[0] = 0;

        let node_weights = DVector::zeros(ordered_nodes.len());

        Self {
            grid,
            nodes,
            ordered_nodes,
            point_starts,
            point_ids,
            node_weights,
        }
    }

    /// `visit(pid)` for the samples in the 27 cells around `node`, cell by cell.
    #[inline]
    fn samples_around(&self, node: &Point3<i64>, nodes: &mut Cursor<'_, u32>, mut visit: impl FnMut(usize)) {
        nodes.cube::<3>(&(node - vector![1, 1, 1]), |_, _, _, id| {
            // A cell without a node holds no sample.
            if id != NONE {
                let id = id as usize;
                let own = self.point_starts[id] as usize..self.point_starts[id + 1] as usize;
                self.point_ids[own].iter().for_each(|&pid| visit(pid as usize));
            }
        });
    }

    /// The entries of this layer's matrix: of every node, the nodes within two cells of it
    /// along each axis, itself among them. (Vendored patch.) Counted before the assembly, so
    /// that the matrix is allocated once, at its size: grown as it filled, its two arrays
    /// took up to twice that, each old block beside the new one.
    fn matrix_entries(&self) -> usize {
        // The nodes as bits, 64 cells along z a word.
        let mut words: FastMap<Point3<i64>, u64> = FastMap::default();
        for node in &self.ordered_nodes {
            *words.entry(Point3::new(node.x, node.y, node.z >> 6)).or_insert(0) |= 1 << (node.z & 63);
        }
        let mut entries = 0;
        for (at, &mine) in &words {
            for dx in -2..=2 {
                for dy in -2..=2 {
                    let word = |dz| words.get(&(at + vector![dx, dy, dz])).copied().unwrap_or(0);
                    let (below, here, above) = (word(-1), word(0), word(1));
                    entries += (mine & here).count_ones() as usize;
                    for d in 1..=2 {
                        // Of each of this word's cells, the other column's d above and below.
                        entries += (mine & (here >> d | above << (64 - d))).count_ones() as usize;
                        entries += (mine & (here << d | below >> (64 - d))).count_ones() as usize;
                    }
                }
            }
        }
        entries
    }

    pub(crate) fn solve(
        layers: &[Self],
        curr_layer: usize,
        vector_field: &PoissonVectorField,
        points: &[Point3<Real>],
        normals: &[Vector3<Real>],
        screening: Real,
        niters: usize,
        // The coarser layers' solution at each point (Σ over layers < curr_layer of
        // `eval_triquadratic`), for the screening half of the coarse subtraction.
        coarse_at_points: &[Real],
        // The coarser layers' solution in this layer's basis, at every lattice point within
        // ±2 of a node ([`Self::prolong`]); empty for the coarsest layer.
        prolonged: &Blocks<Real>,
    ) -> DVector<Real> {
        let my_layer = &layers[curr_layer];
        let cell_width = my_layer.cell_width();
        assert_eq!(points.len(), normals.len());
        let convolution = polynomial::compute_quadratic_bspline_convolution_coeffs(cell_width);
        let num_nodes = my_layer.ordered_nodes.len();

        // Compute the gradient matrix, straight into CSC. (Vendored patch.) The matrix is
        // symmetric — Laplacian stencil plus the screening sum Σ_p B_n(p)·B_m(p), both
        // symmetric in (n, m) up to the order of the multiplies — so the row assembled for
        // node `nid` is also its column, in node order. Upstream pushed every entry into a
        // COO triplet list and converted: at depth 8 that was 51 M triplets (~1.2 GB)
        // plus a full CSC copy, the solve's peak memory, and ~3 s of sorting.
        let entries = my_layer.matrix_entries();
        let mut col_offsets: Vec<usize> = Vec::with_capacity(num_nodes + 1);
        let mut row_indices: Vec<usize> = Vec::with_capacity(entries);
        let mut values: Vec<Real> = Vec::with_capacity(entries);
        col_offsets.push(0);
        let screen_factor =
            (2.0 as Real).powi(curr_layer as i32) * screening * vector_field.area_approximation()
                / (points.len() as Real);

        // Screening scratch (vendored patch): the points near the node currently being
        // assembled, each carrying the separable B-spline factors of the whole ±2
        // stencil. The original re-scanned the 27 neighbouring cells and rebuilt both
        // splines inside the stencil loop — paying the point gather 125× per node and
        // two full tri-quadratic evaluations per (neighbour, point). A tri-quadratic
        // B-spline is a product of three one-dimensional ones, so 15 evaluations per
        // point cover every stencil neighbour at once: the factor for offset (i,j,k) is
        // bx[i+2]·by[j+2]·bz[k+2]. Same arithmetic, ~20× fewer spline evaluations and
        // one gather per node instead of 125.
        struct ScreenPoint {
            at_node: Real, // the assembled node's own basis at this point
            bx: [Real; 5], // per-axis basis of the stencil offsets -2..=2
            by: [Real; 5],
            bz: [Real; 5],
        }
        // Each thread's own, made to hold the most points that 27 cells can have. One
        // thread lets it grow as it needs.
        let near = if par::threads() > 1 {
            let fullest = my_layer.point_starts.windows(2).map(|w| (w[1] - w[0]) as usize).max().unwrap_or(0);
            points.len().min(27 * fullest)
        } else {
            0
        };
        let scratch = par::PerThread::new(|| (Vec::<ScreenPoint>::with_capacity(near), my_layer.nodes.cursor()));

        // The screening half of the coarse layers' share of each node (see below) is a sum
        // over the samples around it, which the assembly goes through anyway.
        let coarse_screened = curr_layer > 0 && screening != 0.0;
        let mut coarse_screen: Vec<Real> = Vec::with_capacity(if coarse_screened { num_nodes } else { 0 });

        // The row of one node, sorted by column, and its sum of the coarser layers.
        let assemble = |nid: usize,
                        row: &mut Vec<(usize, Real)>,
                        coarse: &mut Real,
                        screen_stencil: &mut Vec<ScreenPoint>,
                        nodes: &mut Cursor<'_, u32>| {
            let node = &my_layer.ordered_nodes[nid];
            screen_stencil.clear();
            *coarse = 0.0;
            if screening != 0.0 {
                // Stencil-neighbour centres per axis. Read from the grid rather than
                // formed as center1 + offset·width so they stay bit-identical to the
                // centres the original built inside the stencil loop.
                let [cx, cy, cz] = my_layer.grid.centers_around::<5>(node);

                my_layer.samples_around(node, nodes, |pid| {
                    let pt = &points[pid];
                    let mut bx = [0.0; 5];
                    let mut by = [0.0; 5];
                    let mut bz = [0.0; 5];
                    for t in 0..5 {
                        bx[t] = polynomial::eval_bspline(pt.x, cx[t], cell_width);
                        by[t] = polynomial::eval_bspline(pt.y, cy[t], cell_width);
                        bz[t] = polynomial::eval_bspline(pt.z, cz[t], cell_width);
                    }
                    let at_node = bx[2] * by[2] * bz[2];
                    // Zero here zeroes every product this point appears in.
                    if at_node != 0.0 {
                        screen_stencil.push(ScreenPoint { at_node, bx, by, bz });
                        if coarse_screened {
                            *coarse += at_node * coarse_at_points[pid];
                        }
                    }
                });
            }

            // The screening sums of all 125 stencil entries in one pass over the points
            // (vendored patch). A point lies inside the support of at most 3 of the 5
            // stencil offsets per axis, so at most 27 of its 125 products are non-zero;
            // the others were added as +0.0, which changes nothing (every factor is ≥ 0),
            // so they are skipped. Each entry still takes its points in stencil order,
            // with the same products: the same sums. On coarse layers, where a node's
            // neighbourhood holds most of the cloud, this was most of the assembly.
            let mut entry = convolution.laplacian;
            for p in screen_stencil.iter() {
                let f = screen_factor * p.at_node;
                for ii in 0..5 {
                    if p.bx[ii] == 0.0 {
                        continue;
                    }
                    for jj in 0..5 {
                        if p.by[jj] == 0.0 {
                            continue;
                        }
                        let bxy = p.bx[ii] * p.by[jj];
                        for kk in 0..5 {
                            if p.bz[kk] != 0.0 {
                                entry[ii][jj][kk] += f * (bxy * p.bz[kk]);
                            }
                        }
                    }
                }
            }
            // An entry no point touched took +0.0 terms before, which turn a −0.0 into
            // +0.0; keep that.
            let touched = !screen_stencil.is_empty();
            // The node ids of the stencil with their places in it, which sort as one
            // number each.
            let mut found = [0u64; 125];
            let mut count = 0;
            nodes.cube::<5>(&(node - vector![2, 2, 2]), |i, j, k, other_nid| {
                if other_nid != NONE {
                    found[count] = u64::from(other_nid) << 8 | (25 * i + 5 * j + k) as u64;
                    count += 1;
                }
            });
            found[..count].sort_unstable();
            let entry = entry.as_flattened().as_flattened();
            row.extend(found[..count].iter().map(|&f| {
                let v = entry[(f & 0xff) as usize];
                ((f >> 8) as usize, if touched && v == 0.0 { 0.0 } else { v })
            }));
        };
        par::in_order(
            num_nodes,
            || (Vec::with_capacity(125), 0.0),
            |nid, (row, coarse)| scratch.with(|(stencil, nodes)| assemble(nid, row, coarse, stencil, nodes)),
            |_, (row, coarse)| {
                if coarse_screened {
                    coarse_screen.push(*coarse);
                }
                for &(j, v) in row.iter() {
                    row_indices.push(j);
                    values.push(v);
                }
                row.clear();
                col_offsets.push(row_indices.len());
            },
        );

        debug_assert_eq!(values.len(), entries, "the matrix has the entries counted");

        // Build rhs
        let mut rhs = DVector::zeros(my_layer.ordered_nodes.len());
        vector_field.build_rhs(layers, curr_layer, &mut rhs);

        // Subtract the results from the coarser layers: rhs_n −= Σ_m x_m·A_nm over every
        // coarser node m, where A_nm = ⟨∇B_n, ∇B_m⟩ + screen·Σ_p B_n(p)·B_m(p).
        //
        // (Vendored patch — two exact restructurings of that sum. Measured on a 65k-point
        // depth-8 terrain, the original spent 149 s of a 268 s solve in this loop.)
        // 1. The screening half is Σ_p B_n(p) · Σ_m x_m B_m(p), and the inner sum is just
        //    the coarser layers' solution evaluated at p — the caller accumulates it once
        //    per point per layer (`coarse_at_points`). The original evaluated every
        //    coarser basis at every nearby point for every node: nodes × ~64 coarser
        //    nodes × ~20 points × layers B-spline evaluations.
        // 2. The gradient half is ⟨∇B_n, ∇F⟩ for the coarser solution F, and a quadratic
        //    B-spline of width 2w is exactly a [1,3,3,1]/8 (per axis) combination of
        //    width-w ones. So F, prolonged layer by layer into this layer's basis
        //    (`prolonged`, see [`Self::prolong`]), turns the sum into the same-width
        //    5×5×5 stencil over F's coefficients next to n — instead of probing ~64
        //    nodes in every coarser layer.
        let my_width = my_layer.cell_width();
        if curr_layer > 0 {
            let same = OverlapTable::new(my_width, my_width, true, true);
            let zero = Point3::new(0i64, 0, 0);
            let mut stencil = [[[0.0; 5]; 5]; 5];
            for (i, plane) in stencil.iter_mut().enumerate() {
                for (j, line) in plane.iter_mut().enumerate() {
                    for (k, s) in line.iter_mut().enumerate() {
                        let d = Point3::new(i as i64 - 2, j as i64 - 2, k as i64 - 2);
                        *s = same.grad_grad_sum(&zero, &d);
                    }
                }
            }

            let cursors = par::PerThread::new(|| prolonged.cursor());
            par::for_each_mut(rhs.as_mut_slice(), |rhs_id, value| {
                let node_key = my_layer.ordered_nodes[rhs_id];

                if screening != 0.0 {
                    *value -= screen_factor * coarse_screen[rhs_id];
                }

                cursors.with(|prolonged| {
                    let mut grad = 0.0;
                    prolonged.cube::<5>(&(node_key - vector![2, 2, 2]), |i, j, k, f| {
                        // Zero where nothing is: such a term leaves the sum as it is.
                        grad += stencil[i][j][k] * f;
                    });
                    *value -= grad;
                });
            });
        }

        // Solve the sparse system.
        let mut lhs = CscMatrix::try_from_csc_data(num_nodes, num_nodes, col_offsets, row_indices, values)
            .expect("assembled CSC is well-formed: one sorted, duplicate-free column per node");
        solve_conjugate_gradient(&mut lhs, &mut rhs, niters);
        // let chol = CscCholesky::factor(&lhs).unwrap();
        // chol.solve_mut(&mut rhs);

        rhs
    }

    /// The solution of every layer up to and including `coarse` (its own solved weights
    /// plus `coarse_prolonged`, everything coarser already expressed in its basis),
    /// re-expressed in `fine`'s basis at every lattice point within ±2 of a `fine` node —
    /// exactly the coefficients [`Self::solve`]'s stencil reads. (Vendored patch.)
    ///
    /// Exact by the B-spline refinement relation: a normalised quadratic B-spline of
    /// width 2w centred on coarse cell K equals Σ_t r_t·B_w at fine cells 2K − 1 + t,
    /// t = 0..3, with r = [1, 3, 3, 1]/8 per axis. So fine coefficient k gathers from the
    /// two coarse cells per axis that refine onto it. Those parents lie within ±2 of a
    /// `coarse` node (each fine node's parent cell is one — see [`Self::from_next_layer`]),
    /// which is where `coarse_prolonged` is complete, so the induction holds layer to layer.
    pub(crate) fn prolong(
        fine: &Self,
        coarse: &Self,
        coarse_prolonged: &Blocks<Real>,
    ) -> Blocks<Real> {
        const R: [Real; 4] = [0.125, 0.375, 0.375, 0.125];
        // Per axis, of the fine cell `l` of a block: its two coarse parents, counted from the
        // first parent of the block's cells, and their refinement weights.
        let parents: [[(usize, Real); 2]; 4] = std::array::from_fn(|l| {
            let hi = l.div_ceil(2);
            let t = l + 1 - 2 * hi; // 0 or 1; the lower parent has t + 2
            [(hi + 1, R[t]), (hi, R[t + 2])]
        });
        // The blocks with a cell within ±2 of a node. Their other cells are filled too; no
        // one reads them.
        let mut out: Blocks<Real> = Blocks::new(0.0);
        let mut writer = out.writer();
        for node in &fine.ordered_nodes {
            let (low, high) = (node - vector![2, 2, 2], node + vector![2, 2, 2]);
            for corner in 0..8 {
                let cell = Point3::from(Vector3::from_fn(|axis, _| {
                    if corner >> axis & 1 == 0 { low[axis] } else { high[axis] }
                }));
                writer.block(crate::blocks::split(&cell).0);
            }
        }
        out.fill(|first, values| {
            let (mut weights, mut before) = (coarse.nodes.cursor(), coarse_prolonged.cursor());
            // The coarser solution at the 4 × 4 × 4 parents of the block's cells.
            let base = first.map(|c| (c >> 1) - 1);
            let mut q = [[[0.0; 4]; 4]; 4];
            for (i, plane) in q.iter_mut().enumerate() {
                for (j, line) in plane.iter_mut().enumerate() {
                    for (k, q) in line.iter_mut().enumerate() {
                        let key = base + vector![i as i64, j as i64, k as i64];
                        let id = weights.get(&key);
                        let own = if id == NONE { 0.0 } else { coarse.node_weights[id as usize] };
                        *q = before.get(&key) + own;
                    }
                }
            }
            for (l, value) in values.iter_mut().enumerate() {
                let (px, py, pz) = (parents[l >> 4], parents[l >> 2 & 3], parents[l & 3]);
                let mut v = 0.0;
                for &(kx, rx) in &px {
                    for &(ky, ry) in &py {
                        for &(kz, rz) in &pz {
                            v += rx * ry * rz * q[kx][ky][kz];
                        }
                    }
                }
                *value = v;
            }
        });
        out
    }

    /// For reading this layer at points that follow one another. (Vendored patch.)
    pub fn around(&self) -> Around<'_> {
        Around::new(self.grid, &self.nodes)
    }

    pub fn eval_triquadratic_gradient(&self, pt: &Point3<Real>) -> Vector3<Real> {
        poisson::eval_triquadratic_gradient(
            pt,
            &self.grid,
            &mut self.nodes.cursor(),
            self.node_weights.as_slice(),
        )
    }
}
