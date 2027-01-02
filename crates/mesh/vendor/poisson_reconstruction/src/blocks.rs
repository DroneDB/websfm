//! A sparse lattice of values, kept in blocks of 4 × 4 × 4 cells behind a hash map.
//! (Vendored patch.)
//!
//! Every hot loop of the solve reads the cells around a cell: 27 of them, or 125. A map
//! keyed by the cell hashed and probed for each one. Here the at most eight blocks that
//! such a neighbourhood lies in are found once ([`Cursor`]) and read as often as needed,
//! and stay found for the neighbourhoods next to it.

use crate::fast_hash::FastMap;
use crate::par;
use na::Point3;

/// The cells of a block.
pub const CELLS: usize = 64;
// Bits of a block's coordinate in its key: ±2^20 blocks, octrees of 21 levels and more.
const BITS: u32 = 21;
// No block has this key: a key has 63 bits.
const NO_BLOCK: u64 = u64::MAX;

/// The key of the block of `cell`, and the cell's place in it.
#[inline]
pub fn split(cell: &Point3<i64>) -> (u64, usize) {
    let of = |c: i64| (c >> 2) as u64 & ((1 << BITS) - 1);
    let key = of(cell.x) << (2 * BITS) | of(cell.y) << BITS | of(cell.z);
    (key, ((cell.x & 3) << 4 | (cell.y & 3) << 2 | (cell.z & 3)) as usize)
}

/// The first cell of the block of `key`.
fn first_cell(key: u64) -> Point3<i64> {
    // A coordinate's bits, with its sign restored, times the cells of a block.
    let at = |shift: u32| ((key >> shift << (64 - BITS)) as i64 >> (64 - BITS)) * 4;
    Point3::new(at(2 * BITS), at(BITS), at(0))
}

/// The place a block is remembered in: by the low bit of each of its coordinates, so the
/// eight blocks around a corner have a place each.
#[inline]
fn slot(key: u64) -> usize {
    ((key & 1) | (key >> (BITS - 1) & 2) | (key >> (2 * BITS - 2) & 4)) as usize
}

/// A value for every cell of the lattice, `empty` where none was set.
#[derive(Clone)]
pub struct Blocks<T: Copy> {
    of_key: FastMap<u64, u32>,
    blocks: Vec<Box<[T; CELLS]>>,
    keys: Vec<u64>,
    empty: T,
}

impl<T: Copy> Blocks<T> {
    pub fn new(empty: T) -> Self {
        Self { of_key: FastMap::default(), blocks: Vec::new(), keys: Vec::new(), empty }
    }

    /// `f(first cell, values)` for every block, side by side on a pool.
    pub fn fill(&mut self, f: impl Fn(Point3<i64>, &mut [T; CELLS]) + Sync)
    where
        T: Send,
    {
        let keys = &self.keys;
        par::for_each_mut(&mut self.blocks, |i, values| f(first_cell(keys[i]), values));
    }

    pub fn cursor(&self) -> Cursor<'_, T> {
        Cursor { of: self, keys: [NO_BLOCK; 8], found: [None; 8] }
    }

    pub fn writer(&mut self) -> Writer<'_, T> {
        Writer { of: self, keys: [NO_BLOCK; 8], found: [0; 8] }
    }
}

/// Reads of cells that lie close together.
pub struct Cursor<'a, T: Copy> {
    of: &'a Blocks<T>,
    keys: [u64; 8],
    found: [Option<&'a [T; CELLS]>; 8],
}

impl<'a, T: Copy> Cursor<'a, T> {
    #[inline]
    pub fn get(&mut self, cell: &Point3<i64>) -> T {
        let (key, at) = split(cell);
        self.block(key).map_or(self.of.empty, |block| block[at])
    }

    #[inline]
    fn block(&mut self, key: u64) -> Option<&'a [T; CELLS]> {
        let slot = slot(key);
        if self.keys[slot] != key {
            self.keys[slot] = key;
            self.found[slot] = self.of.of_key.get(&key).map(|&i| &*self.of.blocks[i as usize]);
        }
        self.found[slot]
    }
}

