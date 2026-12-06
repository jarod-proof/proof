// The vocabulary and the pinned limits of tuning (I27). Pure data: no I/O, no clock.
export const EXPERIMENT_STATUSES = [
  "running",
  "awaiting_founder",
  "kept",
  "reverted",
  "superseded",
  "revert_failed",
] as const
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number]

/** Not terminal: each holds its paths and counts toward MAX_OPEN_EXPERIMENTS. */
export const LIVE_EXPERIMENT_STATUSES = ["running", "awaiting_founder", "revert_failed"] as const

export const EXPERIMENT_DECISIONS = [
  "kept_auto",
  "kept_founder",
  "reverted_guardrail",
  "reverted_regressed",
  "reverted_expired", // an unkept widening restored at the TTL
  "reverted_founder",
  "superseded",
  "revert_failed",
] as const
export type ExperimentDecision = (typeof EXPERIMENT_DECISIONS)[number]

/** Candidates only: a candidate nothing enforces is still not an experiment path. */
export const EXPERIMENT_PATHS_RULE =
  "autonomy.<LADDER_CLASS> | attempts.{perItem,perDay,turnLimit,timeoutMinutes} | headroomReservePercent | autoMerge.maxDiffLines" as const

export const LADDER_CLASSES = ["github_issue", "ci_failure", "sentry", "posthog"] as const
export type LadderClass = (typeof LADDER_CLASSES)[number]

export const MAX_OPEN_EXPERIMENTS = 3
export const ITEMS_WINDOW_MAX_DAYS = 14
export const WIDENING_TTL_DAYS = 7
export const REGRESSION_TOLERANCE = 0.1
export const PROMOTE_AFTER = { observe: 10, open_pr: 20 } as const
export const DEMOTE = { windowItems: 20, reopens: 2 } as const

/** A model path is not built; changing it is a deliberate second edit with a founder decision. */
export const TUNER_RATIONALE_MODE = "rules" as const

/** Rule thresholds of the tuner (tuner.ts). */
export const TUNER_MIN_APPROVED = 10
export const TUNER_MIN_REFUSED_ITEMS = 3
export const TUNER_PER_DAY_STEP = 10
