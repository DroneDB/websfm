// What the bench sees of the app at work, without the app's help: the spans in which the
// page runs it, and, from the messages between the page and its workers, the octree
// builds, the backend each depth run and texture share used, and the GPU pass times a
// measurement run asks for. Plain objects in and out; the bench page connects it.

// The workers' jobs that begin an octree build (core/lod), and the one that ends a build
// split over the pool.
const OCTREE_FIRST = new Set(['buildLod', 'transformLod'])

export function createProbe({ now = Date.now, measureGpu = false } = {}) {
  let spans = [],
    gpu = [],
    depth = [],
    texture = [],
    builds = [],
    extracts = 0 // reads of points from an octree into memory
  const requests = new Map() // `worker:id` → { op, build }
  const open = new Map() // build key → { start, name of the octree }

  const close = (key, ok) => {
    const build = open.get(key)
    if (!build) return
    open.delete(key)
    builds.push({ name: build.name, startEpochMs: build.start, endEpochMs: now(), ok })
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
        build = input?.pool?.tmpDir ?? `${worker}:${id}`
        if (!open.has(build)) open.set(build, { start: now(), name: input?.name ?? null })
      } else if (op === 'finishLodPool' || op === 'buildLodChunk') build = input?.tmpDir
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
        const goesOn = data.ok && (op === 'buildLodChunk' || (OCTREE_FIRST.has(op) && result?.pooled))
        if (!goesOn) close(build, !!data.ok)
      }
      if (result?.gpuTimes) gpu.push({ worker, ...result.gpuTimes })
      if (op === 'computeDepthMaps' && result?.summary)
        depth.push({ backend: result.summary.backend, maps: result.summary.nMaps })
      if (op === 'textureVisibility' && result?.gpu) texture.push(result.gpu.state)
    },

    /** Octree builds under way. */
    openBuilds: () => open.size,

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
