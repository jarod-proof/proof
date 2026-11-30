import { PROBE_FRESH_DAYS } from "../../../src/policy/constants"
import type { ReadinessCheckView, UnlockView } from "../api/schemas"

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/**
 * A repo's probes run about daily; past this a probe is late and the screen says so. A day plus two
 * hours, so a probe that ran at its usual time never reads stale between two runs.
 */
export const STALE_AFTER_HOURS = 26

/** The key one setup request holds in the page's state: the write's key and its brief's. */
export const setupKey = (checkId: string, journeyId: string | null): string =>
  `setup:${checkId}:${journeyId ?? ""}`

/** The key of one attestation's write. */
export const attestKey = (checkId: string): string => `attest:${checkId}`

/** True when the repo's newest probe is more than `STALE_AFTER_HOURS` older than hq's clock. */
export function probeIsStale(probedAt: string, now: string): boolean {
  return Date.parse(now) - Date.parse(probedAt) > STALE_AFTER_HOURS * HOUR_MS
}

/**
 * hq's own rule for when a probe's `missing` beats an attestation: it came from a probe and is at
 * most PROBE_FRESH_DAYS old (`effectiveStatus`: `age <= days * DAY_MS`). A stale `missing` reads the
 * same (status missing, source probe), so only the age tells them apart, and the age is hq's clock's.
 */
export function freshMissing(check: ReadinessCheckView, now: string): boolean {
  if (check.status !== "missing" || check.source !== "probe" || check.probedAt === null) {
    return false
  }
  return Date.parse(now) - Date.parse(check.probedAt) <= PROBE_FRESH_DAYS * DAY_MS
}

/**
 * The part of a setup brief a founder copies into a GitHub issue: everything before the first line
 * of three dashes. hq's label-mode reply appends its own note for the founder after one; that note
 * is for the founder, not for the agent, and is never part of the text that becomes the issue.
 */
export function staticBrief(brief: string): string {
  const lines = brief.split("\n")
  const cut = lines.findIndex((line) => line === "---")
  const kept = cut === -1 ? lines : lines.slice(0, cut)
  return kept.join("\n").trimEnd()
}

/** Lowest to highest: the rank of a level, whatever order hq lists the rows in. */
const UNLOCK_ORDER: readonly UnlockView["level"][] = [
  "observe",
  "open_pr",
  "auto_merge_tier3",
  "auto_merge_tier2",
]

/**
 * The highest level hq lists as reached and not blocked by a founder decision. A row can be reached
 * on readiness and still blocked (Tier 3 once the undo checks are attested): readiness is evidence,
 * and a level that is blocked is not unlocked. Null when hq lists nothing reached.
 */
export function unlockedLevel(unlocks: UnlockView[]): UnlockView | null {
  let best: UnlockView | null = null
  for (const row of unlocks) {
    if (row.state !== "reached" || row.blockedByDecision) continue
    if (best === null || UNLOCK_ORDER.indexOf(row.level) > UNLOCK_ORDER.indexOf(best.level)) {
      best = row
    }
  }
  return best
}

const GAP_ORDER = ["missing", "partial", "unknown"] as const

/** The first check, in hq's order, that is missing; else the first partial; else the first unknown. */
export function biggestGap(groups: { checks: ReadinessCheckView[] }[]): ReadinessCheckView | null {
  const checks = groups.flatMap((group) => group.checks)
  for (const status of GAP_ORDER) {
    const found = checks.find((check) => check.status === status)
    if (found) return found
  }
  return null
}

/** The words for each unlock row's level. */
export const UNLOCK_LABELS: Record<UnlockView["level"], string> = {
  observe: "Observe",
  open_pr: "Open PR",
  auto_merge_tier3: "Auto-merge, Tier 3",
  auto_merge_tier2: "Auto-merge, Tier 2 journeys",
}
