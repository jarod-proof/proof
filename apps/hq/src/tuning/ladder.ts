// The earned-autonomy ladder for one class: how close it is to its next level, or to a demotion.
import { HARD_CEILING } from "../policy/constants"
import type { SignalClass } from "../policy/constants"
import { effectiveLevel } from "../policy/evaluate"
import { unlockReached } from "../policy/readiness"
import type { FounderDecisions, Level, PolicyConfig, UnlockRow } from "../policy/types"
import { DEMOTE, PROMOTE_AFTER } from "./constants"
import type { LadderEntry, LadderItem } from "./types"

const LABELS: Record<SignalClass, string> = {
  github_issue: "GitHub issues",
  ci_failure: "CI failures",
  manual: "Manual",
  sentry: "Sentry",
  posthog: "PostHog",
  readiness_setup: "Readiness setup",
}
const NEXT: Record<Level, Level | null> = {
  observe: "open_pr",
  open_pr: "auto_merge",
  auto_merge: null,
}
const LEVEL_INDEX: Record<Level, number> = { observe: 0, open_pr: 1, auto_merge: 2 }
const COUNTED_MAX = 20

type Blocker = LadderEntry["blockedBy"]

export function ladderOf(i: {
  cls: SignalClass
  policy: PolicyConfig
  decisions: FounderDecisions
  unlocks: UnlockRow[] | null
  connected: boolean
  items: LadderItem[]
}): LadderEntry {
  const { cls, policy, decisions, unlocks, connected } = i
  const eff = effectiveLevel(cls, policy, decisions, unlocks)
  const label = LABELS[cls] ?? cls

  const base = {
    cls,
    label,
    connected,
    demotionDue: false,
    anchorItemId: null,
    counted: [] as LadderEntry["counted"],
  }

  // Exhaustive over the layer that limited the level.
  let fixedCeiling = false
  let layerBlock: Blocker = null
  switch (eff.limitedBy) {
    case "hard_ceiling":
      fixedCeiling = true
      break
    case "founder_decision":
      layerBlock = "founder_decision"
      break
    case "readiness":
      layerBlock = "readiness"
      break
    case "policy":
    case null:
      break
    default: {
      const never: never = eff.limitedBy
      throw new Error(`unknown limit ${String(never)}`)
    }
  }

  // A next level above the code's hard ceiling is never promotable, whatever else allows it.
  const ceiling = HARD_CEILING[cls]
  const stepUp = NEXT[eff.level]
  if (stepUp !== null && ceiling !== undefined && LEVEL_INDEX[stepUp] > LEVEL_INDEX[ceiling]) {
    fixedCeiling = true
  }

  if (fixedCeiling) {
    return {
      ...base,
      level: eff.level,
      nextLevel: null,
      rule: `Fixed ceiling: ${cls} can never go above ${HARD_CEILING[cls] ?? "observe"}, whatever is decided`,
      progress: { have: 0, need: 0, label: "Fixed ceiling" },
      eligible: false,
      blockedBy: "founder_decision",
    }
  }

  const level = eff.level
  const nextLevel = NEXT[level]
  const newestFirst = [...i.items].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

  // The blocker on the next step: a layer that already lowered the level, else the ceilings above it.
  let blockedBy: Blocker = layerBlock
  if (blockedBy === null && nextLevel !== null) {
    const founder = decisions.levelCeiling?.[cls]
    if (founder === undefined || LEVEL_INDEX[nextLevel] > (LEVEL_INDEX[founder] ?? -1)) {
      blockedBy = "founder_decision"
    } else if (nextLevel === "auto_merge" && !unlockReached(unlocks, "auto_merge_tier3")) {
      blockedBy = "readiness"
    }
  }

  const finish = (
    have: number,
    need: number,
    progressLabel: string,
    rule: string,
    counted: LadderItem[],
    demotionDue: boolean,
  ): LadderEntry => {
    if (!connected) {
      return {
        ...base,
        level,
        nextLevel,
        rule,
        progress: { have: 0, need, label: "Not connected" },
        eligible: false,
        blockedBy,
      }
    }
    const shown = counted.slice(0, COUNTED_MAX)
    return {
      ...base,
      level,
      nextLevel,
      rule,
      progress: { have, need, label: progressLabel },
      eligible: nextLevel !== null && have >= need && blockedBy === null,
      blockedBy,
      demotionDue,
      anchorItemId: shown[0]?.itemId ?? null,
      counted: shown.map((it) => ({ displayId: it.displayId, prNumber: it.prNumber })),
    }
  }

  if (level === "observe") {
    const need = PROMOTE_AFTER.observe
    const run: LadderItem[] = []
    for (const it of newestFirst) {
      if (!it.hadFixAttempt && !it.stopped) continue // not decided yet
      if (!it.hadFixAttempt || it.stopped) break
      run.push(it)
      if (run.length >= need) break
    }
    return finish(
      run.length,
      need,
      `${run.length} of ${need}`,
      `Open PR after ${need} correct detections in a row: a fix attempt, never stopped`,
      run,
      false,
    )
  }

  if (level === "open_pr") {
    const need = PROMOTE_AFTER.open_pr
    const run: LadderItem[] = []
    for (const it of newestFirst) {
      if (it.merged && it.reopenedAfterMerge) break
      if (it.open || !it.merged) continue
      run.push(it)
      if (run.length >= need) break
    }
    return finish(
      run.length,
      need,
      `${run.length} of ${need}`,
      `Auto-merge after ${need} clean merges in a row: done, never reopened`,
      run,
      false,
    )
  }

  // auto_merge: the newest outcomes are merges that finished or were reopened.
  const outcomes = newestFirst
    .filter((it) => it.merged && (it.reopenedAfterMerge || !it.open))
    .slice(0, DEMOTE.windowItems)
  const reopens = outcomes.filter((it) => it.reopenedAfterMerge).length
  return finish(
    reopens,
    DEMOTE.reopens,
    `${reopens} of ${DEMOTE.reopens} used`,
    `Back to Open PR when ${DEMOTE.reopens} of the newest ${DEMOTE.windowItems} merges are reopened`,
    outcomes,
    reopens >= DEMOTE.reopens,
  )
}
