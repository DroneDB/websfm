// The multiband mosaic's painter on the GPU (core/products/orthoPaint.js has its interface
// and the CPU one). Per block window the base colours, the pyramids and the accumulators
// stay on the device; a map visit uploads the box's distances, the map's depth, its warp
// lattice and its photo's cut. Two readbacks a window: which map coloured each cell, and
// the blended colours. A group it cannot paint throws PaintFailed, and the CPU paints it.
// Worker-only.

import sampleShader from './orthoSample.wgsl?raw'
import pyramidShader from './orthoPyramid.wgsl?raw'
import { ensureDevice, lossDetailSoon } from './device.js'
import { GPU_UPLOAD_CHUNK_BYTES, writeBufferChunked } from './upload.js'
import { PaintFailed, gainsOf } from '../../core/products/orthoPaint.js'
import { CutMiss, NO_LABEL } from '../../core/products/orthoWindow.js'
import { chunkViews, cutLayout, cutPhoto } from '../../core/products/orthoCrops.js'
import { chamferTo } from '../../core/products/orthoMosaic.js'
import { pyramidLayout } from '../../core/products/multiband.js'
import { srgbToLinear } from '../../core/products/colourGains.js'
import { warpLattice, windowCameraRows } from '../../core/products/orthoWarp.js'

const SRGB_TABLE = Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i))
// A uniform's place in the buffer (minUniformBufferOffsetAlignment's largest value), and the
// most dispatches of one submit (a photo's box: its reductions and levels).
const SLOT = 256,
  SLOTS = 64

