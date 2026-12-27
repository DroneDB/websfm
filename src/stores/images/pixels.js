// The pixel sources of a photo read from project storage: the display and compute URLs
// of its original, its cached TIFF transcode, or its tiled pyramid. Used when a
// project opens and when a missing original arrives.
import { markRaw } from 'vue'
import { pyramidSource } from '../../utils/image.js'
import { photoUrl } from '../../utils/photoSource.js'
import { isTiff, canDecodeTiffNatively, nativeTiffBitsOk, nativeTiffDecodeResult } from '../../utils/tiff.js'
import { transcodeTiff, buildPyramid } from '../../workers/computeClient.js'
import { needsPyramid } from '../../core/io/rasterPyramid.js'
import * as opfs from '../../utils/opfs.js'

export function createPixelLoader({ isPersisting, log }) {
  // `record`: a record of project.json, or the image itself. `dirs`: the directory
  // handles of a batch of reads (opfs.projectSubDirs).
  // → { url, computeUrl, computePyramid, pyramidIndex? }
  return async function loadPixels(record, projectId, dirs = null) {
    // Load the original lazily — a TIFF cache hit needs neither the
    // original nor a (re-)decode, so we skip the OPFS read entirely there.
    let blob = null
    const loadOriginal = async () => (blob ??= await opfs.loadImageBlob(projectId, record.uuid, dirs))
    // A derived copy is written for the next open; a failure only costs that time.
    const keep = (kind, what, data) =>
      opfs
        .saveImageDerived(projectId, record.uuid, kind, data)
        .catch((err) => log(`Saving the ${what} of ${record.name} failed: ${err?.message ?? err}`, 'error', 'Images'))
    // OPFS keeps the original file, so TIFFs need the same transcode as on
    // ingest (the Blob has no name, so classify by the record's name).
    const tiff = isTiff(record.sourceName ?? record.name)
    const pyr =
      tiff && (record.pyramidIndex || (record.meta?.width && needsPyramid(record.meta.width, record.meta.height)))
    if (pyr) {
      // Past the canvas limit: the reduced display JPEG + the tile container, or a
      // rebuild from the original when either is missing.
      const [displayBlob, pyramidBlob] = await Promise.all([
        opfs.loadImageDerivedBlob(projectId, record.uuid, 'display'),
        opfs.loadImageDerivedBlob(projectId, record.uuid, 'pyramid'),
      ])
      let index = record.pyramidIndex
      let display = displayBlob,
        container = pyramidBlob
      if (!(index && display && container && container.size === index.bytes)) {
        log(`Building tiled pyramid (no cache): ${record.name}`, 'info', 'Images')
        const t = await buildPyramid(await loadOriginal())
        index = t.index
        display = t.displayBlob
        container = t.blob
        if (isPersisting()) {
          keep('display', 'display copy', display)
          keep('pyramid', 'image pyramid', container)
        }
      } else {
        log(`Restored tiled pyramid from cache: ${record.name}`, 'info', 'Images')
      }
      return {
        url: photoUrl(display),
        computeUrl: null,
        computePyramid: markRaw(pyramidSource(record.uuid, index, container)),
        pyramidIndex: markRaw(index),
      }
    }
    if (tiff) {
      // Native-decode probe is session-cached; only feed it the original on
      // the first TIFF, when the result isn't known yet.
      const known = nativeTiffDecodeResult()
      const engine = known !== null ? known : await canDecodeTiffNatively(await loadOriginal())
      if (!(engine && (await nativeTiffBitsOk(await loadOriginal())))) {
        // Prefer the OPFS transcode cache (both blobs required — a partial
        // cache must not leave computeUrl pointing at nothing). Fall back to
        // a fresh transcode and backfill so older projects heal on reopen.
        let [display, compute] = await Promise.all([
          opfs.loadImageDerivedBlob(projectId, record.uuid, 'display'),
          opfs.loadImageDerivedBlob(projectId, record.uuid, 'compute'),
        ])
        if (display && compute) {
          log(`Restored TIFF from cache: ${record.name}`, 'info', 'Images')
        } else {
          log(`Transcoding TIFF (no cache): ${record.name}`, 'info', 'Images')
          const t = await transcodeTiff(await loadOriginal())
          display = t.displayBlob
          compute = t.computeBlob
          if (isPersisting()) {
            keep('display', 'display copy', display)
            keep('compute', 'working copy', compute)
          }
        }
        return { url: photoUrl(display), computeUrl: photoUrl(compute), computePyramid: null }
      }
    }
    const url = photoUrl(await loadOriginal())
    return { url, computeUrl: url, computePyramid: null }
  }
}
