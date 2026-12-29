// The camera side of eurosdr_marks.py for a WebSfM run: where its cameras see a surveyed
// point, and how well a set of marks agrees. The geometry is the scorers' own (the app's
// lens and georeference), so the Python script needs none of it.
//
//   node scripts/bench/prep/eurosdr_views.mjs (--run <out.json> [--stage recon])
//
// One JSON request a line on stdin, one answer a line on stdout. Pixels are pixel-edge.
//   {"point": [lat, lon, h], "margin": px} → {photo: [x, y]}   photos that show it
//   {"marks": {photo: [x, y]}}             → {photo: px}       reprojection error of each
//                                                              mark against their point

import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { centreToMarkPx } from '../../../src/core/sfm/pixelConvention.js'
import { reprojectionPx, triangulate, viewOf } from '../score/checkpoints.mjs'
import { photoPixel, pointAt } from '../score/lib/camera.mjs'
import { crsFrame } from '../score/lib/frames.mjs'
import { lensOf, productFrame, readRun } from '../score/lib/inputs.mjs'

const { values } = parseArgs({ options: { run: { type: 'string' }, stage: { type: 'string' } }, strict: true })
if (!values.run) throw new Error('--run <out.json or cameras.json> is required')
const run = await readRun(values.run, values.stage)
const frame = productFrame(run),
  crs = crsFrame(frame.crs)

function seen([lat, lon, h], margin) {
  const X = frame.toModel(crs.fromGeodetic({ lat, lon, h }))
  const out = {}
  for (const [photo, camera] of run.cameras) {
    const c = camera.R.map((r, i) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + camera.t[i])
    const lens = lensOf(camera, photo)
    const p = photoPixel(lens, c)
    if (!p) continue
    const [x, y] = p.map(centreToMarkPx)
    if (!(x > margin && x < lens.width - margin && y > margin && y < lens.height - margin)) continue
    // Far outside the view a lens polynomial folds back into the frame: the pixel must
    // lead back to the point.
    const back = pointAt(lens, p[0], p[1], c[2])
    if (Math.hypot(back[0] - c[0], back[1] - c[1]) < 0.01 * c[2]) out[photo] = [x, y]
  }
  return out
}

function residuals(marks) {
  const views = Object.entries(marks).map(([photo, mark]) => viewOf(run.cameras.get(photo), photo, mark))
  const X = triangulate(views)
  const px = X ? views.map((view) => [view.name, reprojectionPx(view, X)]) : []
  // No point, or one behind a camera, says nothing of any mark.
  return px.every(([, v]) => v != null) ? Object.fromEntries(px) : {}
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  const answer = request.point ? seen(request.point, request.margin) : residuals(request.marks)
  process.stdout.write(JSON.stringify(answer) + '\n')
}
