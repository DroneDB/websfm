// The Hub build has no example projects: its photos come from a DroneDB dataset.
export const EXAMPLES = {}

export function downloadExample() {
  return Promise.reject(new Error('This build has no example projects'))
}
