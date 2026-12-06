// The shapes of the tuning rules (I27). Types only: no runtime code.
import type { GuardrailId } from "../policy/guardrails"
import type { Level, SignalClass } from "../policy/constants"
import type { MetricId } from "../metrics/constants"

export type { GuardrailId, Level, MetricId, SignalClass }

/** Phase 5's `get_autonomy_policy.enforcement`. */
export type PolicyEnforcement = Record<
  | "attemptsPerItem"
  | "attemptsPerDay"
  | "autonomy"
  | "turnLimit"
  | "timeoutMinutes"
  | "headroomReserve"
  | "notifications"
  | "sandboxTools",
  "enforced" | "recorded"
>

export interface TuningChange {
  path: string
  before: unknown
  after: unknown
}

export interface EvalInput {
  exp: {
    windowKind: "items" | "days"
    windowN: number
    startedAt: Date
    primaryMetric: MetricId
    primaryDirection: "lower" | "higher"
    guardrails: { id: GuardrailId; limit: number; direction: "max" | "min" }[]
    autoKeep: boolean
    widening: boolean
    baselinePrimary: number | null
  }
  measured: {
    concluded: number
    metrics: Record<
      MetricId,
      { state: "value" | "no_data" | "not_connected"; value: number | null; n: number | null }
    >
  }
  now: Date
}

export interface EvalResult {
  progress: { done: number; of: number; pct: number; label: string }
  tripped: { id: GuardrailId; value: number; limit: number }[]
  verdict: "continue" | "revert_guardrail" | "revert_regressed" | "keep" | "await_founder"
  reason: string
  sofar: string
}

export interface LadderItem {
  itemId: string
  displayId: string
  prNumber: number | null
  createdAt: Date
  hadFixAttempt: boolean
  stopped: boolean
  merged: boolean
  open: boolean
  reopenedAfterMerge: boolean
}

export interface LadderEntry {
  cls: SignalClass
  label: string
  connected: boolean
  level: Level
  nextLevel: Level | null
  rule: string
  progress: { have: number; need: number; label: string }
  eligible: boolean
  blockedBy: "founder_decision" | "readiness" | null
  demotionDue: boolean
  anchorItemId: string | null
  /** Up to 20: the evidence a card lists. */
  counted: { displayId: string; prNumber: number | null }[]
}

export interface TunerCandidate {
  dedupeKey: string
  title: string
  evidence: string
  risk: string
  changes: TuningChange[]
}
