// Reads a textured OBJ (triangles, one texture page per material) into plain arrays.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function pagesOfMtl(path) {
  const pages = new Map()
  let name = null
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const [key, ...rest] = line.trim().split(/\s+/)
    if (key === 'newmtl') name = rest.join(' ')
    else if (key === 'map_Kd') pages.set(name, join(dirname(path), rest.join(' ')))
  }
  return pages
}

/**
 * @returns {{ vertices: Float64Array, faces: Int32Array, uvs: Float64Array, facePage: Int32Array,
 *   pages: {path: string}[] }} vertices as the file has them; 3 vertex indices, 6 texture
 *   coordinates and one page per triangle
 */
export function readObj(path) {
  const vertices = [],
    coords = [],
    faces = [],
    uvs = [],
    facePage = [],
    pages = [],
    pageOfMaterial = new Map()
  let materials = new Map()
  let page = -1
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/)
      vertices.push(Number(p[1]), Number(p[2]), Number(p[3]))
    } else if (line.startsWith('vt ')) {
      const p = line.split(/\s+/)
      coords.push(Number(p[1]), Number(p[2]))
    } else if (line.startsWith('f ')) {
      const p = line.trim().split(/\s+/).slice(1)
      if (p.length !== 3) throw new Error(`${path}: a face of ${p.length} corners`)
      if (page < 0) throw new Error(`${path}: a face before its material`)
      for (const corner of p) {
        const [v, t] = corner.split('/').map(Number)
        faces.push(v - 1)
        uvs.push(coords[(t - 1) * 2], coords[(t - 1) * 2 + 1])
      }
      facePage.push(page)
    } else if (line.startsWith('usemtl ')) {
      const name = line.slice(7).trim()
      if (!pageOfMaterial.has(name)) {
        const texture = materials.get(name)
        if (!texture) throw new Error(`${path}: material ${name} has no texture`)
        pageOfMaterial.set(name, pages.push({ path: texture }) - 1)
      }
      page = pageOfMaterial.get(name)
    } else if (line.startsWith('mtllib ')) {
      materials = pagesOfMtl(join(dirname(path), line.slice(7).trim()))
    }
  }
  return {
    vertices: Float64Array.from(vertices),
    faces: Int32Array.from(faces),
    uvs: Float64Array.from(uvs),
    facePage: Int32Array.from(facePage),
    pages,
  }
}
