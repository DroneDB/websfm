// The lattice of a layer, taken from Salva's hierarchical grid. (Vendored patch: the grid
// kept a list of elements for each cell behind a hash map; what the solve keeps per cell is
// in `blocks.rs` and `poisson_layer.rs`.)
use crate::Real;
use na::Point3;

/// A lattice of cubic cells.
#[derive(PartialEq, Debug, Clone, Copy)]
pub struct HGrid {
    origin: Point3<Real>,
    cell_width: Real,
}

impl HGrid {
    /// Initialize a grid where each cell has the width `cell_width`.
    pub fn new(origin: Point3<Real>, cell_width: Real) -> Self {
        Self { origin, cell_width }
    }

    /// The width of a cell of this spacial grid.
    pub fn cell_width(&self) -> Real {
        self.cell_width
    }

    /// The origin of this grid.
    pub fn origin(&self) -> &Point3<Real> {
        &self.origin
    }

    fn unquantify(value: i64, cell_width: Real) -> Real {
        value as Real * cell_width + cell_width / 2.0
    }

    fn quantify(value: Real, cell_width: Real) -> i64 {
        na::try_convert::<Real, f64>((value / cell_width).floor()).unwrap() as i64
    }

    /// Computes the logical grid cell containing `point`.
    pub fn key(&self, point: &Point3<Real>) -> Point3<i64> {
        Point3::from((point - self.origin).map(|e| Self::quantify(e, self.cell_width)))
    }

    pub fn cell_center(&self, cell: &Point3<i64>) -> Point3<Real> {
        self.origin + cell.coords.map(|x| Self::unquantify(x, self.cell_width))
    }

    /// The centres of `cell` and of the `N / 2` cells on each side of it, per axis.
    pub fn centers_around<const N: usize>(&self, cell: &Point3<i64>) -> [[Real; N]; 3] {
        std::array::from_fn(|axis| {
            std::array::from_fn(|t| {
                let c = cell[axis] + t as i64 - (N / 2) as i64;
                self.origin[axis] + Self::unquantify(c, self.cell_width)
            })
        })
    }
}
