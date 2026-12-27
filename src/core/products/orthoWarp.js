// What a GPU colouring pass (workers/gpu/orthoBlendGpu.js) takes of a depth map and of a
// block window, made on the CPU: the lens warp on a lattice, the matrices that take a
// window cell into the map's camera, and the GPU memory the pass needs. Pure.

/** Depth-map pixels between two nodes of the warp lattice. */
export const WARP_STEP = 8

/**
 * The warp from depth-map pixels to photo pixels (`map(u, v)` → { x, y }, core/sfm/
 * displayFrame.js makeSampleMap; null = identity) on a lattice with one node every `step`
 * pixels and one node past each edge of the `width` × `height` map. A pass reads it
 * bilinearly, so one kernel serves every lens model: a lens is smooth over a few pixels.
 * → { data (x, y per node, row by row), cols, rows, step }, or null where the warp has no
 * finite value on a node.
 */
export function warpLattice(map, width, height, step = WARP_STEP) {
  const cols = Math.ceil(width / step) + 3,
    rows = Math.ceil(height / step) + 3
  const data = new Float32Array(2 * cols * rows)
  for (let j = 0, k = 0; j < rows; j++)
    for (let i = 0; i < cols; i++, k += 2) {
      const u = (i - 1) * step,
        v = (j - 1) * step
      const q = map ? map(u, v) : { x: u, y: v }
      if (!Number.isFinite(q.x + q.y)) return null
      data[k] = q.x
      data[k + 1] = q.y
    }
  return { data, cols, rows, step }
}

/**
 * Per tile of window `win` (core/products/orthoWindow.js winTiles), the 3×4 matrix that
 * takes (c, r, z − zRef, 1), a window cell and its height, into map `m`'s camera: the
 * frame's affine, else the tile's own, composed with the map's pose. Composed here in
 * double precision, so that single precision is enough from the cell on.
 * → Float32Array, 12 per tile, row by row; null where a tile with a surface has no affine
 * (its cells take the exact frame, which only the CPU has).
 */
export function windowCameraRows(win, grid, gp, zRef, m) {
  const { lo, hi, cellAff } = win.tiles
  const { R, t } = m
  const { gsd, originX, originY } = grid
  const x0 = originX + (win.x0 + 0.5) * gsd,
    y0 = originY - (win.y0 + 0.5) * gsd
  const out = new Float32Array(12 * lo.length)
  for (let k = 0; k < lo.length; k++) {
    if (!(lo[k] <= hi[k])) continue
    const aff = gp.affine ?? cellAff?.[k]
    if (!aff) return null
    const { c0, P0, A } = aff
    const dx = x0 - c0[0],
      dy = y0 - c0[1],
      dz = zRef - c0[2]
    const P = [0, 1, 2].map((i) => P0[i] + A[3 * i] * dx + A[3 * i + 1] * dy + A[3 * i + 2] * dz)
    for (let i = 0; i < 3; i++) {
      const row = R[i]
      const along = (j) => row[0] * A[j] + row[1] * A[3 + j] + row[2] * A[6 + j]
      out.set(
        [along(0) * gsd, -along(1) * gsd, along(2), row[0] * P[0] + row[1] * P[1] + row[2] * P[2] + t[i]],
        12 * k + 4 * i,
      )
    }
  }
  return out
}

// Bytes a window cell takes in the GPU pass's buffers, its readbacks included
// (orthoBlendGpu.js), and what a photo, a depth map and their warp take beside them.
const GPU_BYTES_PER_CELL = 128
const GPU_VISIT_BYTES = 128 * 2 ** 20
// What all the workers of a run may take of the GPU for it. The GPU is the bottleneck of
// the colouring well before this, and a laptop's 8 GB holds it beside the browser.
export const ORTHO_GPU_BYTES = 3 * 2 ** 30
/** What one worker's upload and readback staging takes in RAM, about. */
export const ORTHO_GPU_STAGING_BYTES = 192 * 2 ** 20

/** GPU bytes one worker takes for blocks of `blockSize` cells a side with `halo` cells around. */
export const orthoGpuWorkerBytes = (blockSize, halo, align = 1) =>
  GPU_BYTES_PER_CELL * (blockSize + 2 * (halo + align)) ** 2 + GPU_VISIT_BYTES

/** The most workers of a run that may colour on the GPU. */
export const orthoGpuWorkers = (workerBytes) => Math.max(1, Math.floor(ORTHO_GPU_BYTES / workerBytes))
