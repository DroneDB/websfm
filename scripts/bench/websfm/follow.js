// A run that follows the app (config `followApp`): each stage starts at once after the one
// before, as a workflow in the app does, while the octree of the dense cloud is still being
// built. What the bench does with a product (garbage collection, numbers, digests, files)
// waits for the end of the run. Plain Node.

/** The stages whose product is still there, as they made it, when all the stages are done. */
const KEPT = new Set(['detect', 'match', 'recon', 'depth', 'dense', 'dem', 'ortho', 'mesh', 'decimate', 'texture'])

/** Whether a config asks for it; from the command line the value is text. */
export const followsApp = (cfg) => !!cfg.followApp && cfg.followApp !== 'false'

/** Throws when a product of these stages would be replaced before the end of the run. */
export function checkFollowApp(stages, { variants } = {}) {
  if (variants?.length) throw new Error('followApp: a run of variants replaces its own matches and models')
  const seen = new Set()
  for (const [i, entry] of stages.entries()) {
    const stage = entry.split(':')[0]
    if (stage === 'export' || ((stage === 'reopen' || stage === 'openproject') && i === 0)) continue
    if (!KEPT.has(stage)) throw new Error(`followApp: the stage ${entry} cannot run in it`)
    if (seen.has(stage)) throw new Error(`followApp: the stage ${stage} runs twice, and the first result would be lost`)
    seen.add(stage)
  }
}
