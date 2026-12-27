// The multiband blend's pyramids (core/products/multiband.js is the CPU twin, with the
// reasoning). `Cell` is declared in front of this text: vec4f for a photo's box (its three
// colour differences and its mask) and the colour accumulators, f32 for the validity.
//   reduceX, reduceY  REDUCE, the 5-tap kernel, zero outside
//   expandX, expandY  EXPAND as a weighted sum (always used as a ratio of two)

struct Level {
  a: vec4i,
  b: vec4i,
}
@group(0) @binding(0) var<uniform> u: Level;
@group(0) @binding(1) var<storage, read_write> src: array<Cell>;
@group(0) @binding(2) var<storage, read_write> dst: array<Cell>;

const W0 = 0.0625;
const W1 = 0.25;
const W2 = 0.375;

// a: width, height, source offset, destination offset
@compute @workgroup_size(8, 8)
fn reduceX(@builtin(global_invocation_id) id: vec3u) {
  let w = u.a.x;
  let w2 = (w + 1) >> 1u;
  let m = i32(id.x);
  let r = i32(id.y);
  if (m >= w2 || r >= u.a.y) { return; }
  let c = 2 * m;
  let row = u.a.z + r * w;
  var s = W2 * src[row + c];
  if (c >= 1) { s += W1 * src[row + c - 1]; }
  if (c >= 2) { s += W0 * src[row + c - 2]; }
  if (c + 1 < w) { s += W1 * src[row + c + 1]; }
  if (c + 2 < w) { s += W0 * src[row + c + 2]; }
  dst[u.a.w + r * w2 + m] = s;
}

@compute @workgroup_size(8, 8)
fn reduceY(@builtin(global_invocation_id) id: vec3u) {
  let w2 = (u.a.x + 1) >> 1u;
  let h = u.a.y;
  let c = i32(id.x);
  let m = i32(id.y);
  if (c >= w2 || m >= (h + 1) >> 1u) { return; }
  let r = 2 * m;
  let t = u.a.z + r * w2 + c;
  var s = W2 * src[t];
  if (r >= 1) { s += W1 * src[t - w2]; }
  if (r >= 2) { s += W0 * src[t - 2 * w2]; }
  if (r + 1 < h) { s += W1 * src[t + w2]; }
  if (r + 2 < h) { s += W0 * src[t + 2 * w2]; }
  dst[u.a.w + m * w2 + c] = s;
}

// a: source width, height, destination width, height; b: source, destination offset
@compute @workgroup_size(8, 8)
fn expandX(@builtin(global_invocation_id) id: vec3u) {
  let sw = u.a.x;
  let dw = u.a.z;
  let i = i32(id.x);
  let r = i32(id.y);
  if (i >= dw || r >= u.a.y) { return; }
  let m = i >> 1u;
  let at = u.b.x + r * sw + m;
  var s: Cell;
  if ((i & 1) == 0) {
    s = W2 * src[at];
    if (m >= 1) { s += W0 * src[at - 1]; }
    if (m + 1 < sw) { s += W0 * src[at + 1]; }
  } else {
    s = W1 * src[at];
    if (m + 1 < sw) { s += W1 * src[at + 1]; }
  }
  dst[u.b.y + r * dw + i] = s;
}

@compute @workgroup_size(8, 8)
fn expandY(@builtin(global_invocation_id) id: vec3u) {
  let sh = u.a.y;
  let dw = u.a.z;
  let c = i32(id.x);
  let i = i32(id.y);
  if (c >= dw || i >= u.a.w) { return; }
  let m = i >> 1u;
  let t = u.b.x + m * dw + c;
  var s: Cell;
  if ((i & 1) == 1) {
    s = W1 * src[t];
    if (m + 1 < sh) { s += W1 * src[t + dw]; }
  } else {
    s = W2 * src[t];
    if (m >= 1) { s += W0 * src[t - dw]; }
    if (m + 1 < sh) { s += W0 * src[t + dw]; }
  }
  dst[u.b.y + i * dw + c] = s;
}

@group(0) @binding(1) var<storage, read_write> boxed: array<vec4f>;    // a photo's box pyramid
@group(0) @binding(2) var<storage, read_write> expanded: array<vec4f>; // one level, expanded
@group(0) @binding(3) var<storage, read_write> valid: array<f32>;      // V
@group(0) @binding(4) var<storage, read_write> validUp: array<f32>;    // EV
@group(0) @binding(5) var<storage, read_write> acc: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> base: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> rgba: array<u32>;
@group(0) @binding(8) var<storage, read_write> ids: array<u32>;        // the map per cell

// a: width, height
@compute @workgroup_size(8, 8)
fn validity(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= u.a.x || i32(id.y) >= u.a.y) { return; }
  let i = i32(id.y) * u.a.x + i32(id.x);
  valid[i] = select(1.0, 0.0, ids[i] == 0xffffu);
}

// One level of a photo's correction, mask · (colour / V − its expansion / EV), into the
// window. a: width, height, box offset, window offset; b: window level width, the box's
// place x, y at this level, whether a coarser level exists
@compute @workgroup_size(8, 8)
fn accumulate(@builtin(global_invocation_id) id: vec3u) {
  let c = i32(id.x);
  let r = i32(id.y);
  if (c >= u.a.x || r >= u.a.y) { return; }
  let bi = r * u.a.x + c;
  let n = boxed[u.a.z + bi];
  if (n.w == 0.0) { return; }
  let wi = u.a.w + (u.b.z + r) * u.b.x + u.b.y + c;
  let v = valid[wi];
  if (!(v > 0.0)) { return; }
  var band = n.xyz / v;
  if (u.b.w != 0) {
    let ev = validUp[wi];
    if (ev > 0.0) { band -= expanded[bi].xyz / ev; }
  }
  acc[wi] += vec4f(n.w * band, 0.0);
}

// a: width, height, offset: the level times its validity, before it is expanded
@compute @workgroup_size(8, 8)
fn scaleByValidity(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= u.a.x || i32(id.y) >= u.a.y) { return; }
  let i = i32(id.y) * u.a.x + i32(id.x);
  expanded[i] = acc[u.a.z + i] * valid[u.a.z + i];
}

// corr_k = acc_k / V_k + E(corr_{k+1} · V_{k+1}) / EV_k. a: width, height, offset, whether
// a coarser level exists
@compute @workgroup_size(8, 8)
fn collapse(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= u.a.x || i32(id.y) >= u.a.y) { return; }
  let i = i32(id.y) * u.a.x + i32(id.x);
  let at = u.a.z + i;
  let v = valid[at];
  var out = vec4f(0.0);
  if (v > 0.0) {
    out = acc[at] / v;
    if (u.a.w != 0) {
      let ev = validUp[at];
      if (ev > 0.0) { out += expanded[i] / ev; }
    }
  }
  acc[at] = out;
}

// colourGains.js linearToSrgb.
fn srgb(l: f32) -> u32 {
  let x = clamp(l, 0.0, 1.0);
  let s = select(1.055 * pow(x, 1.0 / 2.4) - 0.055, 12.92 * x, x <= 0.0031308);
  return u32(floor(255.0 * s + 0.5));
}

// The blended window as RGBA bytes. a: width, height
@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= u.a.x || i32(id.y) >= u.a.y) { return; }
  let i = i32(id.y) * u.a.x + i32(id.x);
  if (!(valid[i] > 0.0)) {
    rgba[i] = 0u;
    return;
  }
  let v = base[i].rgb + acc[i].rgb;
  rgba[i] = srgb(v.x) | (srgb(v.y) << 8u) | (srgb(v.z) << 16u) | 0xff000000u;
}
