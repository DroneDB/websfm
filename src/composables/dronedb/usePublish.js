// "Publish to DroneDB": the products of the open project, and its GCP marks, into the
// dataset the project came from. One product is made at a time and its files are sent in
// the order it gives them; a file that is there already is replaced only when the user
// says so. The files of one product are one unit: they are replaced or renamed together,
// and after a failure the rest of the unit waits, so a mesh never arrives without its
// sidecar.
import { computed, markRaw, ref } from 'vue'
import { datasetPath, cleanFolder, isPublishFolder } from '../../core/dronedb/publishRules.js'
import { GCP_LIST_FILE, probedFiles, replacingLeavesSidecar, variantFile } from '../../core/dronedb/publishRules.js'
import { defaultFolder } from '../../core/dronedb/saveTarget.js'
import { hubFolderLink } from '../../core/dronedb/urls.js'
import { MESH_SIDECAR } from '../../core/products/publishPlan.js'
import { writeGcpList } from '../../core/io/gcpListWriter.js'
import { ensureProjection, projDefinition } from '../../core/crs.js'
import { formatBytes } from '../../core/formatBytes.js'
import { useGcpsStore } from '../../stores/useGcpsStore.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { DroneDbError, isAbort } from '../../utils/dronedb/errors.js'
import { resetRun, runSignal, stopRun } from '../../workers/computeClient.js'
import { listPublishable, produceProduct } from '../exports/publishSet.js'
import { t } from '../useI18n.js'
import { useLog } from '../useLog.js'
import { useDroneDb } from './useDroneDb.js'
import { uploadReasonText } from './useUploadTexts.js'

// New names tried for a unit before giving up.
const MOST_VARIANTS = 50

// The refusals of exports/publishSet.js, worded in dronedbPublish.unavailable.
const PRODUCT_CODES = new Set(['removed', 'no-crs', 'no-file', 'crs-not-writable', 'crs-geographic', 'imported'])

/**
 * The project's GCP marks as a gcp_list.txt: null without marks, `{ error }` when the
 * format cannot hold them, else what writeGcpList returns.
 */
export async function projectGcpList() {
  const { gcps } = useGcpsStore()
  if (!gcps.some((g) => g.observations?.some((o) => Number.isFinite(o.px)))) return null
  const crs = useProjectsStore().currentCrs
  try {
    if (crs !== 'local') await ensureProjection(crs)
    const written = writeGcpList({ gcps, images: useImagesStore().images, crs, def: projDefinition(crs) })
    return written.marks ? written : null
  } catch (error) {
    return { error }
  }
}

const fileOf = (name) => ({ name, state: 'waiting', bytes: 0, sent: 0, failure: null, blob: null, upload: null })
const unitOf = (key, name, files, product = null) => ({
  key,
  name,
  product,
  files: files.map(fileOf),
  variant: 0,
  overwrite: false,
  checked: false,
})

const unsent = (unit) => unit.files.filter((f) => f.state !== 'done')

/** What a thrown error says about the files it stopped. */
function failureOf(error) {
  if (isAbort(error) || error.kind === 'cancelled') return { reason: 'cancelled' }
  if (error instanceof DroneDbError) return { reason: error.kind, message: error.message }
  if (PRODUCT_CODES.has(error.code)) return { reason: 'product', code: error.code, message: error.message }
  return { reason: 'produce', message: error.message }
}

function failureText(failure) {
  if (failure.reason === 'notSent') return t('dronedbPublish.failure.notSent', { name: failure.after })
  if (failure.reason === 'produce') return t('dronedbPublish.failure.produce', { message: failure.message })
  if (failure.reason === 'product') return t(`dronedbPublish.unavailable.${failure.code}`)
  return uploadReasonText(failure)
}

