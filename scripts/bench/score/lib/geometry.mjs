// Small 3 × 3 pieces the scorers share.

import { det3, mul3, transpose3 } from '../../../../src/core/mat3.js'
import { solveLinear } from '../../../../src/core/linearSolve.js'

export { mul3, transpose3 }

/** The angle of the rotation that takes A to B, degrees. */
export function rotationAngle(A, B) {
  let trace = 0
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) trace += A[i][j] * B[i][j]
  // The chord between the two matrices: acos loses the small angles.
  let chord = 0
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) chord += (A[i][j] - B[i][j]) ** 2
  return trace > 0
    ? (2 * Math.asin(Math.min(1, Math.sqrt(chord / 8))) * 180) / Math.PI
    : (Math.acos(Math.max(-1, (trace - 1) / 2)) * 180) / Math.PI
}

/** The rotation nearest to a matrix close to a scaled rotation. */
export function nearestRotation(M) {
  const scale = Math.cbrt(det3(M))
  let Q = M.map((row) => row.map((v) => v / scale))
  for (let it = 0; it < 20; it++) {
    const d = det3(Q)
    const inverseTransposed = [0, 1, 2].map((i) =>
      [0, 1, 2].map(
        (j) =>
          (Q[(i + 1) % 3][(j + 1) % 3] * Q[(i + 2) % 3][(j + 2) % 3] -
            Q[(i + 1) % 3][(j + 2) % 3] * Q[(i + 2) % 3][(j + 1) % 3]) /
          d,
      ),
    )
    Q = Q.map((row, i) => row.map((v, j) => (v + inverseTransposed[i][j]) / 2))
  }
  return Q
}

/** Least squares: the coefficients of the columns of `rows` that best give `values`, or null. */
export function leastSquares(rows, values) {
  const n = rows[0].length
  const A = Array.from({ length: n }, () => new Array(n).fill(0)),
    b = new Array(n).fill(0)
  rows.forEach((row, k) => {
    for (let i = 0; i < n; i++) {
      b[i] += row[i] * values[k]
      for (let j = 0; j < n; j++) A[i][j] += row[i] * row[j]
    }
  })
  return solveLinear(A, b)
}
