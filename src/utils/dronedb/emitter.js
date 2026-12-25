export function createEmitter() {
  const listeners = new Map()
  return {
    /** @returns {() => void} removes the listener */
    on(type, listener) {
      const set = listeners.get(type) ?? new Set()
      listeners.set(type, set.add(listener))
      return () => set.delete(listener)
    },
    emit(type, payload) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(payload)
    },
  }
}
