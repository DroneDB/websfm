import { describe, it, expect } from 'vitest'
import { meshEffects as effects, meshShorts as shorts, fmtTriangles } from './mesh.js'
import { renderAll } from '../i18n/index.js'
import { MESH_DEFAULTS, MESH_PRESETS } from '../defaults.user.js'
import { autoSolveDepth } from '../products/mesh.js'
import { SHORT_MAX } from './format.js'

const source = { name: 'Dense cloud', count: 2_500_000 }
// The English the dialog shows (each line is a message).
const meshEffects = (s, project) => renderAll(effects(s, project))
const meshShorts = (s, project) => renderAll(shorts(s, project))

describe('meshEffects', () => {
  it('follows the cleanup order and what each switch leaves', () => {
    const e = meshEffects(MESH_DEFAULTS, { source })
    expect(e.solve).toMatch(
      /^Screened Poisson over the 2,500,000 points of "Dense cloud", at the octree depth for leaves of about 2 point spacings and at most 1 M triangles/,
    )
    expect(e.trim).toMatch(/^Surface no points support is removed/)
    const off = meshEffects({ ...MESH_DEFAULTS, trim: 'off', distanceTrim: 3, removeFloaters: false }, { source })
    expect(off.trim).toMatch(/^Off: .*except triangles farther than 3 sample spacings/)
    expect(off.holes).toMatch(/^Not used/)
    expect(off.floaters).toMatch(/^Off/)
    expect(meshEffects(MESH_DEFAULTS).solve).toMatch(/^No dense cloud/)
    expect(e.solve).toMatch(/In tiles, welded at their seams, if one solve would not fit/)
    expect(meshEffects({ ...MESH_DEFAULTS, tiles: 'off' }, { source }).solve).toMatch(/Always in one piece/)
  })
})

