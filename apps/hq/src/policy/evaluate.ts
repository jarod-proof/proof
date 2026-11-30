// The level, start and merge evaluators. Pure: facts in, a verdict out. A fact that is null, missing
// or unreadable is never read as "fine": every comparison below is written as the condition that
// ALLOWS, so NaN, null and a surprise fail closed.
import { HARD_CEILING, levelIndex, SIGNAL_CLASSES } from "./constants"
import { unlockReached } from "./readiness"
import { filesKnown, tierOf } from "./tiers"
import type {
  FounderDecisions,
  Level,
  MergeFacts,
  MergeVerdict,
  PolicyConfig,
  RefusalReason,
  SignalClass,
  StartFacts,
  StartVerdict,
  TierId,
  UnlockRow,
} from "./types"

const lowest = (...levels: Level[]): Level =>
  levels.reduce((a, b) => (levelIndex(b) < levelIndex(a) ? b : a))

/**
 * What a class may actually do: the policy's level, clamped by the code's hard ceiling, then the
 * founders' decisions, then readiness (auto_merge needs tier 3 reached; a null list is locked). A
 * config saved under an older, higher ceiling is clamped here, not trusted. `limitedBy` is the first
 * layer that lowered it; `policy` when the policy itself holds it below what is open; null when
 * nothing does.
 */
export function effectiveLevel(
  cls: SignalClass,
  policy: PolicyConfig,
  decisions: FounderDecisions,
  unlocks: UnlockRow[] | null,
): {
  level: Level
  limitedBy: "policy" | "hard_ceiling" | "founder_decision" | "readiness" | null
} {
  const known = (SIGNAL_CLASSES as readonly string[]).includes(cls)
  const stored = policy.autonomy?.[cls]
  if (!known || levelIndex(stored) < 0) return { level: "observe", limitedBy: "hard_ceiling" }
  const hard = HARD_CEILING[cls]
  const founder: Level =
    levelIndex(decisions.levelCeiling?.[cls]) < 0 ? "observe" : decisions.levelCeiling[cls]
  const readinessCap: Level = unlockReached(unlocks, "auto_merge_tier3") ? "auto_merge" : "open_pr"

  const afterHard = lowest(stored, hard)
  if (afterHard !== stored) return { level: afterHard, limitedBy: "hard_ceiling" }
  const afterFounder = lowest(afterHard, founder)
  if (afterFounder !== afterHard) return { level: afterFounder, limitedBy: "founder_decision" }
  const afterReadiness = lowest(afterFounder, readinessCap)
  if (afterReadiness !== afterFounder) return { level: afterReadiness, limitedBy: "readiness" }
  const open = lowest(hard, founder, readinessCap)
  return {
    level: afterReadiness,
    limitedBy: levelIndex(afterReadiness) < levelIndex(open) ? "policy" : null,
  }
}

const refuse = (reason: RefusalReason, message: string): StartVerdict => ({
  allowed: false,
  reason,
  message,
})

const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0

/**
 * Pinned origin table: every origin is refused when paused. founder_request and agent_claim are
 * refused ONLY then (budgets are charged when the attempt row is created, requested or running, never
 * again at a claim; a founder's request is not limited by class or budgets). agent_continue is refused
 * ONLY when paused. agent_start is limited by perDay and perItem and NOT by the class level (a level
 * limits policy_dispatch only). policy_dispatch needs effectiveLevel >= open_pr, the decision, the
 * flag, the budgets and the headroom reserve.
 */
export function evaluateStart(
  f: StartFacts,
  policy: PolicyConfig,
  decisions: FounderDecisions,
  unlocks: UnlockRow[] | null,
): StartVerdict {
  if (f.paused !== false) return refuse("paused", "Agents are paused")
  // The item's own limit counts only when it is a usable one (a whole number of at least 1). A limit
  // that is not (NaN, 0, a negative, a fraction, infinity: data that should not exist) never becomes
  // the `attemptLimit` of an allowed start: the answer falls back to the policy's, and the origins
  // that charge the per-item budget refuse below, fail closed.
  const given = f.itemAttemptLimit
  const usable = typeof given === "number" && Number.isInteger(given) && given >= 1
  const unusable = given !== null && !usable
  const itemLimit = usable ? Math.min(policy.attempts.perItem, given) : policy.attempts.perItem
  const allowed: StartVerdict = { allowed: true, attemptLimit: itemLimit }

  switch (f.origin) {
    case "founder_request":
    case "agent_claim":
    case "agent_continue":
      return allowed
    case "agent_start":
    case "policy_dispatch": {
      if (f.origin === "policy_dispatch") {
        const level = effectiveLevel(f.signalClass, policy, decisions, unlocks).level
        if (!(levelIndex(level) >= levelIndex("open_pr"))) {
          return refuse(
            "class_observe",
            `${String(f.signalClass)} is at Observe: agents do not start it on their own`,
          )
        }
        if (decisions.autoDispatch.allowed !== true) {
          return refuse(
            "auto_dispatch_not_decided",
            "The founders have not decided that agents may start attempts",
          )
        }
        if (policy.flags.autoDispatch !== true) {
          return refuse("auto_dispatch_flag_off", "Autonomous start is off in the policy")
        }
      }
      if (!(count(f.attemptsToday) && f.attemptsToday < policy.attempts.perDay)) {
        return refuse(
          "daily_attempts",
          `The daily limit of ${policy.attempts.perDay} attempts is used`,
        )
      }
      if (unusable) {
        return refuse(
          "item_attempts",
          "This item's attempt limit is not usable, so no attempt starts",
        )
      }
      if (!(count(f.itemAttemptsUsed) && f.itemAttemptsUsed < itemLimit)) {
        return refuse("item_attempts", `This item has used its ${itemLimit} attempts`)
      }
      if (f.origin === "policy_dispatch" && policy.headroomReservePercent > 0) {
        const headroom = f.headroomPercent
        if (!(typeof headroom === "number" && headroom > policy.headroomReservePercent)) {
          return refuse(
            "headroom_reserve",
            `The Eve spend cap is at its ${policy.headroomReservePercent}% reserve, or its headroom is unknown`,
          )
        }
      }
      return allowed
    }
    default:
      return refuse("policy_unreadable", "Unknown way of starting an attempt")
  }
}

