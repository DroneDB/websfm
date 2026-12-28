import { shallowRef } from 'vue'
import { isStorageFull } from './opfs/base.js'
import { askToMove, clearStorageFullDecline, isAsking, storageAnswered } from './storageFull.js'

export const pendingPersistence = shallowRef(0)
export const persistenceFailures = shallowRef([])
const pending = new Set()
const failures = new Map()
const queues = new Map()
// Work that has yet to begin its writes (expectWrites).
const expected = new Set()

// Writes waiting for the storage-full question (askToMove), and saves waiting for another
// tracked one (`awaiting`), which can be one of these: the move waits for the other writes in
// flight, never for these, which wait for it.
const parked = new Set()
const lookers = new Set()
const lookAgain = () => lookers.forEach((look) => look())
// The writes in flight now, each settled or parked; or after a while, for one that waits for a
// parked one without `awaiting`.
const settleUnparked = () => {
  const writes = [...pending]
  const done = new Promise((resolve) => {
    const look = () => {
      if (writes.some((p) => pending.has(p) && !parked.has(p))) return
      lookers.delete(look)
      resolve()
    }
    lookers.add(look)
    look()
  })
  return [Promise.race([done, new Promise((resolve) => setTimeout(resolve, 15000))])]
}

/**
 * Register before the first await, including directory lookups and queued writes.
 * `work(awaiting)`: where it waits for a save that is tracked itself, it does so as
 * `await awaiting(save)`, so that the storage-full question does not wait for both.
 */
export function trackPersistence(key, work) {
  pendingPersistence.value++
  // Browser storage full: ask to move the project to a folder (utils/storageFull.js);
  // once it has moved, the write goes there. A write begun while the question is
  // open (the move's own index write among them) fails as it would without one, so it
  // never waits on the move it is part of; it stays a failed save, retried after the move.
  const duringQuestion = isAsking()
  const park = (on) => {
    if (on) parked.add(promise)
    else parked.delete(promise)
    lookAgain()
  }
  const awaiting = async (save) => {
    park(true)
    try {
      return await save
    } finally {
      park(false)
    }
  }
  const promise = Promise.resolve()
    .then(() => work(awaiting))
    .catch(async (error) => {
      if (!isStorageFull(error) || duringQuestion) throw error
      park(true)
      let moved
      try {
        moved = await askToMove({ settleFirst: settleUnparked })
      } finally {
        park(false)
      }
      if (!moved) throw error
      return work(awaiting)
    })
  pending.add(promise)
  promise
    .then(
      () => failures.delete(key),
      (error) => {
        failures.set(key, { key, error, retry: work })
      },
    )
    .finally(() => {
      pending.delete(promise)
      lookAgain()
      pendingPersistence.value--
      persistenceFailures.value = [...failures.values()]
      if (!failures.size) clearStorageFullDecline()
    })
  return promise
}

/**
 * Work that will write once its turn comes, such as a photo waiting to be copied: it counts
 * as pending, and flushPersistence() waits for it, from now until `work` settles. The
 * storage-full question does not wait for it, because such work may itself wait for the
 * answer. Its writes still go through trackPersistence, which records those that fail.
 * → `work`
 */
export function expectWrites(work) {
  pendingPersistence.value++
  expected.add(work)
  const done = () => {
    expected.delete(work)
    pendingPersistence.value--
  }
  work.then(done, done)
  return work
}

/** Begin `write` once no storage-full question is open; it counts as pending from now. */
export const writeOnceAnswered = (write) => expectWrites(storageAnswered().then(write))

export async function flushPersistence() {
  while (pending.size || expected.size) await Promise.allSettled([...pending, ...expected])
  if (failures.size)
    throw new Error(`Unsaved changes: ${[...failures.values()][0].error?.message ?? 'storage write failed'}`)
}

// → how many were forgotten.
function discardFailures(isGone) {
  const gone = [...failures.keys()].filter(isGone)
  for (const key of gone) failures.delete(key)
  if (gone.length) persistenceFailures.value = [...failures.values()]
  if (!failures.size) clearStorageFullDecline()
  return gone.length
}

/** Forget an operation only after its caller explicitly rolled back the edit. */
export function discardPersistenceFailure(key) {
  discardFailures((k) => k === key)
}

/** Forget the failed saves whose key begins with `prefix`: what they would write was deleted. */
export function discardFailuresUnder(prefix) {
  discardFailures((k) => k.startsWith(prefix))
}

/** The "Unsaved changes" card's Dismiss: forget every failed save (what it held stays in this session only). */
export function discardAllPersistenceFailures() {
  failures.clear()
  persistenceFailures.value = []
  clearStorageFullDecline()
}

/**
 * Forget the failed saves of a project that is no longer open (its id ends the key,
 * `<what>:<projectId>`); → how many. Leaving it, the user chose to go on without them
 * ("Unsaved changes"), and they can no longer be written: a retry of a document's save
 * would find another project open and write nothing, yet count as saved. Saves that are
 * no project's ('project-index') stay.
 */
export function discardProjectFailures(projectId) {
  const id = String(projectId)
  return discardFailures((key) => {
    const at = key.lastIndexOf(':')
    return at >= 0 && key.slice(at + 1) === id
  })
}

export async function retryPersistence() {
  for (const { key, retry } of [...failures.values()]) {
    if (failures.has(key)) await trackPersistence(key, retry).catch(() => {})
  }
  await flushPersistence()
}

/** Web Locks coordinate tabs; the fallback also serializes independent store instances. */
export function persistenceLock(key, work) {
  if (globalThis.navigator?.locks?.request) return navigator.locks.request(`websfm:${key}`, work)
  const previous = queues.get(key) ?? Promise.resolve()
  const run = previous.then(work, work)
  const tail = run.then(
    () => {},
    () => {},
  )
  queues.set(key, tail)
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

export function ignoreMissing(error) {
  if (error?.name !== 'NotFoundError') throw error
}
