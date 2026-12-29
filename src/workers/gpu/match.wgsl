// Brute-force descriptor nearest neighbours (WebGPU backend of crates/matching
// `match_descriptors`). Computes ONLY the per-row (A→B) and per-column (B→A) top-2
// in s-space from one pass over the dot matrix A·Bᵀ; the ratio test and the mutual
// filter run in JS (core/features/nnSelect.js `selectMatches`), so the decision rule
// has a single implementation shared with the tests. The Na×Nb matrix is never
// materialised — only 16-byte top-2 records leave the GPU.
//
//   s_row(i,j) = ‖b_j‖² − 2·a_i·b_j     (query a_i, the crate's A→B scan)
//   s_col(i,j) = ‖a_i‖² − 2·a_i·b_j     (query b_j, the B→A scan)
//
// The element type is not in this file: matchGpu.js `matchShaderSource` puts its part in
// front, which defines `Dot` (a dot product's type), `Score` (s), `SENT` (the largest
// Score), `dot16` (16 elements of two vec4<u32>) and `score`. A row is `rowVecs`
// vec4<u32>: four floats each (learned and float descriptors), or sixteen bytes each
// (stored SIFT), where everything is an integer and s·2⁻¹⁸ is the float kernel's s
// exactly (core/features/siftDescriptors.js).
//
// Ties: every reduction uses `merge`, i.e. (s, idx) lexicographic for the best and
// the multiset second-smallest for s2 — identical to the crate's ascending strict-`<`
// scan whatever order partial results combine in (pinned by nnSelect.test.js).
//
// Records are vec4<u32> = (best index, bits(s1), bits(s2), the call). The last says which
// call computed the record: a dispatch that the driver cancelled leaves what the buffer held
// before, and nothing else tells (matchGpu.js). Scores are bitcast
// INTO u32, never an index to f32: a small index bitcast to f32 is a denormal, and a
// driver may flush denormals to zero on a float load/store.
//
// Pass 1 `nn2Tile`: one workgroup owns TA=64 A rows and streams all of B in TB=64
// column tiles; 16×16 threads, each a 4×4 micro-tile (rows ty+16r, cols tx+16c),
// k streamed through workgroup memory 4 vec4 at a time. Per tile it folds the
// row candidates into a running per-row top-2 (kept in registers of threads 0..63)
// and writes one column partial per (row block, column) — each slot is written by
// exactly one workgroup, so no atomics. Pass 2 `colReduce` folds the partials of
// this dispatch's row blocks into the running per-column result.

struct Params {
  nA: u32,
  nB: u32,
  rowVecs: u32,    // vec4<u32> per descriptor row; a multiple of KV
  rowBlock0: u32,  // first TA-row block of this dispatch
  nBlocks: u32,    // row blocks in this dispatch (pass 2 folds this many partials)
  doCols: u32,     // 1 ⇒ also produce the column top-2 (cross-check)
  firstChunk: u32, // pass 2: 1 ⇒ colOut holds no earlier result yet
  call: u32,       // the number of this call, never 0
};

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> A: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> B: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> normA: array<u32>;   // ‖a‖², in score()'s form
@group(0) @binding(4) var<storage, read> normB: array<u32>;
@group(0) @binding(5) var<storage, read_write> rowOut: array<vec4<u32>>;  // [nA]
@group(0) @binding(6) var<storage, read_write> colPart: array<vec4<u32>>; // [nBlocks × nB]
@group(0) @binding(7) var<storage, read_write> colOut: array<vec4<u32>>;  // [nB]

const TA: u32 = 64u;
const TB: u32 = 64u;
const KV: u32 = 4u;            // vec4s of a row per k-chunk
const NONE: u32 = 0xffffffffu; // "no candidate" index — loses every tie

// 16 KiB, the WebGPU default maxComputeWorkgroupStorageSize. Two lives:
// dot phase — [0,256) A tile, [256,512) B tile (64 rows × 4 vec4 each);
// reduce phase — [0,1024) one candidate record per (row|col, thread lane).
var<workgroup> sh: array<vec4<u32>, 1024>;

