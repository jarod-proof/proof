// The deterministic tuner: rules over the last week's facts, no model. A candidate is a proposal a
// founder decides; nothing here saves anything.
import { ATTEMPT_BOUNDS } from "../policy/constants"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import type { SdlcView } from "../metrics/types"
import { TUNER_MIN_APPROVED, TUNER_MIN_REFUSED_ITEMS, TUNER_PER_DAY_STEP } from "./constants"
import { isExperimentPath } from "./paths"
import type { PolicyEnforcement, TunerCandidate } from "./types"

const keyOf = (path: string, before: unknown, after: unknown): string =>
  `tuner:${path}:${String(before)}-${String(after)}`

export function tunerRules(i: {
  sdlc7d: SdlcView
  policy: PolicyConfig
  /** Distinct items (distinct `subject`) with a daily_attempts refusal, never rows. */
  refusals7d: { dailyAttempts: number }
  thirdAttempt: { approved: number; needed: number }
  ctx: { enforcement: PolicyEnforcement; decisions: FounderDecisions }
}): TunerCandidate[] {
  const out: TunerCandidate[] = []

  // R1 generalises the plan's "3 to 2" (perItem >= 3 -> perItem - 1); it only ever narrows.
  // R1: no approved item needed a third attempt, so a third is idle headroom.
  const { approved, needed } = i.thirdAttempt
  const perItem = i.policy.attempts.perItem
  if (approved >= TUNER_MIN_APPROVED && needed === 0 && perItem >= 3) {
    const after = perItem - 1
    out.push({
      dedupeKey: keyOf("attempts.perItem", perItem, after),
      title: `Allow ${after} attempts per item instead of ${perItem}`,
      evidence: `${needed} of ${approved} approved items needed a third attempt`,
      risk: "Narrowing: an item that would have needed another attempt stops sooner and waits for a founder.",
      changes: [{ path: "attempts.perItem", before: perItem, after }],
    })
  }

  // R2: the daily limit keeps stopping work, and nothing is breached.
  const perDay = i.policy.attempts.perDay
  const breached = i.sdlc7d.groups.some((g) =>
    g.tiles.some((t) => t.guardrail?.state === "breached"),
  )
  const cap = ATTEMPT_BOUNDS.perDay[1]
  if (i.refusals7d.dailyAttempts >= TUNER_MIN_REFUSED_ITEMS && !breached && perDay < cap) {
    const after = Math.min(perDay + TUNER_PER_DAY_STEP, cap)
    out.push({
      dedupeKey: keyOf("attempts.perDay", perDay, after),
      title: `Allow ${after} attempts per day instead of ${perDay}`,
      evidence: `${i.refusals7d.dailyAttempts} items were refused for the daily attempt limit in 7 days and no guardrail is breached`,
      risk: "Widening: more attempts run per day, which costs more. It is tried first and reverted if a guardrail trips.",
      changes: [{ path: "attempts.perDay", before: perDay, after }],
    })
  }

  return keepExperimentCandidates(out, i.ctx)
}

/** Drops every candidate with a change whose path no enforcement or decision backs. */
export function keepExperimentCandidates(
  cands: readonly TunerCandidate[],
  ctx: { enforcement: PolicyEnforcement; decisions: FounderDecisions },
): TunerCandidate[] {
  return cands.filter((c) => c.changes.every((ch) => isExperimentPath(ch.path, ctx)))
}

/** The deterministic text. The only implementation. */
export function rationaleOf(c: TunerCandidate): string {
  const changes = c.changes
    .map((ch) => `${ch.path} from ${JSON.stringify(ch.before)} to ${JSON.stringify(ch.after)}`)
    .join("; ")
  return `${c.title}. Evidence: ${c.evidence}. Change: ${changes}. Risk: ${c.risk}`
}