const ids = (...reasons: (string | false)[]) => reasons.filter((r): r is string => r !== false)

/**
 * "policy" only if every condition holds, each failed one a reason (a RefusalReason id; the one
 * sentence when the founders have not decided auto-merge): not paused; factsFrom "github" (rows hq
 * built from agent writes never qualify); effectiveLevel(class) is auto_merge, so the hard ceiling, the
 * decisions and readiness apply; the decision and the flag; the tier is one the decision lists (tier2
 * never is, in this phase) and its readiness is reached; files known; CI; the reviewer's approval (the
 * one model-written fact); size; head.
 */
export function evaluateMerge(
  f: MergeFacts,
  policy: PolicyConfig,
  decisions: FounderDecisions,
  unlocks: UnlockRow[] | null,
): MergeVerdict {
  const known = filesKnown({ paths: f.paths, fileCount: f.fileCount })
  const tier: TierId = tierOf({ paths: f.paths, fileCount: f.fileCount }, policy)
  if (decisions.autoMerge.allowed !== true) {
    return { requires: "founder", tier, reasons: ["auto-merge is not enabled by the founders"] }
  }

  const reasons: string[] = []
  const fail = (reason: RefusalReason) => {
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  if (f.paused !== false) fail("paused")
  if (f.factsFrom !== "github") fail("facts_not_from_github")

  const level = effectiveLevel(f.signalClass, policy, decisions, unlocks)
  if (level.level !== "auto_merge")
    fail(level.limitedBy === "readiness" ? "readiness" : "class_not_auto_merge")
  if (policy.flags.autoMergeByPolicy !== true) fail("auto_merge_flag_off")

  const listed = decisions.autoMerge.tiers as string[]
  if (listed.includes("tier2")) fail("tier_not_allowed")
  if (!known) {
    fail("files_unknown")
  } else if (tier === "tier1") {
    fail("tier1")
  } else if (!listed.includes(tier) || tier === "tier2") {
    fail("tier_not_allowed")
  } else if (!unlockReached(unlocks, tier === "tier3" ? "auto_merge_tier3" : "auto_merge_tier2")) {
    fail("readiness")
  }

  if (f.ciAllPassed !== true) fail("ci_not_green")
  if (f.reviewerVerdict !== "approve") fail("reviewer_not_approved")
  if (
    !(
      typeof f.diffLines === "number" &&
      f.diffLines >= 0 &&
      f.diffLines <= policy.autoMerge.maxDiffLines
    )
  ) {
    fail("diff_too_large")
  }
  if (!(typeof f.headSha === "string" && f.headSha !== "" && f.reviewedHeadSha === f.headSha)) {
    fail("head_changed")
  }

  if (reasons.length > 0 || tier === "tier1") return { requires: "founder", tier, reasons }
  return {
    requires: "policy",
    tier: tier as "tier2" | "tier3",
    reasons: ids(
      "not_paused",
      "facts_from_github",
      "class_at_auto_merge",
      "flag_on",
      "tier_allowed",
      "files_known",
      "ci_green",
      "reviewer_approved",
      "diff_within_limit",
      "head_unchanged",
    ),
  }
}

/** A default answer to an open question, applied after the policy's minutes: only when decided and on. */
export function evaluateQuestionDefault(
  f: { minutesOpen: number; hasDefault: boolean; tier: TierId; paused: boolean },
  policy: PolicyConfig,
  decisions: FounderDecisions,
): { apply: true } | { apply: false; reason: RefusalReason } {
  if (f.paused !== false) return { apply: false, reason: "paused" }
  if (decisions.defaultAfterTimeout.allowed !== true)
    return { apply: false, reason: "default_not_decided" }
  if (policy.flags.defaultAfterTimeout !== true) return { apply: false, reason: "default_flag_off" }
  if (f.hasDefault !== true) return { apply: false, reason: "question_no_default" }
  if (f.tier === "tier1") return { apply: false, reason: "tier1" }
  if (!(typeof f.minutesOpen === "number" && f.minutesOpen >= policy.flags.defaultAfterMinutes)) {
    return { apply: false, reason: "too_soon" }
  }
  return { apply: true }
}

/** Autopilot is on only when agents start work on their own: decided, flagged, a class at open_pr or more, not paused. */
export function autopilotOf(
  policy: PolicyConfig,
  decisions: FounderDecisions,
  paused: boolean,
): { on: boolean; reason: string } {
  if (paused) return { on: false, reason: "Agents are paused" }
  const reachable = SIGNAL_CLASSES.some(
    (cls) =>
      levelIndex(lowest(policy.autonomy[cls], HARD_CEILING[cls], decisions.levelCeiling[cls])) >=
      levelIndex("open_pr"),
  )
  if (reachable && decisions.autoDispatch.allowed === true && policy.flags.autoDispatch === true) {
    return { on: true, reason: "Agents start work on their own under the policy" }
  }
  return { on: false, reason: "Agents start work only when a founder asks" }
}
