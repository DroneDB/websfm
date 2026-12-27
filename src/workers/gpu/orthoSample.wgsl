// One depth map's colour for the cells of a box of a block window: the camera projection,
// the visibility test against the depth map, the lens warp and the bilinear sample of the
// photo's cut. The CPU twin is core/products/orthoMosaic.js (mapSight, sampleColour,
// blendFromMap) with orthoWindow.js sampleCut. The lens warp is read from a lattice
// (core/products/orthoWarp.js), so one kernel serves every lens model.
//   paint  the hard-seam base: the cell's own map, else its first-pass map as fallback
//   ring   a map's colour difference to the base around its cells, and its mask

struct Visit {
  box: vec4i,    // x0, y0, width, height
  window: vec4i, // width, the map's index, the ring (chamfer units), the index of `miss`
  map: vec4i,    // depth map width, height, photo width, height
  tiles: vec4i,  // window tiles a row, their offset x, y, the photo's tile count
  aux: vec4i,    // warp cols, rows, the offsets of the lookup table and of the box distances
  k: vec4f,      // fx, fy, cx, cy
  up: vec4f,     // the frame's up axis in the camera, the depth tolerance
  gain: vec4f,   // the map's R, G, B gains, 1 / the warp's node spacing
}
@group(0) @binding(0) var<uniform> u: Visit;
// Per window cell: the height over the block's reference.
@group(0) @binding(1) var<storage, read_write> heights: array<f32>;
// paint: the cell's label | its first-pass label << 16. ring: the map that coloured it.
@group(0) @binding(2) var<storage, read_write> ids: array<u32>;
// Per cell bit 0: coloured by its own map, bit 1: by its first-pass map, bit 2: it has a
// surface. After the cells, one word: 1 + the index of a map that read outside its cut.
@group(0) @binding(3) var<storage, read_write> state: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> base: array<vec4f>; // linear RGB
@group(0) @binding(5) var<storage, read_write> depthMap: array<f32>;
// The tiles' matrices (3 rows of 4 each), the sRGB table, the warp lattice, the box's distances.
@group(0) @binding(6) var<storage, read_write> aux: array<f32>;
// The photo's cut: its tile table, then packed RGB tiles of 32 × 32.
@group(0) @binding(7) var<storage, read_write> photo: array<u32>;
@group(0) @binding(8) var<storage, read_write> boxOut: array<vec4f>;

const NONE = 0xffffu;
const TILE_BYTES = 3072u;
const HOLE_REACH = 2; // orthoMosaic.js MOSAIC_HOLE_REACH

fn holeMatch(ui: i32, vi: i32, zc: f32, tol: f32) -> bool {
  let near = zc * (1.0 - tol);
  let mw = u.map.x;
  let mh = u.map.y;
  for (var rr = 1; rr <= HOLE_REACH; rr++) {
    var found = false;
    for (var dv = -rr; dv <= rr; dv++) {
      for (var du = -rr; du <= rr; du++) {
        if (max(abs(du), abs(dv)) != rr) { continue; }
        let uu = ui + du;
        let vv = vi + dv;
        if (uu < 0 || vv < 0 || uu >= mw || vv >= mh) { continue; }
        let sj = depthMap[vv * mw + uu];
        if (!(sj > 0.0)) { continue; }
        if (sj < near) { return false; }
        if (!found && abs(sj - zc) <= tol * zc) { found = true; }
      }
    }
    if (found) { return true; }
  }
  return false;
}

fn pixel(x: i32, y: i32) -> vec3f {
  let across = (u.map.z + 31) >> 5u;
  let t = bitcast<i32>(photo[(y >> 5u) * across + (x >> 5u)]);
  if (t < 0) {
    atomicMax(&state[u.window.w], u32(u.window.y) + 1u);
    return vec3f(0.0);
  }
  let at = u32(t) * TILE_BYTES + 3u * u32(((y & 31) << 5u) + (x & 31));
  let word = u32(u.tiles.w) + (at >> 2u);
  let shift = (at & 3u) * 8u;
  var v = photo[word] >> shift;
  if (shift > 8u) { v |= photo[word + 1u] << (32u - shift); }
  return vec3f(f32(v & 255u), f32((v >> 8u) & 255u), f32((v >> 16u) & 255u));
}

// colourGains.js srgbToLinear.
fn toLinear(v: f32) -> f32 {
  if (!(v > 0.0)) { return 0.0; }
  if (v >= 255.0) { return 1.0; }
  let at = u32(u.aux.z) + u32(v);
  return aux[at] + (aux[at + 1u] - aux[at]) * fract(v);
}

