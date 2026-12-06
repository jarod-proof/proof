// The shapes of the SDLC metrics (I26). Types only: no runtime code.
import type { z } from "zod"

import type { goalView } from "../operations/intent-schemas"
import type { WorkEventKind } from "../db/schema"
import type { GuardrailConfig, GuardrailId } from "../policy/guardrails"
import type { SignalClass } from "../policy/constants"
import type {
  AttemptKind,
  AttemptResult,
  SignalSource,
  WorkActor,
  WorkState,
} from "../work/machine"
import type { MetricId, MetricUnit, SdlcRange } from "./constants"

export type { GuardrailConfig, GuardrailId, MetricId, MetricUnit, SdlcRange, SignalClass }

export type GoalView = z.infer<typeof goalView>

export interface RangeBounds {
  from: Date
  to: Date
  prevFrom: Date
  prevTo: Date
  bucketMs: number
  buckets: number
}

/** `within` iff strictly inside the limit; else `breached` (a guardrail) or `watch` (a target). */
export type GuardrailState = "within" | "watch" | "breached" | "no_data"

export type MetricState = "value" | "no_data" | "not_connected"
export type MetricTrend = "better" | "worse" | "same"

export interface SdlcFacts {
  items: {
    id: string
    number: number
    source: SignalSource
    createdAt: Date
    mergedByPolicy: boolean
  }[]
  events: {
    itemId: string
    at: Date
    kind: WorkEventKind
    fromState: WorkState | null
    toState: WorkState | null
    actor: WorkActor
    /**
     * A transition's reason. For `window_closed` it is the window status (passed | failed |
     * stopped), which the loader (Task 5) maps from Phase 4's `detail.status`: the stored event
     * writes reason null (data/decisions.ts).
     */
    reason: string | null
  }[]
  attempts: {
    id: string
    itemId: string
    kind: AttemptKind
    result: AttemptResult | null
    number: number
    startedAt: Date | null
    finishedAt: Date | null
    reviewerVerdict: "approve" | "request_changes" | "reject" | null
    costUnits: number | null
    costEstimated: boolean
  }[]
  goals: GoalView[]
  connected: { sources: SignalSource[]; deploys: boolean }
}

export interface MetricValue {
  id: MetricId
  label: string
  state: MetricState
  value: number | null
  unit: MetricUnit
  n: number | null
  lowSample: boolean
  previous: number | null
  trend: MetricTrend | null
  guardrail: {
    state: GuardrailState
    kind: GuardrailConfig["kind"]
    direction: GuardrailConfig["direction"]
    limit: number
  } | null
  note: string
}

export interface SdlcView {
  range: SdlcRange
  from: string
  to: string
  generatedAt: string
  groups: {
    id: "instability" | "throughput" | "efficiency" | "outcome"
    title: string
    sub: string
    tiles: MetricValue[]
  }[]
  goals: {
    id: string
    name: string
    label: string
    unit: string
    current: number | null
    target: number
    progressPct: number | null
  }[]
  stages: {
    stage: "triage" | "plan" | "attempt" | "review"
    medianMinutes: number | null
    n: number
  }[]
  deploy: { connected: false }
  series: { start: string; label: string; count: number }[]
  sources: {
    source: SignalSource
    connected: boolean
    items: number | null
    autoResolvedPct: number | null
    medianMinutes: number | null
    reopened: number | null
  }[]
  roles: {
    role: "triager" | "fixer" | "reviewer" | "verifier"
    count: number
    detail: { label: string; count: number }[]
  }[]
}
