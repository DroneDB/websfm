import { describe, expect, it } from 'vitest'
import { makeTerrainMeshOps } from './terrainMesh.js'

// A frame turned against the model's axes: east is +y, north +z, up +x.
const frame = { origin: [10, 20, 30], east: [0, 1, 0], north: [0, 0, 1], up: [1, 0, 0], crs: 'local', unit: 'm' }
// A 9 × 9 DEM of 0.5 m cells: flat at 2 m, with a hole in one corner.
const dem = () => {
  const data = new Float32Array(81).fill(2)
  const mask = new Uint8Array(81).fill(1)
  mask[0] = 0
  return { width: 9, height: 9, gsd: 0.5, originX: -2, originY: 3, unit: 'm', frame, data, mask }
}
const settings = { terrainError: 1, maxTriangles: 1000, colorize: true }
const run = async (input) => (await makeTerrainMeshOps().terrainMesh([input], { emit: () => {} })).result.mesh

describe('terrainMesh', () => {
  it('puts the DEM cells in the model frame, facing up, coloured from the cloud', async () => {
    const cloud = { pos: Float32Array.of(12, 20, 30), col: Uint8Array.of(9, 8, 7) }
    const plane = dem()
    const mesh = await run({ dem: plane, cloud, spacing: 10, settings })
    expect(mesh.summary).toMatchObject({ method: 'terrain', factor: 1, cell: 0.5, askedError: 0.5, maxError: 0 })
    const vertex = (v) => [...mesh.pos.subarray(3 * v, 3 * v + 3)]
    for (let v = 0; v < mesh.nVerts; v++) {
      const [x, y, z] = vertex(v)
      // Height 2 along up, and the DEM's columns and rows along east and north.
      expect(x).toBe(12)
      const column = (y - 20 - -2) / 0.5 - 0.5,
        row = (3 - (z - 30)) / 0.5 - 0.5
      for (const k of [column, row]) expect([0, 1, 2, 3, 4, 5, 6, 7, 8]).toContain(k)
    }
    for (let t = 0; t < mesh.count; t++) {
      const [a, b, c] = [0, 1, 2].map((k) => vertex(mesh.idx[3 * t + k]))
      const up = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1])
      expect(up).toBeGreaterThan(0)
    }
    expect([...mesh.col.subarray(0, 3)]).toEqual([9, 8, 7])
    // The plane the store holds is left as it is.
    expect(plane.data[0]).toBe(2)
  })
})
