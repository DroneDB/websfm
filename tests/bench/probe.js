// What the bench sees of the app at work, without the app's help: the spans in which the
// page runs it, and, from the messages between the page and its workers, the octree
// builds, the backend each depth run and texture share used, and the GPU pass times a
// measurement run asks for. Plain objects in and out; the bench page connects it.

// The workers' jobs that begin an octree build (core/lod), those that may go on with one
// split over the pool, and the one that ends it.
const OCTREE_FIRST = new Set(['buildLod', 'transformLod', 'describeLodRange'])
const OCTREE_NEXT = new Set(['distributeLodRange', 'splitLodChunk', 'buildLodChunk'])

export function createProbe({ now = Date.now, measureGpu = false } = {}) {
  let spans = [],
    gpu = [],
    depth = [],
    texture = [],
    builds = [],
    extracts = 0 // reads of points from an octree into memory
  const requests = new Map() // `worker:id` → { op, build }
  const open = new Map() // build key → { start, seen (its last message), name of the octree }

  const close = (key, ok, endEpochMs = now()) => {
    const build = open.get(key)
    if (!build) return
    open.delete(key)
    builds.push({ name: build.name, startEpochMs: build.start, endEpochMs, ok })
  }
  const seen = (key) => {
    if (open.has(key)) open.get(key).seen = now()
  }

  return {
    /** Run `fn` as the engine's work: its span is told apart from the bench's own time. */
    async engine(fn) {
      const startEpochMs = now()
      try {
        return await fn()
      } finally {
        spans.push({ startEpochMs, endEpochMs: now() })
      }
    },

    /** A message about to go to worker number `worker`; may add to it. */
    onPost(worker, message) {
      if (typeof message?.op !== 'string') return
      if (measureGpu) message.gpuMeasure = true
      if (message.op === 'extractLod') extracts++
      const { op, id } = message
      const input = message.args?.[0]
      let build = null
      if (OCTREE_FIRST.has(op)) {
        build = input?.pool?.tmpDir ?? input?.tmpDir ?? `${worker}:${id}`
        const start = now()
        if (!open.has(build)) open.set(build, { start, seen: start, name: input?.name ?? null })
      } else if (op === 'finishLodPool' || OCTREE_NEXT.has(op)) seen((build = input?.tmpDir))
      requests.set(`${worker}:${id}`, { op, build })
    },

    /** A message back from worker number `worker`. */
    onReply(worker, data) {
      if (!data || data.ev || data.id === undefined) return
      const request = requests.get(`${worker}:${data.id}`)
      if (!request) return
      requests.delete(`${worker}:${data.id}`)
      const { op, build } = request
      const result = data.ok ? data.result : null
      if (build != null) {
        // A build on one worker ends with the job that began it.
        const goesOn = data.ok && (OCTREE_NEXT.has(op) || op === 'describeLodRange' || !!result?.pooled)
        if (goesOn) seen(build)
        else close(build, !!data.ok)
      }
      if (result?.gpuTimes) gpu.push({ worker, ...result.gpuTimes })
      if (op === 'computeDepthMaps' && result?.summary)
        depth.push({ backend: result.summary.backend, maps: result.summary.nMaps })
      // A share that lost its GPU is done again: what it says of its backend does not count.
      if (op === 'textureVisibility' && result?.gpu && !result.lost) texture.push(result.gpu.state)
    },

    /**
     * No build is under way any more, which the app knows and the messages do not say: a
     * build it stops between two chunks sends nothing, nor does a worker that was ended.
     * The builds still open ended without a result, at their last message.
     */
    endBuilds() {
      for (const [key, build] of [...open]) close(key, false, build.seen)
    },

    /** Everything seen since the last take. */
    take() {
      const out = { spans, gpu, depth, texture, octree: builds, extracts }
      spans = []
      gpu = []
      depth = []
      texture = []
      builds = []
      extracts = 0
      return out
    },
  }
}
