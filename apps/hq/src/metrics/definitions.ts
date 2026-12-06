// What each metric means, written once and pinned by tests, and the pure rules that read a value
// against its guardrail or its previous period. No clock, no I/O.
import type { GuardrailConfig } from "../policy/guardrails"
import { METRIC_DIRECTION, METRIC_UNITS, TREND_SAME_BAND, type MetricId } from "./constants"
import type { GuardrailState, MetricState, MetricTrend } from "./types"

// Every definition ends with `Unit: <unit>. Denominator: <what it is divided by, or none>.`
// A "merge" is a transition event with reason pull_request_merged; "first merge" is the item's
// first such event ever.
export const METRIC_DEFINITIONS: Record<MetricId, string> = {
  changeFailRate:
    "Merges in the window with a later event of the same item, before its next merge, within 7 days and before the end of the window, that is a revert request or a transition to reopened with reason contract_failed. Unit: percent. Denominator: merges in the window.",
  reworkRate:
    "Merges in the window with a later event of the same item, before its next merge, within 7 days and before the end of the window, that is a transition to reopened with reason recurrence or reopened (includes merges still inside their 7 days). Unit: percent. Denominator: merges in the window.",
  failedRecovery:
    "Median minutes from each change failure in the window to the same item's next merge; failures not yet recovered are counted in the note. Unit: minutes. Denominator: none (a median over change failures).",
  itemsResolved: "Transitions to done in the window. Unit: count. Denominator: none (a count).",
  leadTime:
    "Median of an item's first merge minus the start of its first fix attempt, over items whose first merge is in the window; an item with no fix attempt started before its first merge counts in signal to merged but not here. Unit: minutes. Denominator: none (a median over items merged in the window).",
  signalToMerged:
    "Median of an item's first merge minus `item.createdAt`, over items whose first merge is in the window. Unit: minutes. Denominator: none (a median over items merged in the window).",
  deployFrequency:
    "Deploys in the window; Not connected while deploys are not observed. Unit: count. Denominator: none (a count).",
  autoResolvedShare:
    "Items resolved in the window with zero human touches. A merge approval or a merge by a person is a touch; an approval and the merge of the same item are ONE touch, and an unknown merger counts as a person (only an auto_merge_decided row is not a touch). Unit: percent. Denominator: items resolved in the window.",
  touchesPerItem:
    "Human touches (founder attempt requests, answers, merge approvals, retry grants, revert requests and transitions, and a person's merge; an approval and the merge of the same item are ONE touch, an unknown merger counts as a person, and only an auto_merge_decided row is not a touch) over items resolved in the window. Unit: ratio. Denominator: items resolved in the window.",
  attemptsPerFix:
    "Over items with an approved fix attempt finished in the window, the mean count of that item's fix attempts that ended approved, rejected, failed or abandoned before the end of the window. Unit: ratio. Denominator: items with an approved fix attempt finished in the window.",
  triagePrecision:
    "Over non-manual items created in the window that are decided (they have a fix attempt, or a founder stopped them), the share that got a fix attempt. Unit: percent. Denominator: decided non-manual items created in the window.",
  costPerResolved:
    "Cost of all attempts of items resolved in the window; attempts with no run, and estimates, are counted in the note. Unit: usd. Denominator: items resolved in the window.",
  stillResolved24h:
    "Over items that became done in the window at least 24 hours before its end, the share not reopened less than 24 hours after done. Unit: percent. Denominator: items done in the window at least 24 hours before its end.",
  signalToFirstAction:
    "Median of the start of an item's first attempt minus `item.createdAt`, over items created in the window that have an attempt. Unit: minutes. Denominator: none (a median over items created in the window).",
}

/**
 * Where a value sits against its limit: within iff strictly inside (below a max, above a min);
 * otherwise `breached` for a guardrail and `watch` for a target; `no_data` without a value.
 */
export function guardrailState(value: number | null, g: GuardrailConfig): GuardrailState {
  if (value === null) return "no_data"
  const within = g.direction === "max" ? value < g.limit : value > g.limit
  if (within) return "within"
  return g.kind === "guardrail" ? "breached" : "watch"
}

/**
 * Better, worse or same against the previous period (the direction is `METRIC_DIRECTION`); same
 * within `TREND_SAME_BAND` relative to the previous value. The band is inclusive on purpose (105 vs
 * 100 is "same"). Null when either value is missing.
 */
export function trendOf(
  id: MetricId,
  value: number | null,
  previous: number | null,
): MetricTrend | null {
  if (value === null || previous === null) return null
  if (Math.abs(value - previous) <= TREND_SAME_BAND * Math.abs(previous)) return "same"
  const higher = value > previous
  return (METRIC_DIRECTION[id] === "higher") === higher ? "better" : "worse"
}

const RISING: ReadonlySet<MetricId> = new Set([
  "itemsResolved",
  "autoResolvedShare",
  "triagePrecision",
  "stillResolved24h",
  "deployFrequency",
])

const SUFFIX = { percent: "%", minutes: " min", count: "", ratio: "", usd: "" } as const

/** The words next to a tile's value. */
export function statusTextOf(t: {
  id: MetricId
  state: MetricState
  trend: MetricTrend | null
  guardrail: { state: GuardrailState; kind: string; direction: "max" | "min"; limit: number } | null
}): string {
  if (t.state === "not_connected") return "Not connected"
  if (t.state === "no_data") return "No data in range"
  const g = t.guardrail
  if (g) {
    if (g.state === "no_data") return "No data in range"
    const limit = `${g.limit}${SUFFIX[METRIC_UNITS[t.id]]}`
    if (g.state === "watch") return `Watch, target ${limit}`
    const side = g.direction === "max" ? "under" : "over"
    return `${g.state === "within" ? "Within" : "Breached"}, ${side} ${limit}`
  }
  if (t.trend === null) return "No target set"
  if (t.trend === "worse") return "Worse than the previous period"
  if (t.trend === "same") return "Steady"
  if (t.id === "touchesPerItem") return "Falling"
  return RISING.has(t.id) ? "Rising" : "Improving"
}