struct T2 { b: u32, s1: Score, s2: Score };

fn merge(x: T2, y: T2) -> T2 {
  let yWins = y.s1 < x.s1 || (y.s1 == x.s1 && y.b < x.b);
  return T2(select(x.b, y.b, yWins), min(x.s1, y.s1), min(min(x.s2, y.s2), max(x.s1, y.s1)));
}

fn pack(t: T2) -> vec4<u32> {
  return vec4<u32>(t.b, bitcast<u32>(t.s1), bitcast<u32>(t.s2), 0u);
}

// A result for the page, with the call that computed it.
fn proven(t: T2, call: u32) -> vec4<u32> {
  return vec4<u32>(pack(t).xyz, call);
}

fn unpack(v: vec4<u32>) -> T2 {
  return T2(v.x, bitcast<Score>(v.y), bitcast<Score>(v.z));
}

// One thread's candidates for one row: its micro-tile row `acc` (columns col0 + 16c),
// folded in column order as the 4×4 loop did.
fn rowTop2(acc: vec4<Dot>, col0: u32) -> T2 {
  var c2 = T2(NONE, SENT, SENT);
  for (var c = 0u; c < 4u; c++) {
    let col = col0 + 16u * c;
    if (col < P.nB) { c2 = merge(c2, T2(col, score(normB[col], acc[c]), SENT)); }
  }
  return c2;
}

// One thread's candidates for one column: its 4 dot products with rows row0 + 16r.
fn colTop2(d0: Dot, d1: Dot, d2: Dot, d3: Dot, row0: u32) -> T2 {
  var c2 = T2(NONE, SENT, SENT);
  let d = vec4<Dot>(d0, d1, d2, d3);
  for (var r = 0u; r < 4u; r++) {
    let row = row0 + 16u * r;
    if (row < P.nA) { c2 = merge(c2, T2(row, score(normA[row], d[r]), SENT)); }
  }
  return c2;
}