impl<T: Copy> Cursor<'_, T> {
    /// `f(i, j, k, value)` for the cells `first + (i, j, k)` of a cube of `N` cells a side,
    /// `k` fastest. At most 5 cells: such a side lies in two blocks at most.
    #[inline]
    pub fn cube<const N: usize>(&mut self, first: &Point3<i64>, mut f: impl FnMut(usize, usize, usize, T)) {
        const { assert!(N <= 5) };
        let (low, _) = split(first);
        // Per axis and cell of the side: whether it is in the second block, and its part
        // of the place in the block.
        let axis = |from: i64, shift: u32| -> [(usize, usize); N] {
            std::array::from_fn(|t| {
                let c = from + t as i64;
                (((c >> 2) - (from >> 2)) as usize, ((c & 3) << shift) as usize)
            })
        };
        let (x, y, z) = (axis(first.x, 4), axis(first.y, 2), axis(first.z, 0));
        let mut blocks = [None; 8];
        for (n, block) in blocks.iter_mut().enumerate() {
            let (hx, hy, hz) = (n >> 2, n >> 1 & 1, n & 1);
            if hx <= x[N - 1].0 && hy <= y[N - 1].0 && hz <= z[N - 1].0 {
                let add = |key: u64, shift: u32, half: usize| {
                    let mask = (1 << BITS) - 1;
                    let coordinate = ((key >> shift & mask) + half as u64) & mask;
                    key & !(mask << shift) | coordinate << shift
                };
                *block = self.block(add(add(add(low, 2 * BITS, hx), BITS, hy), 0, hz));
            }
        }
        for (i, &(hx, cx)) in x.iter().enumerate() {
            for (j, &(hy, cy)) in y.iter().enumerate() {
                for (k, &(hz, cz)) in z.iter().enumerate() {
                    let block = blocks[hx << 2 | hy << 1 | hz];
                    f(i, j, k, block.map_or(self.of.empty, |b| b[(cx | cy | cz) & (CELLS - 1)]));
                }
            }
        }
    }
}

/// Writes of cells that lie close together: a block is made when first written to.
pub struct Writer<'a, T: Copy> {
    of: &'a mut Blocks<T>,
    keys: [u64; 8],
    found: [u32; 8],
}

impl<T: Copy> Writer<'_, T> {
    /// The value of `cell`, to be changed.
    #[inline]
    pub fn at(&mut self, cell: &Point3<i64>) -> &mut T {
        let (key, at) = split(cell);
        &mut self.block(key)[at]
    }

    /// The block of `key`.
    #[inline]
    pub fn block(&mut self, key: u64) -> &mut [T; CELLS] {
        let slot = slot(key);
        if self.keys[slot] != key {
            self.keys[slot] = key;
            let Blocks { of_key, blocks, keys, empty } = &mut *self.of;
            self.found[slot] = *of_key.entry(key).or_insert_with(|| {
                blocks.push(Box::new([*empty; CELLS]));
                keys.push(key);
                (blocks.len() - 1) as u32
            });
        }
        &mut self.of.blocks[self.found[slot] as usize]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use na::vector;
    use std::collections::HashMap;

    // A cube's values and the order it gives them in, as a map keyed by the cell has them.
    fn check_cube<const N: usize>(cursor: &mut Cursor<'_, u32>, map: &HashMap<Point3<i64>, u32>, first: Point3<i64>) {
        let mut expected = Vec::new();
        for i in 0..N {
            for j in 0..N {
                for k in 0..N {
                    let cell = first + vector![i as i64, j as i64, k as i64];
                    expected.push((i, j, k, map.get(&cell).copied().unwrap_or(0)));
                }
            }
        }
        let mut read = Vec::new();
        cursor.cube::<N>(&first, |i, j, k, value| read.push((i, j, k, value)));
        assert_eq!(read, expected, "the cube of {N} from {first}");
    }

    #[test]
    fn reads_are_those_of_a_map_keyed_by_the_cell() {
        let mut blocks = Blocks::new(0u32);
        let mut map = HashMap::new();
        let mut writer = blocks.writer();
        // Few cells on both sides of zero: a third of the blocks they span hold one.
        let mut seed = 1u64;
        let mut coordinate = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            ((seed >> 33) % 24) as i64 - 12
        };
        for value in 1..=100 {
            let cell = Point3::new(coordinate(), coordinate(), coordinate());
            *writer.at(&cell) = value;
            map.insert(cell, value);
        }
        assert!(map.keys().any(|c| c.x < 0) && blocks.blocks.len() < 216, "no block is missing");

        // One cursor throughout, which remembers blocks from cube to cube. The cubes start
        // at each of the 64 places of a block, among the cells and far from all of them.
        let mut cursor = blocks.cursor();
        for corner in [-12, -4, 0, 4, 400, -400] {
            for at in 0..CELLS as i64 {
                let first = Point3::new(corner + at / 16, corner + at / 4 % 4, corner + at % 4);
                assert_eq!(cursor.get(&first), map.get(&first).copied().unwrap_or(0), "{first}");
                check_cube::<3>(&mut cursor, &map, first);
                check_cube::<5>(&mut cursor, &map, first);
            }
        }

        // A block's first cell, as the fill of its values is told it.
        blocks.fill(|first, values| {
            for (l, &value) in values.iter().enumerate() {
                let cell = first + vector![(l / 16) as i64, (l / 4 % 4) as i64, (l % 4) as i64];
                assert_eq!(value, map.get(&cell).copied().unwrap_or(0), "{cell}");
            }
        });
    }
}
