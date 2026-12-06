// The policy a repo has before a founder saves one. Everything observes; nothing is on.
import { deepFreeze, KNOWN_SANDBOX_TOOLS } from "./constants"
import { DEFAULT_GUARDRAILS } from "./guardrails"
import type { PolicyConfig } from "./types"

// The check texts are the mock's, with every auto-revert and feature-flag claim removed: neither
// exists (no auto-revert is built and evaluateMerge has no per-change flag condition).
export const DEFAULT_POLICY: PolicyConfig = deepFreeze({
  autonomy: {
    github_issue: "observe",
    ci_failure: "observe",
    manual: "observe",
    sentry: "observe",
    posthog: "observe",
    readiness_setup: "observe",
  },
  tiers: {
    tier1: { paths: [], checks: "e2e plus targeted lower-level tests." },
    tier2: {
      paths: [],
      journeys: [],
      checks: "e2e, plus one regression test per fix at the lowest level that reproduces the bug.",
    },
    tier3: { checks: "No pre-merge tests. The verification window catches problems." },
  },
  attempts: { perItem: 3, perDay: 40, turnLimit: 60, timeoutMinutes: 20 },
  headroomReservePercent: 0,
  autoMerge: { maxDiffLines: 200 },
  flags: {
    autoDispatch: false,
    autoMergeByPolicy: false,
    defaultAfterTimeout: false,
    defaultAfterMinutes: 25,
  },
  notifications: {
    tier1_approval: "push",
    guardrail_tripped: "push",
    factory_silent: "push",
    question_no_default: "push",
    everything_else: "digest",
  },
  sandboxTools: [...KNOWN_SANDBOX_TOOLS],
  guardrails: DEFAULT_GUARDRAILS,
})
