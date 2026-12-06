// The vocabulary and the pinned limits of the autonomy policy. Pure data: no I/O, no clock.
// A change to a number or a glob here is a change to what the agent may do without a founder: each
// is written out a second time in decisions.test.ts, so it needs a deliberate second edit.
import { SIGNAL_SOURCES } from "../work/machine"
import type { GuardrailId } from "./guardrails"
import type { ReadinessCheckId } from "./types"

/** Freezes an object, its arrays and everything under them, so no caller can rewrite a limit. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

// Ordering: observe < open_pr < auto_merge (the index). Validation and the evaluators compare by it.
export const LEVELS = ["observe", "open_pr", "auto_merge"] as const
export type Level = (typeof LEVELS)[number]

export const SIGNAL_CLASSES = [...SIGNAL_SOURCES, "readiness_setup"] as const
export type SignalClass = (typeof SIGNAL_CLASSES)[number]

export const TIER_IDS = ["tier1", "tier2", "tier3"] as const
export type TierId = (typeof TIER_IDS)[number]

export const NOTIFICATION_EVENTS = [
  "tier1_approval",
  "guardrail_tripped",
  "factory_silent",
  "question_no_default",
  "everything_else",
] as const
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number]
export const NOTIFICATION_CHANNELS = ["push", "digest", "off"] as const
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

export const KNOWN_SANDBOX_TOOLS = [
  "Read",
  "Grep",
  "Edit",
  "Write",
  "Bash(pnpm test *)",
  "Bash(git *)",
  "Sentry MCP, read only",
  "PostHog MCP, read only",
] as const

/** Inclusive [min, max] of the counts a founder may set. */
export const ATTEMPT_BOUNDS = deepFreeze({
  perItem: [1, 10],
  perDay: [1, 200],
  turnLimit: [1, 200],
  timeoutMinutes: [1, 120],
} as const)
/**
 * Inclusive [min, max] of a guardrail's `limit`, per id: a percent for three of them, minutes for
 * failedRecovery and a ratio for attemptsPerFix. Not whole numbers: attemptsPerFix defaults to 1.5.
 */
export const GUARDRAIL_LIMIT_BOUNDS: Readonly<Record<GuardrailId, readonly [number, number]>> =
  deepFreeze({
    changeFailRate: [0, 100],
    reworkRate: [0, 100],
    failedRecovery: [0, 10080],
    attemptsPerFix: [0, 10],
    stillResolved24h: [0, 100],
  } as const)
export const HEADROOM_RESERVE_BOUNDS = deepFreeze([0, 90] as const)
export const MAX_DIFF_LINES_BOUNDS = deepFreeze([1, 400] as const)
export const DEFAULT_AFTER_MINUTES_BOUNDS = deepFreeze([5, 240] as const)

/**
 * A change that touches one of these is Tier 1: a founder approves it, always. Payments, billing,
 * auth, migrations, secrets, and every lift-owned or trust, spend and export path. Founders may add
 * to the list (the policy's tier 1 paths); nothing removes from it.
 */
export const NEVER_AUTO_MERGE_GLOBS: readonly string[] = deepFreeze([
  "payments/**",
  "**/payments/**",
  "**/billing/**",
  "auth/**",
  "**/auth/**",
  "packages/auth/**",
  "packages/env/**",
  "**/migrations/**",
  "**/drizzle/**",
  "**/*.sql",
  "**/.env*",
  "**/*secret*",
  "**/*.pem",
  "**/*.key",
  "apps/hq/**",
  "apps/agent/**",
  "factory/**",
  ".github/**",
  ".github",
  "e2e/acceptance/**",
  "baseline.toml",
  "lefthook.yml",
])

/** Paths that run with, or hold, secrets. Guards a readiness setup pull request only. */
export const SECRET_BEARING_GLOBS: readonly string[] = deepFreeze([
  ".github/**",
  ".github",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/*secret*",
])

/** What runs with secrets on a push or is loaded by a build; guards every implementer push. */
export const PUSH_REFUSED_GLOBS: readonly string[] = deepFreeze([
  ".github/**",
  ".github",
  "**/.env*",
])

/** Matched by PUSH_REFUSED_GLOBS and allowed: no secrets, and orgs edit them legitimately. */
export const PUSH_REFUSED_EXEMPT: readonly string[] = deepFreeze([
  "**/.env.example",
  "**/.env.sample",
  "**/.env.template",
])

/** No probe can fully prove these, so an agent-recorded pass is refused: a founder attests. */
export const PARTIAL_ONLY_CHECKS: readonly ReadinessCheckId[] = deepFreeze([
  "feature_flags",
  "seeded_data",
  "source_maps",
])

/** The most a class can ever reach, whatever is decided: no decision lifts it. */
export const HARD_CEILING: Readonly<Record<SignalClass, Level>> = deepFreeze({
  github_issue: "auto_merge",
  ci_failure: "auto_merge",
  manual: "auto_merge",
  sentry: "auto_merge",
  posthog: "auto_merge",
  readiness_setup: "open_pr",
})

export const ATTESTATION_DAYS = 30
export const PROBE_FRESH_DAYS = 7
export const MAX_POLICY_DISPATCH_PER_RUN = 3
export const MAX_NOTE_CHARS = 500

/** A journey id is a slug: it is put in a brief and a branch name, so nothing else is accepted. */
export const JOURNEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

/** The position of a level in LEVELS, or -1 for anything that is not one (which is below observe). */
export function levelIndex(level: unknown): number {
  return LEVELS.findIndex((l) => l === level)
}

/**
 * The only paths a system save (the tuning sweep's) may narrow or restore, matched exactly:
 * `autonomy.<class>` for the four classes with a ladder, the four attempt limits, the headroom
 * reserve and the auto-merge diff size. Not notifications, tiers, flags, guardrails or sandbox
 * tools, and not `autonomy.manual` or `autonomy.readiness_setup`.
 */
export const SYSTEM_SAVE_PATHS: readonly string[] = deepFreeze([
  "autonomy.github_issue",
  "autonomy.ci_failure",
  "autonomy.sentry",
  "autonomy.posthog",
  "attempts.perItem",
  "attempts.perDay",
  "attempts.turnLimit",
  "attempts.timeoutMinutes",
  "headroomReservePercent",
  "autoMerge.maxDiffLines",
])
/** A system save names at most this many paths (an experiment holds 1-3). */
export const SYSTEM_SAVE_MAX_PATHS = 3