describe('the floating pieces', () => {
  // The run takes a smaller share the more leaves Auto has in the scene.
  const sheet = (side) => ({ count: side ** 2, spacing: 1, extent: side })
  it.each([
    ['as set in a small scene', {}, sheet(512), /less than 1 % of the main surface's points are removed\.$/, '< 1 %'],
    ['less in a large one', {}, sheet(4096), /less than about 0\.17 % .* a smaller share than set/, '< 0.17 %'],
    ['as set for a depth set by hand', { depth: 11 }, sheet(4096), /less than 1 % .* removed\.$/, '< 1 %'],
    ['at most what is set where the scene is not known', {}, null, /less than 1 % .* in a large scene/, '≤ 1 %'],
  ])('are judged by the share the run takes: %s', (_name, more, basis, long, short) => {
    const s = { ...MESH_DEFAULTS, ...more }
    expect(meshEffects(s, { source, basis }).floaters).toMatch(long)
    expect(meshShorts(s, { source, basis }).floaters).toBe(`${short} pieces out`)
  })
})

describe('the texture step', () => {
  it('bakes from the registered photos at the chosen card, or says why not', () => {
    const on = meshEffects(MESH_DEFAULTS, { source, cameras: 212 })
    expect(on.texture).toMatch(/^The 212 registered photos are projected onto the mesh/)
    expect(on.texture).toContain('native photo pixels on at most 16 atlas pages')
    // A small memory budget gives fewer, and the line says the number the run takes.
    expect(meshEffects(MESH_DEFAULTS, { source, cameras: 212, texturePages: 8 }).texture).toContain(
      'at most 8 atlas pages',
    )
    expect(meshEffects({ ...MESH_DEFAULTS, textureQuality: 'low' }, { source, cameras: 212 }).texture).toContain(
      'a quarter of the photo pixels on at most 2 atlas pages',
    )
    expect(meshEffects(MESH_DEFAULTS, { source, cameras: 0 }).texture).toMatch(/^Not used: no photo is registered/)
    expect(meshEffects({ ...MESH_DEFAULTS, texture: false }, { source, cameras: 212 }).texture).toMatch(/^Off/)
    expect(meshShorts(MESH_DEFAULTS, { source, cameras: 212 }).texture).toBe('Full · 212 photos')
    expect(meshShorts({ ...MESH_DEFAULTS, texture: false }, { source, cameras: 212 }).texture).toBe('off')
    expect(meshShorts(MESH_DEFAULTS, { source }).texture).toBe('no photos')
  })
  it("keeps the texture's short fact within SHORT_MAX", () => {
    for (const q of ['low', 'medium', 'high'])
      expect(
        meshShorts({ ...MESH_DEFAULTS, textureQuality: q }, { source, cameras: 123_456 }).texture.length,
      ).toBeLessThanOrEqual(SHORT_MAX)
  })
})

describe('mesh depth in the effect line', () => {
  // 4096 / (8 · 1) = 512 = 2^9 wanted; the triangle limit decides from there.
  const basis = { count: 4096 ** 2, spacing: 1, extent: 4096 }
  it('names the depth Auto solves at and the size it simplifies to, as the run does', () => {
    const auto = autoSolveDepth(basis, MESH_DEFAULTS)
    const e = meshEffects(MESH_DEFAULTS, { source, basis })
    expect(e.solve).toContain(`at octree depth ${auto.depth} (`)
    // The run also takes the filled leaves and the memory into account, which the line says.
    expect(e.solve).toContain(
      `about ${fmtTriangles(auto.triangles)} triangles), coarser where the cloud is noisy or the memory short, then simplified to at most 1 M`,
    )
    expect(meshShorts(MESH_DEFAULTS, { source, basis }).solve).toBe(`depth ${auto.depth} (auto) · ≈ 1 M triangles`)
    // A depth set by hand is the mesh: nothing is simplified.
    expect(meshEffects({ ...MESH_DEFAULTS, depth: 9 }, { source, basis }).solve).not.toContain('simplified')
  })
  it('says the run picks it when the spacing is unknown (an imported cloud)', () => {
    const e = meshEffects(MESH_DEFAULTS, { source, basis: { ...basis, spacing: 0 } })
    expect(e.solve).toMatch(/picked from the cloud when it runs/)
    expect(meshShorts(MESH_DEFAULTS, { source }).solve).toBe('auto depth · ≤ 1 M triangles')
  })
  it('warns of the memory a large fixed depth needs', () => {
    const e = meshEffects({ ...MESH_DEFAULTS, depth: 12 }, { source, basis })
    expect(e.solve).toMatch(/^Screened Poisson .* at octree depth 12 \(/)
    expect(e.solve).toMatch(/more memory than a browser tab has/)
    expect(meshEffects({ ...MESH_DEFAULTS, depth: 7 }, { source, basis }).solve).not.toMatch(/memory than/)
  })
  it("keeps every card's short fact within SHORT_MAX", () => {
    for (const p of Object.values(MESH_PRESETS)) {
      for (const b of [basis, null]) {
        expect(meshShorts({ ...MESH_DEFAULTS, ...p }, { source, basis: b }).solve.length).toBeLessThanOrEqual(SHORT_MAX)
      }
    }
  })
  it('formats triangle counts as people say them', () => {
    expect(fmtTriangles(650_400)).toBe('650 k')
    expect(fmtTriangles(2_812_358)).toBe('2.8 M')
    expect(fmtTriangles(1_000_000)).toBe('1 M')
    expect(fmtTriangles(512)).toBe('512')
  })
})

describe('in German', () => {
  it('words the effects and the short facts from the German catalogue', () => {
    const basis = { count: 4096 ** 2, spacing: 1, extent: 4096 }
    const de = renderAll(effects(MESH_DEFAULTS, { source, basis, cameras: 1 }), 'de')
    expect(de.solve).toMatch(/^Screened Poisson über die 2\.500\.000 Punkte von „Dense cloud“, mit Octree-Tiefe \d+ \(/)
    expect(de.texture).toMatch(/^Das 1 orientierte Foto wird auf das Mesh projiziert/)
    const s = renderAll(shorts(MESH_DEFAULTS, { source, cameras: 212 }), 'de')
    expect(s.solve).toBe('Tiefe auto · ≤ 1 Mio. Dreiecke')
    expect(s.texture).toBe('Voll · 212 Fotos')
  })
})
