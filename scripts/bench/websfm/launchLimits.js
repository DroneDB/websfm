// Config `launchLimits`: a run in a project with the limits of a launch from the Hub. The app
// gives a step of such a project less than one with the same budget from Settings ▸ Compute
// (composables/useComputeSettings.js runtimeBudget), so a memory test needs them to speak for it.
import { workingBytesFor } from '../../../src/core/memLedger.js'

const GiB = 1024 ** 3
const FIELDS = ['memBudgetGb', 'maxGigapixels', 'detail', 'meshQuality', 'maxDetail']

/** The limits of the config, checked; null without them. `newProject`: the run makes its project. */
export function readLaunchLimits({ launchLimits: limits, memBudgetGb, memBudgetScope }, { newProject }) {
  if (!limits) return null
  const missing = FIELDS.filter((k) => limits[k] == null)
  const unknown = Object.keys(limits).filter((k) => !FIELDS.includes(k))
  if (missing.length || unknown.length)
    throw new Error(`launchLimits takes ${FIELDS.join(', ')} (missing: ${missing}; unknown: ${unknown})`)
  if (memBudgetGb || memBudgetScope)
    throw new Error('launchLimits has the memory budget of the run: remove memBudgetGb and memBudgetScope')
  if (!newProject) throw new Error('launchLimits is for a run that makes its project, not one that opens one')
  return limits
}

/** The line that says what a step may use, or an error when it is not what a launch gives. */
export function checkLaunchStep({ memBudgetGb }, stepBytes) {
  const [got, wanted] = [stepBytes, workingBytesFor(memBudgetGb * GiB)].map((b) => +(b / GiB).toFixed(2))
  if (got !== wanted)
    throw new Error(`launchLimits: a step may use ${got} GiB, and a launch with ${memBudgetGb} GB gives ${wanted}`)
  return `== launch limits: ${memBudgetGb} GB for the tab, ${got} GiB a step`
}
