// The shapes of the policy engine. Types only: no runtime code.
import type { GuardrailConfig, GuardrailId } from "./guardrails"
import type {
  Level,
  NotificationChannel,
  NotificationEvent,
  SignalClass,
  TierId,
} from "./constants"

export type { Level, NotificationChannel, NotificationEvent, SignalClass, TierId }

export interface PolicyConfig {
  autonomy: Record<SignalClass, Level>
  tiers: {
    tier1: { paths: string[]; checks: string }
    tier2: {
      paths: string[]
      journeys: { id: string; name: string; paths: string[] }[]
      checks: string
    }
    tier3: { checks: string }
  }
  attempts: { perItem: number; perDay: number; turnLimit: number; timeoutMinutes: number }
  /** 0-90, 0 = off; counts against the Eve spend cap only. */
  headroomReservePercent: number
  /** 1-400; inert while auto-merge is undecided. */
  autoMerge: { maxDiffLines: number }
  /** `defaultAfterMinutes` 5-240. */
  flags: {
    autoDispatch: boolean
    autoMergeByPolicy: boolean
    defaultAfterTimeout: boolean
    defaultAfterMinutes: number
  }
  notifications: Record<NotificationEvent, NotificationChannel>
  /** A subset of KNOWN_SANDBOX_TOOLS, no duplicates. */
  sandboxTools: string[]
  /**
   * The limits the SDLC metrics judge against. Required in every body; a STORED version without the
   * key reads as the defaults (`readPolicy` fills it), so an old client can never reset a limit.
   */
  guardrails: Record<GuardrailId, GuardrailConfig>
}

export interface FounderDecisions {
  levelCeiling: Record<SignalClass, Level>
  autoDispatch: { allowed: boolean }
  autoMerge: { allowed: boolean; tiers: ("tier2" | "tier3")[] }
  defaultAfterTimeout: { allowed: boolean }
}

export type ViolationRule =
  | "unknown_key"
  | "invalid_shape"
  | "level_above_hard_ceiling"
  | "level_above_founder_ceiling"
  | "level_above_readiness"
  | "flag_without_decision"
  | "path_in_lower_tier"
  | "budget_out_of_range"
  | "sandbox_tool_unknown"
  | "duplicate"

/** `path` is dotted, with an array index as a segment: `sandboxTools.2`, `tiers.tier2.paths.0`. */
export interface Violation {
  path: string
  rule: ViolationRule
  message: string
}

export interface PolicyChange {
  path: string
  before: unknown
  after: unknown
}

/** Violations come back ordered by path. */
export type ValidationResult =
  | { ok: true; policy: PolicyConfig }
  | { ok: false; violations: Violation[] }

/**
 * agent_continue: a station of an attempt that is already running (hq decides this from its own
 * rows, never from a caller flag).
 */
export type StartOrigin =
  | "founder_request"
  | "agent_start"
  | "agent_claim"
  | "agent_continue"
  | "policy_dispatch"

export type RefusalReason =
  | "class_not_auto_merge"
  | "facts_not_from_github"
  | "policy_unreadable"
  | "fix_needs_founder"
  | "setup_path"
  | "paused"
  | "daily_attempts"
  | "item_attempts"
  | "class_observe"
  | "auto_dispatch_not_decided"
  | "auto_dispatch_flag_off"
  | "headroom_reserve"
  | "auto_merge_not_decided"
  | "auto_merge_flag_off"
  | "tier_not_allowed"
  | "tier1"
  | "readiness"
  | "ci_not_green"
  | "reviewer_not_approved"
  | "diff_too_large"
  | "head_changed"
  | "files_unknown"
  | "default_not_decided"
  | "default_flag_off"
  | "question_no_default"
  | "too_soon"

export interface StartFacts {
  origin: StartOrigin
  signalClass: SignalClass
  paused: boolean
  attemptsToday: number
  itemAttemptsUsed: number
  itemAttemptLimit: number | null
  headroomPercent: number | null
}

export type StartVerdict =
  | { allowed: true; attemptLimit: number }
  | { allowed: false; reason: RefusalReason; message: string }

export interface MergeFacts {
  signalClass: SignalClass
  paused: boolean
  factsFrom: "github" | "hq_rows"
  paths: string[] | null
  fileCount: number | null
  reviewedHeadSha: string | null
  headSha: string
  ciAllPassed: boolean
  reviewerVerdict: "approve" | "request_changes" | "reject" | null
  diffLines: number | null
}

export type MergeVerdict =
  | { requires: "founder"; tier: TierId; reasons: string[] }
  | { requires: "policy"; tier: "tier2" | "tier3"; reasons: string[] }

// Readiness.
export type ReadinessCheckId =
  | "preview_deploys"
  | "seeded_data"
  | "one_command"
  | "source_maps"
  | "release_tracking"
  | "session_replay"
  | "e2e_core_journeys"
  | "e2e_on_production"
  | "feature_flags"
  | "revert_rollback"
export type ReadinessGroup = "reproduce" | "detect" | "verify" | "undo"
export type ProbeKind =
  | "repo_files"
  | "github_deployments"
  | "github_actions"
  | "sentry"
  | "posthog"
export type ProbeStatus = "pass" | "partial" | "missing" | "unknown"

/** detail <= 300 chars, evidence <= 10 x 300; journey ids match JOURNEY_ID_PATTERN. */
export interface ResultInput {
  checkId: ReadinessCheckId
  status: ProbeStatus
  detail: string
  evidence: string[]
  data?: { journeys: { id: string; covered: boolean }[] }
}
/** The newest probe result. */
export interface ResultFacts {
  status: ProbeStatus
  probedAt: Date
}
/** The newest attestation. */
export interface AttestationFacts {
  attestedAt: Date
  expiresAt: Date
}
export type EffectiveStatus = {
  status: ProbeStatus
  source: "probe" | "attested" | "none"
}
export interface UnlockRow {
  level: "observe" | "open_pr" | "auto_merge_tier3" | "auto_merge_tier2"
  state: "reached" | "partial" | "locked"
  needs: string
  missing: ReadinessCheckId[]
  journeys: { covered: number; total: number } | null
  blockedByDecision: boolean
}