/** → { paint(painting) → a painter, destroy() }, or null where there is no GPU. */
export async function openOrthoBlend() {
  const gpu = await ensureDevice()
  if (!gpu) return null
  const { device } = gpu
  let lost = false
  device.lost.then(() => (lost = true))

  const modules = {
    sample: device.createShaderModule({ code: sampleShader }),
    cell4: device.createShaderModule({ code: `alias Cell = vec4f;\n${pyramidShader}` }),
    cell1: device.createShaderModule({ code: `alias Cell = f32;\n${pyramidShader}` }),
  }
  const pipelines = new Map()
  const pipeline = (module, entryPoint) => {
    const key = `${module}.${entryPoint}`
    let p = pipelines.get(key)
    if (!p) {
      p = device.createComputePipeline({ layout: 'auto', compute: { module: modules[module], entryPoint } })
      pipelines.set(key, p)
    }
    return p
  }

  // Buffers by name, each as large as the largest asked of it.
  const buffers = new Map()
  const bindGroups = new Map()
  const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  const READ = GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  function buffer(name, bytes, usage = STORAGE) {
    let b = buffers.get(name)
    if (b && b.size >= bytes) return b
    const size = Math.ceil(bytes / 16) * 16
    const most = usage === READ ? device.limits.maxBufferSize : device.limits.maxStorageBufferBindingSize
    if (size > most) throw new PaintFailed(`a block needs a buffer of ${size} bytes; the GPU allows ${most}`)
    b?.destroy()
    b = device.createBuffer({ size, usage })
    buffers.set(name, b)
    bindGroups.clear()
    return b
  }

  const uniforms = device.createBuffer({
    size: SLOT * SLOTS,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uniformData = new ArrayBuffer(SLOT * SLOTS)

  // One submit: dispatches and copies in order.
  function job() {
    const encoder = device.createCommandEncoder()
    let pass = null,
      slot = 0
    const endPass = () => {
      pass?.end()
      pass = null
    }
    return {
      // `binds`: { binding: buffer name }; `ints` then `floats` fill the uniform.
      dispatch(module, entry, binds, width, height, ints, floats = null) {
        if (slot >= SLOTS) throw new Error('too many dispatches in one submit')
        const at = SLOT * slot
        new Int32Array(uniformData, at, ints.length).set(ints)
        if (floats) new Float32Array(uniformData, at + 4 * ints.length, floats.length).set(floats)
        const key = `${module}.${entry}|${slot}|${Object.values(binds).join()}`
        let group = bindGroups.get(key)
        if (!group) {
          group = device.createBindGroup({
            layout: pipeline(module, entry).getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: uniforms, offset: at, size: SLOT } },
              ...Object.entries(binds).map(([binding, name]) => ({
                binding: +binding,
                resource: { buffer: buffers.get(name) },
              })),
            ],
          })
          bindGroups.set(key, group)
        }
        pass ??= encoder.beginComputePass()
        pass.setPipeline(pipeline(module, entry))
        pass.setBindGroup(0, group)
        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8))
        slot++
      },
      clear(name) {
        endPass()
        encoder.clearBuffer(buffers.get(name))
      },
      copy(from, to, toOffset, bytes, fromOffset = 0) {
        endPass()
        encoder.copyBufferToBuffer(buffers.get(from), fromOffset, buffers.get(to), toOffset, bytes)
      },
      submit() {
        endPass()
        if (slot) device.queue.writeBuffer(uniforms, 0, uniformData, 0, SLOT * slot)
        device.queue.submit([encoder.finish()])
      },
    }
  }

  // The photo's tile table and, after it, its chunks (orthoCrops.js cutPhoto). A photo read
  // whole again (a sample outside its cut) is cut to all of its tiles first.
  function uploadPhoto(photo, m) {
    let cut = photo
    if (!photo.tiles) {
      const layout = cutLayout(photo, null, m)
      cut = cutPhoto(photo, layout, chunkViews(new Uint8Array(layout.bytes)))
    }
    const head = 4 * cut.tiles.length
    const bytes = cut.chunks.reduce((n, c) => n + c.byteLength, 0)
    const target = buffer('photo', head + bytes + 4)
    device.queue.writeBuffer(target, 0, cut.tiles)
    let at = head,
      staged = 0
    for (const chunk of cut.chunks) {
      device.queue.writeBuffer(target, at, chunk)
      at += chunk.byteLength
      staged += chunk.byteLength
      if (staged >= GPU_UPLOAD_CHUNK_BYTES) {
        device.queue.submit([])
        staged = 0
      }
    }
    return cut.tiles.length
  }

  function paint({ geom, gp, gains, ring3, levels, depthTolRel, clock }) {
    const lattices = new Map() // map index → its warp (orthoWarp.js warpLattice)
    let at = null // the window being painted: { a, ew, eh, n, zRef, pyramid }
    let checks = [] // the error scopes of what was issued since the last readback

    // Run `issue` in error scopes; a refusal shows at the next readback.
    function scoped(issue) {
      if (lost) throw Object.assign(new PaintFailed('the GPU device is lost'), { lost: true })
      device.pushErrorScope('out-of-memory')
      device.pushErrorScope('validation')
      try {
        return issue()
      } catch (err) {
        throw err instanceof PaintFailed ? err : new PaintFailed(err.message, { cause: err })
      } finally {
        checks.push(device.popErrorScope(), device.popErrorScope())
      }
    }

    // The mapped bytes of read buffer `name`, after the device accepted all that led to them.
    async function read(name, take) {
      const b = buffers.get(name)
      try {
        await b.mapAsync(GPUMapMode.READ)
        const failed = (await Promise.all(checks.splice(0))).find(Boolean)
        if (failed) throw new PaintFailed(`the GPU refused: ${failed.message}`)
        const out = take(b.getMappedRange())
        b.unmap()
        return out
      } catch (err) {
        if (err instanceof PaintFailed || err instanceof CutMiss) {
          b.unmap()
          throw err
        }
        const detail = await lossDetailSoon()
        throw Object.assign(new PaintFailed(`${err.message}${detail}`, { cause: err }), { lost: true })
      }
    }

    // A map's ring or paint over `box` of the window.
    function visit(entry, a, e, mi, box) {
      const { win } = a,
        { m, photo } = e
      if (at?.a !== a) throw new PaintFailed('blocks are painted one at a time')
      if (!photo) throw new PaintFailed('a photo could not be read')
      const rows = windowCameraRows(win, geom, gp, at.zRef, m)
      if (!rows) throw new PaintFailed('the frame has no affine for a part of the block')
      if (!lattices.has(mi)) lattices.set(mi, warpLattice(photo.map, m.width, m.height))
      const warp = lattices.get(mi)
      if (!warp) throw new PaintFailed('a lens warp has no value inside its depth map')
      const [x0, y0, x1, y1] = box
      const bw = x1 - x0,
        bh = y1 - y0
      const lut = rows.length,
        dists = lut + SRGB_TABLE.length + warp.data.length
      const ring = entry === 'ring'
      const aux = buffer('aux', 4 * (dists + (ring ? bw * bh : 0)))
      device.queue.writeBuffer(aux, 0, rows)
      device.queue.writeBuffer(aux, 4 * lut, SRGB_TABLE)
      device.queue.writeBuffer(aux, 4 * (lut + SRGB_TABLE.length), warp.data)
      if (ring) {
        const d = new Float32Array(bw * bh)
        for (let r = 0; r < bh; r++) {
          const from = (y0 + r) * at.ew + x0
          d.set(win.dist.subarray(from, from + bw), r * bw)
        }
        writeBufferChunked(device, aux, d, 4 * dists)
      }
      writeBufferChunked(device, buffer('depth', 4 * m.depth.length), m.depth)
      const tileCount = uploadPhoto(photo, m)
      const { nx, sx, sy } = win.tiles
      const [r, g, b] = gainsOf(gains, mi)
      const up = m.R.map((row) => row[0] * gp.up[0] + row[1] * gp.up[1] + row[2] * gp.up[2])
      const run = job()
      run.dispatch(
        'sample',
        entry,
        {
          1: 'heights',
          2: 'ids',
          3: 'state',
          4: 'base',
          5: 'depth',
          6: 'aux',
          7: 'photo',
          ...(ring ? { 8: 'box' } : {}),
        },
        bw,
        bh,
        [
          x0,
          y0,
          bw,
          bh,
          at.ew,
          mi,
          ring3,
          at.n,
          m.width,
          m.height,
          photo.width,
          photo.height,
          nx,
          sx,
          sy,
          tileCount,
          warp.cols,
          warp.rows,
          lut,
          dists,
        ],
        [m.K.fx, m.K.fy, m.K.cx, m.K.cy, ...up, depthTolRel, r, g, b, 1 / warp.step],
      )
      run.submit()
    }

    return {
      open(a) {
        checks = [] // those of a group that was given up
        const { win, n } = a,
          { ew, eh } = a.b
        const zRef = win.tiles.lo.reduce((lo, z) => Math.min(lo, z), Infinity)
        at = { a, ew, eh, n, zRef: Number.isFinite(zRef) ? zRef : 0, pyramid: pyramidLayout(ew, eh, levels) }
        scoped(() => {
          const heights = new Float32Array(n),
            ids = new Uint32Array(n),
            state = new Uint32Array(n + 1)
          const { data, mask, raw, label } = win
          for (let i = 0; i < n; i++) {
            if (!mask[i]) continue
            heights[i] = data[i] - at.zRef
            state[i] = 4
          }
          for (let i = 0; i < n; i++) ids[i] = label[i] | (raw[i] << 16)
          writeBufferChunked(device, buffer('heights', 4 * n), heights)
          writeBufferChunked(device, buffer('ids', 4 * n), ids)
          writeBufferChunked(device, buffer('state', 4 * (n + 1)), state)
          buffer('base', 16 * n)
          const run = job()
          run.clear('base')
          run.submit()
        })
      },
      colour(a, e, mi, _hasOwn, box) {
        scoped(() => visit('paint', a, e, mi, box))
      },
      async effective(a) {
        const t = performance.now()
        const { win, n, st } = a
        scoped(() => {
          buffer('readState', 4 * (n + 1), READ)
          const run = job()
          run.copy('state', 'readState', 0, 4 * (n + 1))
          run.submit()
        })
        const eff = st.mb.tmp.subarray(0, n)
        await read('readState', (bytes) => {
          const state = new Uint32Array(bytes, 0, n + 1)
          if (state[n]) throw new CutMiss(state[n] - 1)
          const { mask, label, raw } = win
          for (let i = 0; i < n; i++) {
            const bits = state[i]
            eff[i] = !mask[i] ? NO_LABEL : bits & 1 ? label[i] : bits & 2 ? raw[i] : NO_LABEL
          }
        })
        a.eff = eff
        clock('colour', t)
      },
      begin(a) {
        const t = performance.now()
        const { n, eff } = a
        const { ew, eh, pyramid } = at
        const { dims, off, size } = pyramid
        scoped(() => {
          writeBufferChunked(device, buffers.get('ids'), Uint32Array.from(eff))
          buffer('valid', 4 * size)
          buffer('validUp', 4 * size)
          buffer('acc', 16 * size)
          // a box is never larger than the window, its pyramid neither
          buffer('box', 16 * size)
          buffer('expanded', 16 * n)
          // half a level at most, plus the odd row and column
          buffer('tmp', 16 * ((n >> 1) + ew + eh + 1))
          const run = job()
          run.dispatch('cell1', 'validity', { 3: 'valid', 8: 'ids' }, ew, eh, [ew, eh, 0, 0])
          for (let k = 0; k < levels; k++) reduce(run, 'cell1', 'valid', dims[k], off[k], off[k + 1])
          for (let k = 0; k < levels; k++)
            expand(run, 'cell1', 'valid', off[k + 1], dims[k + 1], 'validUp', off[k], dims[k])
          run.clear('acc')
          run.submit()
        })
        clock('pyramid', t)
      },
      add(a, e, mi, box) {
        const [x0, y0, x1, y1] = box
        let t = performance.now()
        chamferTo(a.eff, at.ew, x0, y0, x1, y1, mi, a.win.dist)
        scoped(() => visit('ring', a, e, mi, box))
        clock('ring', t)
        t = performance.now()
        const own = pyramidLayout(x1 - x0, y1 - y0, levels)
        const { dims, off } = at.pyramid
        scoped(() => {
          const run = job()
          for (let k = 0; k < levels; k++) reduce(run, 'cell4', 'box', own.dims[k], own.off[k], own.off[k + 1])
          for (let k = 0; k <= levels; k++) {
            const [w, h] = own.dims[k],
              coarser = k < levels
            if (coarser) expand(run, 'cell4', 'box', own.off[k + 1], own.dims[k + 1], 'expanded', 0, own.dims[k])
            run.dispatch('cell4', 'accumulate', { 1: 'box', 2: 'expanded', 3: 'valid', 4: 'validUp', 5: 'acc' }, w, h, [
              w,
              h,
              own.off[k],
              off[k],
              dims[k][0],
              x0 >> k,
              y0 >> k,
              coarser ? 1 : 0,
            ])
          }
          run.submit()
        })
        clock('pyramid', t)
      },
      async finish(a) {
        const t = performance.now()
        const { win, n, eff } = a
        const { ew, eh, pyramid } = at
        const { dims, off } = pyramid
        scoped(() => {
          buffer('rgba', 4 * n)
          buffer('readRgba', 4 * (n + 1), READ)
          const run = job()
          for (let k = levels; k >= 0; k--) {
            const [w, h] = dims[k],
              coarser = k < levels
            if (coarser) {
              const [w1, h1] = dims[k + 1]
              run.dispatch('cell4', 'scaleByValidity', { 2: 'expanded', 3: 'valid', 5: 'acc' }, w1, h1, [
                w1,
                h1,
                off[k + 1],
                0,
              ])
              // the product is in `expanded`, where its expansion goes too: by way of `tmp`
              run.dispatch('cell4', 'expandX', { 1: 'expanded', 2: 'tmp' }, w, h1, [w1, h1, w, h, 0, 0])
              run.dispatch('cell4', 'expandY', { 1: 'tmp', 2: 'expanded' }, w, h, [w1, h1, w, h, 0, 0])
            }
            run.dispatch('cell4', 'collapse', { 2: 'expanded', 3: 'valid', 4: 'validUp', 5: 'acc' }, w, h, [
              w,
              h,
              off[k],
              coarser ? 1 : 0,
            ])
          }
          run.dispatch('cell4', 'compose', { 3: 'valid', 5: 'acc', 6: 'base', 7: 'rgba' }, ew, eh, [ew, eh, 0, 0])
          run.copy('rgba', 'readRgba', 0, 4 * n)
          run.copy('state', 'readRgba', 4 * n, 4, 4 * n)
          run.submit()
        })
        await read('readRgba', (bytes) => {
          const miss = new Uint32Array(bytes, 4 * n, 1)[0]
          if (miss) throw new CutMiss(miss - 1)
          win.rgba.set(new Uint8Array(bytes, 0, 4 * n))
        })
        win.labels.set(eff)
        at = null
        clock('pyramid', t)
      },
    }
  }

  // REDUCE a level of w × h cells at `from` of buffer `name` to the next at `to`.
  function reduce(run, module, name, [w, h], from, to) {
    const w2 = (w + 1) >> 1,
      h2 = (h + 1) >> 1
    run.dispatch(module, 'reduceX', { 1: name, 2: 'tmp' }, w2, h, [w, h, from, 0])
    run.dispatch(module, 'reduceY', { 1: 'tmp', 2: name }, w2, h2, [w, h, 0, to])
  }
  // EXPAND the level of sw × sh cells at `from` of `source` into dw × dh at `to` of `target`.
  function expand(run, module, source, from, [sw, sh], target, to, [dw, dh]) {
    run.dispatch(module, 'expandX', { 1: source, 2: 'tmp' }, dw, sh, [sw, sh, dw, dh, from, 0])
    run.dispatch(module, 'expandY', { 1: 'tmp', 2: target }, dw, dh, [sw, sh, dw, dh, 0, to])
  }

  return {
    paint,
    destroy() {
      for (const b of buffers.values()) b.destroy()
      buffers.clear()
      bindGroups.clear()
      uniforms.destroy()
    },
  }
}
