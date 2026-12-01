export const GOAL_STATES = ["draft", "active", "achieved", "dropped"] as const
export type GoalState = (typeof GOAL_STATES)[number]

export const METRIC_SOURCES = ["founder", "items_done", "posthog"] as const
export type MetricSource = (typeof METRIC_SOURCES)[number]
export const CONNECTED_METRIC_SOURCES = ["founder", "items_done"] as const

// Phase 5's TIER_IDS are tier1..tier3: a test pins RISK_TIERS.map((n) => `tier${n}`) to them.
export const RISK_TIERS = [1, 2, 3] as const
export type RiskTier = (typeof RISK_TIERS)[number]
export const RISK_TIER_LABELS: Record<RiskTier, string> = {
  1: "Tier 1 · Irreversible",
  2: "Tier 2 · Core journeys",
  3: "Tier 3 · Everything else",
}

export const CHECK_METHODS = ["e2e", "ci", "reviewer", "metric", "manual"] as const
export type CheckMethod = (typeof CHECK_METHODS)[number]

export const STEP_ROLES = ["design agent", "builder", "verifier", "founder"] as const
export type StepRole = (typeof STEP_ROLES)[number]

export const REFINEMENT_STATUSES = ["requested", "drafted", "cancelled"] as const
export type RefinementStatus = (typeof REFINEMENT_STATUSES)[number]

// Task 12 flips this only when Phase 4's DISPATCH_DECISION is claim.
export const PICKUP_MODE: "dispatch" | "ask" = "ask"

export const SPEC_LIMITS = {
  checks: 12,
  steps: 12,
  outOfScope: 10,
  outcome: 2000,
  line: 200,
  note: 300,
} as const
