import { describe, it, expect, vi } from 'vitest'
import { ref } from 'vue'
import { defaultSaveTarget } from '../../core/dronedb/saveTarget.js'

vi.mock('../exports/publishSet.js', () => ({ listPublishable: null, produceProduct: null }))
vi.mock('../../workers/computeClient.js', () => ({
  resetRun: () => {},
  runSignal: () => new AbortController().signal,
  stopRun: () => {},
}))

const { usePublish } = await import('./usePublish.js')
const { createDatasetClient } = await import('../../utils/dronedb/dataset.js')
const { createUploader } = await import('../../utils/dronedb/uploads.js')
const { fakeApi, json, uploadRoute } = await import('../../utils/dronedb/fakeRegistry.testutil.js')

const FOLDER = 'local_processing/Block'
const PRODUCTS = {
  dsm: ['dsm.tif'],
  cloud: ['point_cloud.laz'],
  mesh: ['websfm_model/model.geo.json', 'websfm_model/model.obj'],
}

// A Registry with the files of `existing`. `refuse(path)` answers an upload in its place.
function setup({
  kinds = Object.keys(PRODUCTS),
  existing = [],
  refuse = () => null,
  chunkBytes,
  hold,
  gcp = null,
  projectName = 'Block',
} = {}) {
  const server = uploadRoute()
  for (const path of existing) server.files.set(path, new Uint8Array([1]))
  const sent = []
  const deleted = []
  const route = async (call) => {
    if (call.url.endsWith('/search')) {
      const [folder, name] = [call.body.get('path'), call.body.get('query')]
      const path = `${folder}/${name}`
      return json(200, server.files.has(path) ? [{ path }] : [])
    }
    if (call.method === 'DELETE') deleted.push(call.url)
    const path = call.body?.get?.('path')
    if (path && call.method === 'POST') {
      const overwrite = call.body.get('overwrite') === 'true'
      sent.push({ path, overwrite })
      const refused = refuse(path, overwrite)
      if (refused) return refused
      if (hold) await hold(call)
    }
    return server.route(call)
  }
  const { api, sleep } = fakeApi(route)
  const session = { paused: false, on: () => () => {}, continue: () => {} }
  const droneDb = {
    session,
    link: ref({ org: 'acme', ds: 'site' }),
    uploader: createUploader({ api, sleep, ...(chunkBytes && { chunkBytes, singleLimit: 0 }) }),
    datasetClient: () => createDatasetClient({ api, org: 'acme', ds: 'site' }),
  }
  const produced = []
  const publish = usePublish({
    droneDb,
    projects: { currentProjectName: projectName },
    list: async () =>
      kinds.map((kind) => ({
        kind,
        productId: kind,
        name: kind,
        files: PRODUCTS[kind],
        available: true,
        selected: true,
      })),
    produce: async ({ kind }) => {
      produced.push(kind)
      return PRODUCTS[kind].map((path) => ({ path, blob: new Blob([`${kind} ${path}`]) }))
    },
    gcpList: async () => gcp,
    log: () => {},
  })
  const paths = () => sent.map((s) => s.path.slice(FOLDER.length + 1))
  return { publish, server, sent, paths, deleted, produced }
}

const until = (test) => vi.waitFor(() => expect(test()).toBe(true))
const states = (publish) => Object.fromEntries(publish.rows.value.map((r) => [r.id.split(':')[1], r.state]))