@compute @workgroup_size(16, 16)
fn nn2Tile(@builtin(local_invocation_id) lid: vec3<u32>,
           @builtin(workgroup_id) wid: vec3<u32>) {
  let tx = lid.x;
  let ty = lid.y;
  let t = ty * 16u + tx;
  let localBlock = wid.x;
  let rowBase = (P.rowBlock0 + localBlock) * TA;
  let rowVecs = P.rowVecs;

  // Running row top-2; meaningful only in threads t < TA (row rowBase + t).
  var run = T2(NONE, SENT, SENT);

  // Cooperative-load coordinates: 256 threads ↔ 64 rows × KV vec4.
  let lr = t / KV;
  let lk = t % KV;

  let nTilesB = (P.nB + TB - 1u) / TB;
  for (var tb = 0u; tb < nTilesB; tb++) {
    let colBase = tb * TB;
    // Micro-tile row r is the vec4 accR (component c = column tx + 16c), in named
    // registers, not local arrays: Firefox's compiler (naga) keeps a `var` array indexed
    // by a loop counter in bounds-checked function memory, which ran this kernel ~6×
    // slower than Chrome on the same GPU. Zeroed explicitly per B tile: Chrome's Vulkan
    // path on NVIDIA (Linux, 2026-10) once initialised a per-tile array a single time,
    // so later tiles kept the earlier tiles' dot products (0 matches past 64 columns).
    var acc0 = vec4<Dot>();
    var acc1 = vec4<Dot>();
    var acc2 = vec4<Dot>();
    var acc3 = vec4<Dot>();

    for (var k0 = 0u; k0 < rowVecs; k0 += KV) {
      let ar = rowBase + lr;
      var av = vec4<u32>();
      if (ar < P.nA) { av = A[ar * rowVecs + k0 + lk]; }
      sh[t] = av;
      let bc = colBase + lr;
      var bv = vec4<u32>();
      if (bc < P.nB) { bv = B[bc * rowVecs + k0 + lk]; }
      sh[256u + t] = bv;
      workgroupBarrier();

      for (var kk = 0u; kk < KV; kk++) {
        let a0 = sh[ty * KV + kk];
        let a1 = sh[(ty + 16u) * KV + kk];
        let a2 = sh[(ty + 32u) * KV + kk];
        let a3 = sh[(ty + 48u) * KV + kk];
        let b0 = sh[256u + tx * KV + kk];
        let b1 = sh[256u + (tx + 16u) * KV + kk];
        let b2 = sh[256u + (tx + 32u) * KV + kk];
        let b3 = sh[256u + (tx + 48u) * KV + kk];
        acc0 += vec4<Dot>(dot16(a0, b0), dot16(a0, b1), dot16(a0, b2), dot16(a0, b3));
        acc1 += vec4<Dot>(dot16(a1, b0), dot16(a1, b1), dot16(a1, b2), dot16(a1, b3));
        acc2 += vec4<Dot>(dot16(a2, b0), dot16(a2, b1), dot16(a2, b2), dot16(a2, b3));
        acc3 += vec4<Dot>(dot16(a3, b0), dot16(a3, b1), dot16(a3, b2), dot16(a3, b3));
      }
      workgroupBarrier();
    }

    // ── Rows: each thread reduces its 4 columns per row, lane tx → scratch ──
    sh[ty * 16u + tx] = pack(rowTop2(acc0, colBase + tx));
    sh[(ty + 16u) * 16u + tx] = pack(rowTop2(acc1, colBase + tx));
    sh[(ty + 32u) * 16u + tx] = pack(rowTop2(acc2, colBase + tx));
    sh[(ty + 48u) * 16u + tx] = pack(rowTop2(acc3, colBase + tx));
    workgroupBarrier();
    if (t < TA) {
      for (var k = 0u; k < 16u; k++) { run = merge(run, unpack(sh[t * 16u + k])); }
    }
    workgroupBarrier();

    // ── Columns: each thread reduces its 4 rows per column, lane ty → scratch ──
    if (P.doCols == 1u) {
      let row0 = rowBase + ty;
      sh[tx * 16u + ty] = pack(colTop2(acc0.x, acc1.x, acc2.x, acc3.x, row0));
      sh[(tx + 16u) * 16u + ty] = pack(colTop2(acc0.y, acc1.y, acc2.y, acc3.y, row0));
      sh[(tx + 32u) * 16u + ty] = pack(colTop2(acc0.z, acc1.z, acc2.z, acc3.z, row0));
      sh[(tx + 48u) * 16u + ty] = pack(colTop2(acc0.w, acc1.w, acc2.w, acc3.w, row0));
      workgroupBarrier();
      if (t < TB) {
        var cr = T2(NONE, SENT, SENT);
        for (var k = 0u; k < 16u; k++) { cr = merge(cr, unpack(sh[t * 16u + k])); }
        let col = colBase + t;
        if (col < P.nB) { colPart[localBlock * P.nB + col] = proven(cr, P.call); }
      }
      workgroupBarrier();
    }
  }

  if (t < TA) {
    let row = rowBase + t;
    if (row < P.nA) { rowOut[row] = proven(run, P.call); }
  }
}

@compute @workgroup_size(64)
fn colReduce(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= P.nB) { return; }
  var cr = T2(NONE, SENT, SENT);
  // Of this call only when everything it folds is.
  var own = true;
  if (P.firstChunk == 0u) {
    let before = colOut[j];
    cr = unpack(before);
    own = before.w == P.call;
  }
  for (var k = 0u; k < P.nBlocks; k++) {
    let part = colPart[k * P.nB + j];
    cr = merge(cr, unpack(part));
    own = own && part.w == P.call;
  }
  colOut[j] = proven(cr, select(0u, P.call, own));
}
