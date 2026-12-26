// The model as the renderer sees it: triangles in ENU under a BVH, on shared memory.

import { buildBvh, shared } from './bvh.mjs'

/**
 * @param {ReturnType<import('./model.mjs').readObj>} model
 * @param {{ offset: {e: number, n: number}, floorZ?: number }} opts  `offset` is added to
 *   the model's x and y to give UTM; z is the height. A triangle wholly below `floorZ` is
 *   no part of the surface and is left out.
 */
export function makeScene(model, frame, { offset, floorZ = -Infinity }) {
  const { vertices, faces, uvs, facePage } = model
  const count = vertices.length / 3
  const enu = new Float64Array(count * 3)
  const used = new Uint8Array(count)
  const kept = []
  for (let f = 0; f < faces.length / 3; f++) {
    if ([0, 1, 2].every((c) => vertices[faces[f * 3 + c] * 3 + 2] < floorZ)) continue
    kept.push(f)
    for (let c = 0; c < 3; c++) used[faces[f * 3 + c]] = 1
  }
  for (let i = 0; i < count; i++)
    if (used[i])
      enu.set(frame.utmToEnu(offset.e + vertices[i * 3], offset.n + vertices[i * 3 + 1], vertices[i * 3 + 2]), i * 3)

  const corners = new Float64Array(kept.length * 9)
  kept.forEach((f, t) => {
    for (let c = 0; c < 3; c++) {
      const v = faces[f * 3 + c]
      corners.set(enu.subarray(v * 3, v * 3 + 3), t * 9 + c * 3)
    }
  })
  const bvh = buildBvh(corners)
  const uv = shared(Float32Array, kept.length * 6)
  const page = shared(Uint16Array, kept.length)
  // The box of each triangle in the model's x, y: which of them a raster rectangle needs.
  const box = new Float64Array(kept.length * 4)
  bvh.order.forEach((t, i) => {
    const f = kept[t]
    uv.set(uvs.subarray(f * 6, f * 6 + 6), i * 6)
    page[i] = facePage[f]
    const x = [0, 1, 2].map((c) => offset.e + vertices[faces[f * 3 + c] * 3])
    const y = [0, 1, 2].map((c) => offset.n + vertices[faces[f * 3 + c] * 3 + 1])
    box.set([Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)], i * 4)
  })
  return { tri: bvh.tri, bounds: bvh.bounds, links: bvh.links, uv, page, box, corners, enu, used, faces, kept }
}

// The ideal-ray extents of a lens: its undistorted border, a little wider.
function rayExtents(lens, idealRay) {
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  const add = (u, v) => {
    const [x, y] = idealRay(lens, u, v)
    box[0] = Math.min(box[0], x)
    box[1] = Math.min(box[1], y)
    box[2] = Math.max(box[2], x)
    box[3] = Math.max(box[3], y)
  }
  const steps = 64
  for (let i = 0; i <= steps; i++) {
    const u = -0.5 + (lens.width * i) / steps,
      v = -0.5 + (lens.height * i) / steps
    add(u, -0.5)
    add(u, lens.height - 0.5)
    add(-0.5, v)
    add(lens.width - 0.5, v)
  }
  const margin = 0.02
  return [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin]
}

/**
 * Which triangles some camera or the raster rectangle can reach: 1 for every triangle not
 * wholly outside one side of a camera's frustum, or over the rectangle. More than is seen
 * (hidden triangles count), never less.
 */
export function trianglesInView(scene, cameras, lens, rect, idealRay) {
  const n = scene.page.length
  const wanted = new Uint8Array(n)
  const [x0, y0, x1, y1] = rayExtents(lens, idealRay)
  const { tri } = scene
  const p = new Float64Array(9)
  const sides = [
    (k) => p[k + 2] <= 0,
    (k) => p[k] < x0 * p[k + 2],
    (k) => p[k] > x1 * p[k + 2],
    (k) => p[k + 1] < y0 * p[k + 2],
    (k) => p[k + 1] > y1 * p[k + 2],
  ]
  const outside = (side) => side(0) && side(3) && side(6)
  for (const { R, C } of cameras) {
    for (let i = 0; i < n; i++) {
      if (wanted[i]) continue
      for (let c = 0; c < 3; c++) {
        const k = i * 9
        const dx = tri[k] + (c ? tri[k + c * 3] : 0) - C[0],
          dy = tri[k + 1] + (c ? tri[k + c * 3 + 1] : 0) - C[1],
          dz = tri[k + 2] + (c ? tri[k + c * 3 + 2] : 0) - C[2]
        for (let a = 0; a < 3; a++) p[c * 3 + a] = R[a][0] * dx + R[a][1] * dy + R[a][2] * dz
      }
      if (!sides.some(outside)) wanted[i] = 1
    }
  }
  if (rect) {
    const { box } = scene
    for (let i = 0; i < n; i++)
      if (box[i * 4] <= rect.e1 && box[i * 4 + 2] >= rect.e0 && box[i * 4 + 1] <= rect.n1 && box[i * 4 + 3] >= rect.n0)
        wanted[i] = 1
  }
  return wanted
}