fn lensWarp(um: f32, vm: f32) -> vec2f {
  let cols = u.aux.x;
  let gx = clamp(um * u.gain.w + 1.0, 0.0, f32(cols) - 1.001);
  let gy = clamp(vm * u.gain.w + 1.0, 0.0, f32(u.aux.y) - 1.001);
  let ix = i32(gx);
  let iy = i32(gy);
  let fx = gx - f32(ix);
  let fy = gy - f32(iy);
  // the lattice follows the table of 256 entries
  let a = u32(u.aux.z) + 256u + u32(2 * (iy * cols + ix));
  let b = a + u32(2 * cols);
  let left = mix(vec2f(aux[a], aux[a + 1u]), vec2f(aux[b], aux[b + 1u]), fy);
  let right = mix(vec2f(aux[a + 2u], aux[a + 3u]), vec2f(aux[b + 2u], aux[b + 3u]), fy);
  return mix(left, right, fx);
}

// The map's colour of window cell (c, r) in linear light, its gains applied, with w = 1;
// w = 0 where the map does not see the cell.
fn seen(c: i32, r: i32) -> vec4f {
  let none = vec4f(0.0);
  let tile = u32(((r + u.tiles.z) >> 6u) * u.tiles.x + ((c + u.tiles.y) >> 6u)) * 12u;
  let h = vec4f(f32(c), f32(r), heights[r * u.window.x + c], 1.0);
  let cam = vec3f(
    dot(vec4f(aux[tile], aux[tile + 1u], aux[tile + 2u], aux[tile + 3u]), h),
    dot(vec4f(aux[tile + 4u], aux[tile + 5u], aux[tile + 6u], aux[tile + 7u]), h),
    dot(vec4f(aux[tile + 8u], aux[tile + 9u], aux[tile + 10u], aux[tile + 11u]), h),
  );
  let zc = cam.z;
  if (!(zc > 1e-9)) { return none; }
  let um = u.k.x * (cam.x / zc) + u.k.z;
  let vm = u.k.y * (cam.y / zc) + u.k.w;
  let ui = i32(floor(um + 0.5));
  let vi = i32(floor(vm + 0.5));
  if (ui < 0 || vi < 0 || ui >= u.map.x || vi >= u.map.y) { return none; }
  let stored = depthMap[vi * u.map.x + ui];
  let tol = u.up.w;
  if (stored > 0.0) {
    if (abs(stored - zc) > tol * zc) { return none; }
  } else if (!holeMatch(ui, vi, zc, tol)) {
    return none;
  }
  // seen from above the surface: the ray to the camera leans less than 90° from up
  if (!(-dot(u.up.xyz, cam) / length(cam) > 1e-3)) { return none; }
  let q = lensWarp(um, vm);
  let pw = u.map.z;
  let ph = u.map.w;
  if (!(q.x >= -0.5 && q.y >= -0.5 && q.x <= f32(pw) - 0.5 && q.y <= f32(ph) - 0.5)) { return none; }
  let x0 = clamp(i32(floor(q.x)), 0, pw - 1);
  let y0 = clamp(i32(floor(q.y)), 0, ph - 1);
  let x1 = min(pw - 1, x0 + 1);
  let y1 = min(ph - 1, y0 + 1);
  let fx = q.x - f32(x0);
  let top = mix(pixel(x0, y0), pixel(x1, y0), fx);
  let bottom = mix(pixel(x0, y1), pixel(x1, y1), fx);
  let px = mix(top, bottom, q.y - f32(y0));
  return vec4f(u.gain.r * toLinear(px.x), u.gain.g * toLinear(px.y), u.gain.b * toLinear(px.z), 1.0);
}

@compute @workgroup_size(8, 8)
fn paint(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= u.box.z || i32(id.y) >= u.box.w) { return; }
  let c = u.box.x + i32(id.x);
  let r = u.box.y + i32(id.y);
  let i = r * u.window.x + c;
  let mi = u32(u.window.y);
  let both = ids[i];
  let own = (both & 0xffffu) == mi;
  let fallback = !own && (both >> 16u) == mi;
  let bits = atomicLoad(&state[i]);
  if ((!own && !fallback) || (bits & 4u) == 0u) { return; }
  let s = seen(c, r);
  if (s.w == 0.0) { return; }
  // The own colour stands, whichever of the two maps comes first.
  if (own || (bits & 1u) == 0u) { base[i] = s; }
  atomicStore(&state[i], bits | select(2u, 1u, own));
}

@compute @workgroup_size(8, 8)
fn ring(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= u.box.z || i32(id.y) >= u.box.w) { return; }
  let c = u.box.x + i32(id.x);
  let r = u.box.y + i32(id.y);
  let i = r * u.window.x + c;
  let q = i32(id.y) * u.box.z + i32(id.x);
  let eff = ids[i];
  var out = vec4f(0.0, 0.0, 0.0, select(0.0, 1.0, eff == u32(u.window.y)));
  let dist = u32(aux[u32(u.aux.w + q)]);
  if (dist != 0u && dist <= u32(u.window.z) && eff != NONE) {
    let s = seen(c, r);
    if (s.w != 0.0) { out = vec4f(s.rgb - base[i].rgb, out.w); }
  }
  boxOut[q] = out;
}
