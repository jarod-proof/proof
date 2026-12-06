// The vocabulary of the SDLC metrics and their pinned limits. Pure data: no I/O, no clock.
export const SDLC_RANGES = ["24h", "7d", "30d"] as const
export type SdlcRange = (typeof SDLC_RANGES)[number]

export const METRIC_IDS = [
  "changeFailRate",
  "reworkRate",
  "failedRecovery",
  "itemsResolved",
  "leadTime",
  "signalToMerged",
  "deployFrequency",
  "autoResolvedShare",
  "touchesPerItem",
  "attemptsPerFix",
  "triagePrecision",
  "costPerResolved",
  "stillResolved24h",
  "signalToFirstAction",
] as const
export type MetricId = (typeof METRIC_IDS)[number]

/** A guardrail trips only with at least this many merges (or items) behind the number. */
export const GUARDRAIL_MIN_SAMPLE = 3
/** Below this many items a tile says "Low sample". */
export const LOW_SAMPLE = 5
/** A merge counts as failed or reworked when the event follows within this many days. */
export const REWORK_DAYS = 7
/** An item is resolved for good when it stays done this long. */
export const RESOLVED_AFTER_HOURS = 24
/** A value within this relative band of the previous period reads "same". */
export const TREND_SAME_BAND = 0.05

export const METRIC_UNITS = {
  changeFailRate: "percent",
  reworkRate: "percent",
  failedRecovery: "minutes",
  itemsResolved: "count",
  leadTime: "minutes",
  signalToMerged: "minutes",
  deployFrequency: "count",
  autoResolvedShare: "percent",
  touchesPerItem: "ratio",
  attemptsPerFix: "ratio",
  triagePrecision: "percent",
  costPerResolved: "usd",
  stillResolved24h: "percent",
  signalToFirstAction: "minutes",
} as const satisfies Record<MetricId, "percent" | "minutes" | "count" | "ratio" | "usd">

export type MetricUnit = (typeof METRIC_UNITS)[MetricId]

export const METRIC_LABELS: Record<MetricId, string> = {
  changeFailRate: "Change failure rate",
  reworkRate: "Rework rate",
  failedRecovery: "Failed change recovery",
  itemsResolved: "Items resolved",
  leadTime: "Lead time to merge",
  signalToMerged: "Signal to merged",
  deployFrequency: "Deploy frequency",
  autoResolvedShare: "Fixed without a human",
  touchesPerItem: "Human touches per item",
  attemptsPerFix: "Attempts per fix",
  triagePrecision: "Triage precision",
  costPerResolved: "Cost per resolved item",
  stillResolved24h: "Still resolved after 24 h",
  signalToFirstAction: "Signal to first action",
}

/** Which way is better for each metric, for the trend. */
export const METRIC_DIRECTION: Record<MetricId, "lower" | "higher"> = {
  changeFailRate: "lower",
  reworkRate: "lower",
  failedRecovery: "lower",
  itemsResolved: "higher",
  leadTime: "lower",
  signalToMerged: "lower",
  deployFrequency: "higher",
  autoResolvedShare: "higher",
  touchesPerItem: "lower",
  attemptsPerFix: "lower",
  triagePrecision: "higher",
  costPerResolved: "lower",
  stillResolved24h: "higher",
  signalToFirstAction: "lower",
}

export const METRIC_GROUPS = [
  {
    id: "instability",
    title: "Instability",
    tiles: ["changeFailRate", "reworkRate", "failedRecovery"],
  },
  {
    id: "throughput",
    title: "Throughput",
    tiles: ["itemsResolved", "leadTime", "signalToMerged", "deployFrequency"],
  },
  {
    id: "efficiency",
    title: "Efficiency",
    tiles: [
      "autoResolvedShare",
      "touchesPerItem",
      "attemptsPerFix",
      "triagePrecision",
      "costPerResolved",
    ],
  },
  { id: "outcome", title: "Outcome", tiles: ["stillResolved24h", "signalToFirstAction"] },
] as const satisfies readonly { id: string; title: string; tiles: readonly MetricId[] }[]
