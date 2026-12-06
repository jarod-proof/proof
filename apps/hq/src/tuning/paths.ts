// Which settings an experiment may change. The candidate list is the system save whitelist itself
// (reused, never copied); an experiment path is a candidate something actually enforces.
import { SYSTEM_SAVE_PATHS } from "../policy/constants"
import type { FounderDecisions } from "../policy/types"
import type { PolicyEnforcement } from "./types"

export { classifyChange, isWidening } from "../policy/widening"

/** Static: the rule in EXPERIMENT_PATHS_RULE (replay accepts these). */
export function isCandidatePath(path: string): boolean {
  return SYSTEM_SAVE_PATHS.includes(path)
}

/** A candidate whose setting something enforces under `ctx`. */
export function isExperimentPath(
  path: string,
  ctx: { enforcement: PolicyEnforcement; decisions: FounderDecisions },
): boolean {
  if (!isCandidatePath(path)) return false
  const { enforcement: e, decisions } = ctx
  switch (path) {
    case "attempts.perItem":
    case "attempts.perDay":
      return true
    case "attempts.turnLimit":
      return e.turnLimit === "enforced"
    case "attempts.timeoutMinutes":
      return e.timeoutMinutes === "enforced"
    case "headroomReservePercent":
      return e.headroomReserve === "enforced"
    case "autoMerge.maxDiffLines":
      return decisions.autoMerge.allowed === true
    default:
      return path.startsWith("autonomy.") && e.autonomy === "enforced"
  }
}