describe('publishing to a dataset', () => {
  it.each(['Quarry/July', 'a: b', '..', ''])('offers for "%s" the folder it is saved in', async (projectName) => {
    const { publish } = setup({ projectName })
    await publish.load()
    expect(publish.folderText.value).toBe(defaultSaveTarget(projectName, null).folder)
    expect(publish.folderValid.value).toBe(true)
  })

  it('sends the products one at a time, the sidecar before the mesh, then the GCP list, and links the folder', async () => {
    const { publish, paths, sent, server } = setup({ gcp: { text: 'EPSG:32633\n', points: 1, marks: 1 } })
    await publish.load()
    await publish.publish()
    expect(paths()).toEqual([...PRODUCTS.dsm, ...PRODUCTS.cloud, ...PRODUCTS.mesh, 'gcp_list.txt'])
    expect(new TextDecoder().decode(server.files.get(`${FOLDER}/gcp_list.txt`))).toBe('EPSG:32633\n')
    expect(sent.some((s) => s.overwrite)).toBe(false)
    expect(publish.published.value).toBe(true)
    expect(publish.folderLink.value).toBe('/r/acme/site/files/local_processing/Block')
  })

  it.each([
    ['replace', 'dsm', 'dsm.tif', ['dsm.tif'], true],
    ['new', 'dsm', 'dsm.tif', ['dsm_2.tif'], false],
    ['replace', 'mesh', 'websfm_model/model.obj', PRODUCTS.mesh, true],
    ['new', 'mesh', 'websfm_model/model.obj', PRODUCTS.mesh.map((f) => `mesh_2/${f}`), false],
  ])('asks before a file that is there, and on "%s" writes the %s accordingly', async (...row) => {
    const [choice, kind, there, expected, overwrite] = row
    const { publish, paths, sent } = setup({ kinds: [kind], existing: [`${FOLDER}/${there}`] })
    await publish.load()
    const done = publish.publish()
    await until(() => publish.phase.value === 'conflict')
    expect(sent).toEqual([])
    publish.answer({ [kind]: choice })
    await done
    expect(paths()).toEqual(expected)
    expect(sent.every((s) => s.overwrite === overwrite)).toBe(true)
  })

  it('does not offer to replace a mesh with a sidecar by one without', async () => {
    PRODUCTS.local = ['websfm_model/model.obj']
    const { publish } = setup({ kinds: ['local'], existing: [`${FOLDER}/websfm_model/model.geo.json`] })
    await publish.load()
    const done = publish.publish()
    await until(() => publish.phase.value === 'conflict')
    expect(publish.conflicts.value[0].canReplace).toBe(false)
    publish.cancel()
    await done
    expect(publish.phase.value).toBe('setup')
    delete PRODUCTS.local
  })

  it('goes on after a failure and retries only what failed, without the mesh before its sidecar', async () => {
    let broken = true
    const { publish, paths, sent, produced } = setup({
      refuse: (path) => (broken && /laz$|geo\.json$/.test(path) ? json(400, { detail: 'No room here' }) : null),
    })
    await publish.load()
    await publish.publish()
    expect(states(publish)).toEqual({
      'dsm.tif': 'done',
      'point_cloud.laz': 'failed',
      'websfm_model/model.geo.json': 'failed',
      'websfm_model/model.obj': 'failed',
    })
    expect(publish.rows.value[1].reason).toContain('No room here')
    expect(paths()).not.toContain('websfm_model/model.obj')

    broken = false
    sent.length = 0
    produced.length = 0
    await publish.retryFailed()
    expect(paths()).toEqual([...PRODUCTS.cloud, ...PRODUCTS.mesh])
    expect(produced).toEqual(['cloud', 'mesh'])
    expect(publish.published.value).toBe(true)
  })

  it('asks again when the server says that a file appeared meanwhile', async () => {
    let first = true
    const { publish, sent } = setup({
      kinds: ['dsm'],
      refuse: (path) => {
        if (!first) return null
        first = false
        return json(409, { detail: 'There already', conflictPath: path })
      },
    })
    await publish.load()
    const done = publish.publish()
    await until(() => publish.phase.value === 'conflict')
    publish.answer({ dsm: 'new' })
    await done
    expect(sent).toEqual([
      { path: `${FOLDER}/dsm.tif`, overwrite: false },
      { path: `${FOLDER}/dsm_2.tif`, overwrite: false },
    ])
  })

  it('removes the chunks of the upload a cancel stops', async () => {
    let release
    const held = new Promise((resolve) => (release = resolve))
    let chunks = 0
    const { publish, deleted, sent } = setup({
      kinds: ['dsm', 'cloud'],
      chunkBytes: 4,
      hold: () => (++chunks === 2 ? held : null),
    })
    await publish.load()
    const done = publish.publish()
    await until(() => chunks === 2)
    publish.cancel()
    release()
    await done
    expect(deleted).toHaveLength(1)
    expect(sent.every((s) => s.path.endsWith('dsm.tif'))).toBe(true)
    expect(states(publish)).toEqual({ 'dsm.tif': 'failed', 'point_cloud.laz': 'failed' })
  })
})
