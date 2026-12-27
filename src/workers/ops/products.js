// Product ops (DEM, orthophoto, raster tools) as one op table for the compute worker:
// dem.js, ortho.js and rasterTools.js; their shared helpers are productsShared.js.
// Pure compute is in core/products/*.

import { makeDemOps } from './dem.js'
import { makeOrthoOps } from './ortho.js'
import { openOrthoBlend } from '../gpu/orthoBlendGpu.js'
import { makeRasterToolOps } from './rasterTools.js'

// `rasterize` (injected) decodes the ortho's source photos; the ortho may blend them on the
// GPU (../gpu/orthoBlendGpu.js).
export function makeProductsOps({ rasterize } = {}) {
  return { ...makeDemOps(), ...makeOrthoOps({ rasterize, openBlend: openOrthoBlend }), ...makeRasterToolOps() }
}