export function usePublish({
  droneDb = useDroneDb(),
  projects = useProjectsStore(),
  list = listPublishable,
  produce = produceProduct,
  gcpList = projectGcpList,
  log = useLog().log,
} = {}) {
  /** 'loading' | 'setup' | 'checking' | 'conflict' | 'uploading' | 'done' */
  const phase = ref('loading')
  const loadError = ref('')
  const items = ref([])
  /** Which kinds the user publishes. */
  const selected = ref({})
  const folderText = ref('')
  const gcp = ref(null)
  const withGcp = ref(false)
  const units = ref([])
  const conflicts = ref([])
  /** The product being made, by name, or ''. */
  const making = ref('')
  const publishedFolder = ref('')
  const sessionEnded = ref(droneDb.session.paused)

  let target = null // { org, ds, client } of the running or last publication
  let controller = null
  let producing = false
  let answerWith = null
  let disposed = false
  const unsubscribe = ['expired', 'user-changed', 'resumed'].map((event) =>
    droneDb.session.on(event, () => (sessionEnded.value = droneDb.session.paused)),
  )

  const link = computed(() => droneDb.link.value)
  const folder = computed(() => cleanFolder(folderText.value))
  const folderValid = computed(() => isPublishFolder(folder.value))
  const chosen = computed(() => items.value.filter((i) => i.available && selected.value[i.kind]))
  const gcpWritten = computed(() => (gcp.value && !gcp.value.error ? gcp.value : null))
  const canPublish = computed(
    () => !!link.value && folderValid.value && (chosen.value.length > 0 || (withGcp.value && !!gcpWritten.value)),
  )
  const running = computed(() => ['checking', 'conflict', 'uploading'].includes(phase.value))
  const rows = computed(() =>
    units.value.flatMap((unit) =>
      unit.files.map((file) => ({
        id: `${unit.key}:${file.name}`,
        label: datasetPath(publishedFolder.value, variantFile(file.name, unit.variant)),
        bytes: file.bytes,
        sent: file.sent,
        state: file.state === 'sending' && sessionEnded.value ? 'paused' : file.state,
        reason: file.failure ? failureText(file.failure) : '',
      })),
    ),
  )
  const published = computed(() => units.value.length > 0 && units.value.every((u) => !unsent(u).length))
  const folderLink = computed(() =>
    phase.value === 'done' && rows.value.some((r) => r.state === 'done')
      ? hubFolderLink(target.org, target.ds, publishedFolder.value)
      : '',
  )

  async function load() {
    try {
      items.value = await list()
      selected.value = Object.fromEntries(items.value.map((i) => [i.kind, i.selected]))
      folderText.value = defaultFolder(projects.currentProjectName)
      gcp.value = await gcpList()
      withGcp.value = !!gcpWritten.value
    } catch (error) {
      loadError.value = error.message
    }
    phase.value = 'setup'
  }

  // ── What is there already ───────────────────────────────────────────────────

  const targetPath = (file, variant) => datasetPath(publishedFolder.value, variantFile(file, variant))

  /** The files of the unit (by their own names) that the dataset has under a variant. */
  async function existingFiles(unit, variant, signal) {
    const found = []
    for (const file of probedFiles(unit.files.map((f) => f.name)))
      if (await target.client.entry(targetPath(file, variant), { signal })) found.push(file)
    return found
  }

  async function freeVariant(unit, signal) {
    for (let n = Math.max(2, unit.variant + 1); n < MOST_VARIANTS; n++)
      if (!(await existingFiles(unit, n, signal)).length) return n
    throw new DroneDbError('exists', t('dronedbPublish.failure.noFreeName'))
  }

  /** The question to ask about a unit, or null when nothing of it is in the way. */
  async function conflictOf(unit, signal, refusedPath = null) {
    const existing = await existingFiles(unit, unit.variant, signal)
    unit.checked = true
    const paths = new Set(existing.map((file) => targetPath(file, unit.variant)))
    if (refusedPath) paths.add(refusedPath)
    if (!paths.size) return null
    const variant = await freeVariant(unit, signal)
    const mesh = probedFiles(unit.files.map((f) => f.name)).includes(MESH_SIDECAR)
    return {
      key: unit.key,
      name: unit.name,
      existing: [...paths],
      variant,
      renamed: unit.files.map((f) => targetPath(f.name, variant)),
      mesh,
      canReplace: !replacingLeavesSidecar(
        unit.files.map((f) => f.name),
        existing,
      ),
    }
  }

  /** Ask the user; → { [unit key]: 'replace' | 'new' }, or null when cancelled. */
  function ask(questions, signal) {
    if (signal.aborted) return Promise.resolve(null)
    conflicts.value = questions
    const before = phase.value
    phase.value = 'conflict'
    return new Promise((resolve) => {
      answerWith = (choices) => {
        answerWith = null
        conflicts.value = []
        phase.value = before
        resolve(choices)
      }
    })
  }

  const answer = (choices) => answerWith?.(choices)

  async function apply(unit, conflict, choice) {
    if (choice === 'replace' && conflict.canReplace) {
      unit.overwrite = true
      return
    }
    // Under a new name all files of the unit go again, those already sent too.
    for (const file of unit.files) {
      await file.upload?.discard()
      Object.assign(file, { state: 'waiting', sent: 0, failure: null, upload: null })
    }
    unit.variant = conflict.variant
    unit.overwrite = false
  }

  // ── Sending ─────────────────────────────────────────────────────────────────

  async function makeFiles(unit) {
    if (unit.files.every((f) => f.state === 'done' || f.blob)) return
    making.value = unit.name
    let made
    if (!unit.product) made = [{ path: GCP_LIST_FILE, blob: new Blob([gcpWritten.value.text], { type: 'text/plain' }) }]
    else {
      // The app's run signal and Cancel end the worker's job too.
      resetRun()
      producing = true
      try {
        made = await produce(unit.product, { signal: runSignal() })
      } finally {
        producing = false
        resetRun()
      }
    }
    making.value = ''
    // What was made is the truth, in the order to send it.
    unit.files = made.map(({ path, blob }) => ({
      ...(unit.files.find((f) => f.name === path) ?? fileOf(path)),
      blob,
      bytes: blob.size,
    }))
  }

  async function sendFile(unit, file, signal) {
    const path = targetPath(file.name, unit.variant)
    const { org, ds } = target
    const as = `${path}\n${unit.overwrite}`
    if (file.upload && file.sentAs !== as) {
      await file.upload.discard()
      file.upload = null
    }
    file.upload ??= markRaw(
      droneDb.uploader.upload({
        org,
        ds,
        path,
        source: file.blob,
        overwrite: unit.overwrite,
        onProgress: ({ sent }) => (file.sent = sent),
      }),
    )
    file.sentAs = as
    file.state = 'sending'
    file.failure = null
    const result = await file.upload.run({ signal })
    // Only an upload that can go on keeps its chunks on the server.
    if (!result.retryable) file.upload = null
    return result
  }

  // A unit keeps its files in memory only while one of them has an upload to go on with.
  function release(unit) {
    if (unsent(unit).some((f) => f.upload)) return
    for (const file of unit.files) file.blob = null
  }

  function fail(unit, failure, culprit = null) {
    for (const file of unsent(unit)) {
      file.state = 'failed'
      file.failure = culprit && file !== culprit ? { reason: 'notSent', after: culprit.name } : failure
    }
    release(unit)
    if (failure.reason === 'cancelled') return
    const what = culprit ? targetPath(culprit.name, unit.variant) : unit.name
    log(`Publishing "${what}" failed: ${failure.message || failure.code || failure.reason}`, 'error', 'Export')
  }

  async function sendUnit(unit, signal) {
    if (!unit.checked) {
      const conflict = await conflictOf(unit, signal)
      if (conflict) {
        const choices = await ask([conflict], signal)
        if (!choices) return cancel()
        await apply(unit, conflict, choices[unit.key])
      }
    }
    await makeFiles(unit)
    for (let i = 0; i < unit.files.length; i++) {
      const file = unit.files[i]
      if (file.state === 'done') continue
      signal.throwIfAborted()
      const result = await sendFile(unit, file, signal)
      if (result.ok) {
        file.state = 'done'
        file.sent = file.bytes
        continue
      }
      // Someone else wrote the file since it was looked up: asked again, never replaced.
      if (result.reason === 'exists' && !unit.overwrite) {
        file.state = 'waiting'
        const conflict = await conflictOf(unit, signal, result.conflictPath ?? targetPath(file.name, unit.variant))
        const choices = await ask([conflict], signal)
        if (!choices) return cancel()
        await apply(unit, conflict, choices[unit.key])
        await makeFiles(unit)
        i = -1
        continue
      }
      fail(unit, result, file)
      return
    }
    release(unit)
  }

  async function send(list, signal) {
    phase.value = 'uploading'
    for (const unit of list) {
      if (signal.aborted) return
      try {
        await sendUnit(unit, signal)
      } catch (error) {
        making.value = ''
        fail(unit, failureOf(error))
      }
    }
  }

  /** Cancelled: nothing of an unfinished upload stays on the server. */
  async function giveUp() {
    for (const unit of units.value) {
      for (const file of unsent(unit)) {
        const { upload } = file
        Object.assign(file, { state: 'failed', failure: { reason: 'cancelled' }, upload: null })
        await upload?.discard()
      }
      release(unit)
    }
    log('Publishing to DroneDB cancelled', 'info', 'Export')
  }

  function summarize(startedAt) {
    const files = units.value.flatMap((u) => u.files)
    const done = files.filter((f) => f.state === 'done')
    const size = formatBytes(done.reduce((n, f) => n + f.bytes, 0))
    const where = `DroneDB folder "${publishedFolder.value}"`
    if (done.length === files.length) {
      const seconds = ((performance.now() - startedAt) / 1000).toLocaleString('en', { maximumFractionDigits: 1 })
      log(`Published ${done.length} files (${size}) to ${where} in ${seconds} s`, 'success', 'Export')
    } else log(`Publishing ended: ${done.length} of ${files.length} files are in ${where}`, 'info', 'Export')
  }

  async function run(work) {
    const startedAt = performance.now()
    controller = new AbortController()
    const { signal } = controller
    try {
      await work(signal)
    } catch (error) {
      if (!signal.aborted) throw error
    }
    making.value = ''
    // Before anything was sent, a cancel only goes back to the choice.
    if (signal.aborted && phase.value === 'checking') phase.value = 'setup'
    if (phase.value === 'setup') units.value = []
    else {
      if (signal.aborted) await giveUp()
      else summarize(startedAt)
      phase.value = 'done'
    }
    controller = null
  }

  async function publish() {
    if (!canPublish.value || running.value) return
    const { org, ds } = link.value
    target = { org, ds, client: droneDb.datasetClient() }
    publishedFolder.value = folder.value
    units.value = chosen.value.map((i) => unitOf(i.kind, i.name, i.files, { kind: i.kind, productId: i.productId }))
    if (withGcp.value && gcpWritten.value) units.value.push(unitOf('gcp', GCP_LIST_FILE, [GCP_LIST_FILE]))
    log(
      `Publishing ${units.value.map((u) => `"${u.name}"`).join(', ')} to DroneDB folder "${folder.value}"`,
      'info',
      'Export',
    )
    phase.value = 'checking'
    await run(async (signal) => {
      const questions = []
      for (const unit of units.value) {
        try {
          const conflict = await conflictOf(unit, signal)
          if (conflict) questions.push(conflict)
        } catch (error) {
          if (signal.aborted) throw error
          fail(unit, failureOf(error))
        }
      }
      if (signal.aborted) return
      if (questions.length) {
        const choices = await ask(questions, signal)
        if (!choices) {
          phase.value = 'setup'
          return
        }
        for (const conflict of questions)
          await apply(
            units.value.find((u) => u.key === conflict.key),
            conflict,
            choices[conflict.key],
          )
      }
      // Those whose lookup failed wait for Retry failed.
      await send(
        units.value.filter((u) => u.files.every((f) => f.state !== 'failed')),
        signal,
      )
    })
  }

  async function retryFailed() {
    if (running.value) return
    const left = units.value.filter((u) => unsent(u).length)
    for (const unit of left) for (const file of unsent(unit)) Object.assign(file, { state: 'waiting', failure: null })
    phase.value = 'uploading'
    await run((signal) => send(left, signal))
  }

  function cancel() {
    if (!controller || controller.signal.aborted) return
    controller.abort()
    if (producing) stopRun()
    answerWith?.(null)
  }

  function continueSession() {
    droneDb.session.continue()
    sessionEnded.value = droneDb.session.paused
  }

  /** The dialog closes: stop, and leave no unfinished upload behind. */
  function dispose() {
    if (disposed) return
    disposed = true
    for (const off of unsubscribe) off()
    if (controller) cancel()
    else for (const unit of units.value) for (const file of unit.files) file.upload?.discard()
  }

  return {
    phase,
    running,
    loadError,
    link,
    items,
    selected,
    folderText,
    folderValid,
    gcp,
    withGcp,
    canPublish,
    conflicts,
    making,
    rows,
    published,
    folderLink,
    sessionEnded,
    load,
    publish,
    answer,
    cancel,
    retryFailed,
    continueSession,
    dispose,
  }
}
