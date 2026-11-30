// What the founders decided. Committed code, not data: nothing reads it from a request, a header or
// an environment variable, and validation refuses any policy above it, so the screen can narrow but
// never widen.
//
// The default is undecided, literally: every class stops at Open PR (a founder starts the attempt,
// the agent opens a pull request ready for review, a founder approves the merge), no autonomous
// start, no auto-merge, no default answer after a timeout. `HARD_CEILING.readiness_setup` is
// `open_pr` whatever is decided here. `autoMerge.tiers` may only hold "tier3" in this phase: tier 2's
// readiness, journey coverage, is agent-reported.
//
// Flipping an entry binds every org rendered afterwards (the file is lift-owned). The commit that
// does it needs a founder's approval in their own words first, and the literal in decisions.test.ts
// and its hash edited in the same commit. Showing it is not consent.
import { deepFreeze } from "./constants"
import type { FounderDecisions } from "./types"

export const FOUNDER_DECISIONS: FounderDecisions = deepFreeze({
  levelCeiling: {
    github_issue: "open_pr",
    ci_failure: "open_pr",
    manual: "open_pr",
    sentry: "open_pr",
    posthog: "open_pr",
    readiness_setup: "open_pr",
  },
  autoDispatch: { allowed: false },
  autoMerge: { allowed: false, tiers: [] },
  defaultAfterTimeout: { allowed: false },
})
