import { describe, expect, it } from "vitest"

import { SIGNAL_CLASSES } from "./constants"
import { DEFAULT_POLICY } from "./defaults"
import {
  autopilotOf,
  effectiveLevel,
  evaluateMerge,
  evaluateQuestionDefault,
  evaluateStart,
} from "./evaluate"
import { FOUNDER_DECISIONS } from "./founder-decisions"
import type {
  FounderDecisions,
  Level,
  MergeFacts,
  PolicyConfig,
  SignalClass,
  StartFacts,
  UnlockRow,
} from "./types"
import { validatePolicy } from "./validate"

const clone = (): PolicyConfig => structuredClone(DEFAULT_POLICY)
const mutated = (fn: (p: PolicyConfig) => void): PolicyConfig => {
  const p = clone()
  fn(p)
  return p
}

const ALLOW: FounderDecisions = {
  levelCeiling: {
    github_issue: "auto_merge",
    ci_failure: "auto_merge",
    manual: "auto_merge",
    sentry: "auto_merge",
    posthog: "auto_merge",
    readiness_setup: "auto_merge",
  },
  autoDispatch: { allowed: true },
  autoMerge: { allowed: true, tiers: ["tier3"] },
  defaultAfterTimeout: { allowed: true },
}
const row = (level: UnlockRow["level"], state: UnlockRow["state"]): UnlockRow => ({
  level,
  state,
  needs: "",
  missing: [],
  journeys: null,
  blockedByDecision: false,
})
const T3: UnlockRow[] = [
  row("observe", "reached"),
  row("open_pr", "reached"),
  row("auto_merge_tier3", "reached"),
  row("auto_merge_tier2", "locked"),
]
const LOCKED: UnlockRow[] = [
  row("observe", "reached"),
  row("open_pr", "reached"),
  row("auto_merge_tier3", "locked"),
  row("auto_merge_tier2", "locked"),
]

describe("effectiveLevel", () => {
  it("a level above the founders' ceiling is the ceiling, limited by the decision", () => {
    const p = mutated((c) => void (c.autonomy.sentry = "auto_merge"))
    expect(effectiveLevel("sentry", p, FOUNDER_DECISIONS, T3)).toEqual({
      level: "open_pr",
      limitedBy: "founder_decision",
    })
  })

  it("auto_merge under a ceiling that allows it but a locked tier 3 is open_pr, limited by readiness", () => {
    const p = mutated((c) => void (c.autonomy.sentry = "auto_merge"))
    expect(effectiveLevel("sentry", p, ALLOW, LOCKED)).toEqual({
      level: "open_pr",
      limitedBy: "readiness",
    })
  })

  it("null unlocks and an absent tier 3 row count as locked", () => {
    const p = mutated((c) => void (c.autonomy.sentry = "auto_merge"))
    expect(effectiveLevel("sentry", p, ALLOW, null).limitedBy).toBe("readiness")
    expect(effectiveLevel("sentry", p, ALLOW, [row("observe", "reached")]).limitedBy).toBe(
      "readiness",
    )
  })

  it("auto_merge with every layer open is auto_merge and limited by nothing", () => {
    const p = mutated((c) => void (c.autonomy.sentry = "auto_merge"))
    expect(effectiveLevel("sentry", p, ALLOW, T3)).toEqual({ level: "auto_merge", limitedBy: null })
  })

  it("readiness_setup stored at auto_merge is open_pr, limited by the hard ceiling (an old config)", () => {
    const p = mutated((c) => void (c.autonomy.readiness_setup = "auto_merge"))
    expect(effectiveLevel("readiness_setup", p, ALLOW, T3)).toEqual({
      level: "open_pr",
      limitedBy: "hard_ceiling",
    })
  })

  it("a config saved under an older, higher ceiling is clamped, not trusted", () => {
    const lowered: FounderDecisions = {
      ...ALLOW,
      levelCeiling: { ...ALLOW.levelCeiling, sentry: "observe" },
    }
    const p = mutated((c) => void (c.autonomy.sentry = "open_pr"))
    expect(effectiveLevel("sentry", p, lowered, T3)).toEqual({
      level: "observe",
      limitedBy: "founder_decision",
    })
  })

  it("a level the policy itself holds down is limited by the policy; at the top of what is open, by nothing", () => {
    expect(effectiveLevel("sentry", DEFAULT_POLICY, FOUNDER_DECISIONS, T3)).toEqual({
      level: "observe",
      limitedBy: "policy",
    })
    const p = mutated((c) => void (c.autonomy.sentry = "open_pr"))
    expect(effectiveLevel("sentry", p, FOUNDER_DECISIONS, T3)).toEqual({
      level: "open_pr",
      limitedBy: null,
    })
  })

  it("observe is never raised by anything", () => {
    for (const cls of SIGNAL_CLASSES) {
      expect(effectiveLevel(cls, DEFAULT_POLICY, ALLOW, T3).level).toBe("observe")
    }
  })

  it("under the shipped decisions no class can reach auto_merge whatever is stored or unlocked", () => {
    const p = mutated((c) => {
      for (const cls of SIGNAL_CLASSES) c.autonomy[cls] = "auto_merge"
    })
    for (const cls of SIGNAL_CLASSES) {
      expect(effectiveLevel(cls, p, FOUNDER_DECISIONS, T3).level, cls).toBe("open_pr")
    }
  })
})

describe("evaluateStart", () => {
  const facts = (over: Partial<StartFacts> = {}): StartFacts => ({
    origin: "agent_start",
    signalClass: "github_issue",
    paused: false,
    attemptsToday: 0,
    itemAttemptsUsed: 0,
    itemAttemptLimit: null,
    headroomPercent: 80,
    ...over,
  })
  const ORIGINS = [
    "founder_request",
    "agent_start",
    "agent_claim",
    "agent_continue",
    "policy_dispatch",
  ] as const

  it("a pause refuses every origin", () => {
    for (const origin of ORIGINS) {
      const v = evaluateStart(facts({ origin, paused: true }), DEFAULT_POLICY, ALLOW, T3)
      expect(v, origin).toMatchObject({ allowed: false, reason: "paused" })
      if (!v.allowed) expect(v.message.length).toBeGreaterThan(5)
    }
  })

  it("attemptsToday at perDay is daily_attempts and one below is allowed", () => {
    expect(
      evaluateStart(facts({ attemptsToday: 40 }), DEFAULT_POLICY, FOUNDER_DECISIONS, null),
    ).toMatchObject({
      allowed: false,
      reason: "daily_attempts",
    })
    expect(
      evaluateStart(facts({ attemptsToday: 39 }), DEFAULT_POLICY, FOUNDER_DECISIONS, null),
    ).toEqual({
      allowed: true,
      attemptLimit: 3,
    })
  })

  it("itemAttemptsUsed at the limit is item_attempts; a null limit means the policy's perItem", () => {
    expect(
      evaluateStart(
        facts({ itemAttemptsUsed: 3, itemAttemptLimit: null }),
        DEFAULT_POLICY,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toMatchObject({ allowed: false, reason: "item_attempts" })
    expect(
      evaluateStart(
        facts({ itemAttemptsUsed: 2, itemAttemptLimit: null }),
        DEFAULT_POLICY,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toEqual({ allowed: true, attemptLimit: 3 })
  })

  it("the item limit is the lower of the policy's perItem and the caller's limit", () => {
    expect(
      evaluateStart(
        facts({ itemAttemptsUsed: 2, itemAttemptLimit: 2 }),
        DEFAULT_POLICY,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toMatchObject({ allowed: false, reason: "item_attempts" })
    expect(
      evaluateStart(
        facts({ itemAttemptsUsed: 0, itemAttemptLimit: 2 }),
        DEFAULT_POLICY,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toEqual({ allowed: true, attemptLimit: 2 })
    const wide = mutated((c) => void (c.attempts.perItem = 5))
    expect(
      evaluateStart(
        facts({ itemAttemptsUsed: 0, itemAttemptLimit: 3 }),
        wide,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toEqual({ allowed: true, attemptLimit: 3 })
    expect(
      evaluateStart(
        facts({ itemAttemptsUsed: 3, itemAttemptLimit: 10 }),
        wide,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toEqual({ allowed: true, attemptLimit: 5 })
  })

  it("a lowered policy perDay and perItem bind", () => {
    const tight = mutated((c) => {
      c.attempts.perDay = 2
      c.attempts.perItem = 1
    })
    expect(
      evaluateStart(facts({ attemptsToday: 2 }), tight, FOUNDER_DECISIONS, null),
    ).toMatchObject({
      reason: "daily_attempts",
    })
    expect(
      evaluateStart(facts({ itemAttemptsUsed: 1 }), tight, FOUNDER_DECISIONS, null),
    ).toMatchObject({
      reason: "item_attempts",
    })
  })

  it("a founder_request is refused only when paused: not by class, not by budgets", () => {
    const v = evaluateStart(
      facts({ origin: "founder_request", attemptsToday: 40, itemAttemptsUsed: 3 }),
      DEFAULT_POLICY,
      FOUNDER_DECISIONS,
      null,
    )
    expect(v).toEqual({ allowed: true, attemptLimit: 3 })
    expect(
      evaluateStart(facts({ origin: "founder_request" }), DEFAULT_POLICY, FOUNDER_DECISIONS, null)
        .allowed,
    ).toBe(true)
  })

  it("an agent_claim is refused only when paused", () => {
    expect(
      evaluateStart(
        facts({ origin: "agent_claim", attemptsToday: 400, itemAttemptsUsed: 30 }),
        DEFAULT_POLICY,
        FOUNDER_DECISIONS,
        null,
      ).allowed,
    ).toBe(true)
  })

  it("an agent_continue is refused only when paused: the 3rd-of-3 reviewer and the 40th attempt's stations", () => {
    expect(
      evaluateStart(
        facts({ origin: "agent_continue", attemptsToday: 40, itemAttemptsUsed: 3 }),
        DEFAULT_POLICY,
        FOUNDER_DECISIONS,
        null,
      ),
    ).toEqual({ allowed: true, attemptLimit: 3 })
  })

  it("an agent_start at class observe with budgets left is allowed: a level limits policy_dispatch only", () => {
    expect(
      evaluateStart(facts({ origin: "agent_start" }), DEFAULT_POLICY, FOUNDER_DECISIONS, null)
        .allowed,
    ).toBe(true)
  })

  it("an agent_start at the 41st attempt of the day is daily_attempts", () => {
    expect(
      evaluateStart(facts({ origin: "agent_start", attemptsToday: 40 }), DEFAULT_POLICY, ALLOW, T3),
    ).toMatchObject({
      reason: "daily_attempts",
    })
  })

  describe("policy_dispatch", () => {
    const dispatching = (): PolicyConfig =>
      mutated((c) => {
        c.autonomy.github_issue = "open_pr"
        c.flags.autoDispatch = true
      })
    const f = (over: Partial<StartFacts> = {}) => facts({ origin: "policy_dispatch", ...over })

    it("a class at observe is class_observe", () => {
      expect(evaluateStart(f(), DEFAULT_POLICY, FOUNDER_DECISIONS, null)).toMatchObject({
        allowed: false,
        reason: "class_observe",
      })
    })

    it("a class at open_pr whose decision is off is auto_dispatch_not_decided", () => {
      const p = mutated((c) => void (c.autonomy.github_issue = "open_pr"))
      expect(evaluateStart(f(), p, FOUNDER_DECISIONS, null)).toMatchObject({
        reason: "auto_dispatch_not_decided",
      })
    })

    it("a decision on and the flag off is auto_dispatch_flag_off", () => {
      const p = mutated((c) => void (c.autonomy.github_issue = "open_pr"))
      expect(evaluateStart(f(), p, ALLOW, T3)).toMatchObject({ reason: "auto_dispatch_flag_off" })
    })

    it("a class the decisions hold at observe is class_observe even with the flag on", () => {
      const held: FounderDecisions = {
        ...ALLOW,
        levelCeiling: { ...ALLOW.levelCeiling, github_issue: "observe" },
      }
      expect(evaluateStart(f(), dispatching(), held, T3)).toMatchObject({ reason: "class_observe" })
    })

    it("everything open and budgets left is allowed with the attempt limit", () => {
      expect(evaluateStart(f(), dispatching(), ALLOW, T3)).toEqual({
        allowed: true,
        attemptLimit: 3,
      })
    })

    it("the daily and item budgets bind a dispatch", () => {
      expect(evaluateStart(f({ attemptsToday: 40 }), dispatching(), ALLOW, T3)).toMatchObject({
        reason: "daily_attempts",
      })
      expect(evaluateStart(f({ itemAttemptsUsed: 3 }), dispatching(), ALLOW, T3)).toMatchObject({
        reason: "item_attempts",
      })
    })

    it("the headroom reserve: 20 with a reserve of 30 is headroom_reserve; at the reserve is too", () => {
      const reserve = mutated((c) => {
        c.autonomy.github_issue = "open_pr"
        c.flags.autoDispatch = true
        c.headroomReservePercent = 30
      })
      expect(evaluateStart(f({ headroomPercent: 20 }), reserve, ALLOW, T3)).toMatchObject({
        reason: "headroom_reserve",
      })
      expect(evaluateStart(f({ headroomPercent: 30 }), reserve, ALLOW, T3)).toMatchObject({
        reason: "headroom_reserve",
      })
      expect(evaluateStart(f({ headroomPercent: 31 }), reserve, ALLOW, T3).allowed).toBe(true)
    })

    it("unknown headroom with a reserve is a refusal; with the reserve off it is not looked at", () => {
      const reserve = mutated((c) => {
        c.autonomy.github_issue = "open_pr"
        c.flags.autoDispatch = true
        c.headroomReservePercent = 30
      })
      expect(evaluateStart(f({ headroomPercent: null }), reserve, ALLOW, T3)).toMatchObject({
        reason: "headroom_reserve",
      })
      expect(evaluateStart(f({ headroomPercent: null }), dispatching(), ALLOW, T3).allowed).toBe(
        true,
      )
      expect(evaluateStart(f({ headroomPercent: 0 }), dispatching(), ALLOW, T3).allowed).toBe(true)
    })

    it("a readiness-clamped or hard-clamped class is not refused for it at open_pr", () => {
      // readiness_setup is capped at open_pr by code and still dispatches at open_pr.
      const p = mutated((c) => {
        c.autonomy.readiness_setup = "open_pr"
        c.flags.autoDispatch = true
      })
      expect(evaluateStart(f({ signalClass: "readiness_setup" }), p, ALLOW, null).allowed).toBe(
        true,
      )
    })
  })

  describe("facts that cannot be trusted fail closed", () => {
    it("NaN and null counts are refusals, not passes", () => {
      for (const attemptsToday of [Number.NaN, -1, 1.5]) {
        expect(
          evaluateStart(facts({ attemptsToday }), DEFAULT_POLICY, FOUNDER_DECISIONS, null).allowed,
          String(attemptsToday),
        ).toBe(false)
      }
      expect(
        evaluateStart(
          facts({ itemAttemptsUsed: Number.NaN }),
          DEFAULT_POLICY,
          FOUNDER_DECISIONS,
          null,
        ).allowed,
      ).toBe(false)
      expect(
        evaluateStart(
          facts({ attemptsToday: null as unknown as number }),
          DEFAULT_POLICY,
          FOUNDER_DECISIONS,
          null,
        ).allowed,
      ).toBe(false)
    })

    it("an origin hq does not know is refused", () => {
      const v = evaluateStart(
        facts({ origin: "mystery" as unknown as StartFacts["origin"] }),
        DEFAULT_POLICY,
        ALLOW,
        T3,
      )
      expect(v).toMatchObject({ allowed: false, reason: "policy_unreadable" })
    })

    it("a signal class hq does not know is not a way past the level check", () => {
      const p = dispatchable()
      const v = evaluateStart(
        facts({ origin: "policy_dispatch", signalClass: "slack" as unknown as SignalClass }),
        p,
        ALLOW,
        T3,
      )
      expect(v.allowed).toBe(false)
    })
  })
})

describe("evaluateStart never passes an unusable item limit through (A1 carry)", () => {
  const facts = (over: Partial<StartFacts> = {}): StartFacts => ({
    origin: "agent_start",
    signalClass: "github_issue",
    paused: false,
    attemptsToday: 0,
    itemAttemptsUsed: 0,
    itemAttemptLimit: null,
    headroomPercent: 80,
    ...over,
  })
  const ORIGINS = [
    "founder_request",
    "agent_start",
    "agent_claim",
    "agent_continue",
    "policy_dispatch",
  ] as const
  const BAD = [Number.NaN, 0, -1, -0.5, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]

  it("an allowed start never carries NaN, 0, a negative, a fraction or infinity as attemptLimit", () => {
    for (const origin of ORIGINS) {
      for (const limit of BAD) {
        const v = evaluateStart(
          facts({ origin, itemAttemptLimit: limit }),
          DEFAULT_POLICY,
          ALLOW,
          T3,
        )
        if (v.allowed) {
          expect(
            Number.isInteger(v.attemptLimit) && v.attemptLimit >= 1,
            `${origin} ${limit}`,
          ).toBe(true)
          expect(v.attemptLimit, `${origin} ${limit}`).toBeLessThanOrEqual(
            DEFAULT_POLICY.attempts.perItem,
          )
        }
      }
    }
  })

  it("an unusable limit refuses the origins that charge the per-item budget, as item_attempts", () => {
    for (const limit of BAD) {
      expect(
        evaluateStart(facts({ itemAttemptLimit: limit }), DEFAULT_POLICY, ALLOW, T3),
        `agent_start ${limit}`,
      ).toMatchObject({ allowed: false, reason: "item_attempts" })
    }
  })

  it("the origins that are refused only when paused still are not refused for it, and answer the policy's limit", () => {
    for (const origin of ["founder_request", "agent_claim", "agent_continue"] as const) {
      expect(
        evaluateStart(facts({ origin, itemAttemptLimit: Number.NaN }), DEFAULT_POLICY, ALLOW, T3),
        origin,
      ).toEqual({ allowed: true, attemptLimit: DEFAULT_POLICY.attempts.perItem })
    }
  })

  it("a usable limit still lowers the answer: the lower of perItem and the item's", () => {
    expect(evaluateStart(facts({ itemAttemptLimit: 2 }), DEFAULT_POLICY, ALLOW, T3)).toEqual({
      allowed: true,
      attemptLimit: 2,
    })
    expect(evaluateStart(facts({ itemAttemptLimit: 9 }), DEFAULT_POLICY, ALLOW, T3)).toEqual({
      allowed: true,
      attemptLimit: 3,
    })
  })
})

function dispatchable(): PolicyConfig {
  return mutated((c) => {
    for (const cls of SIGNAL_CLASSES) c.autonomy[cls] = "open_pr"
    c.flags.autoDispatch = true
  })
}

describe("evaluateMerge", () => {
  const policyAt = (over: (p: PolicyConfig) => void = () => {}): PolicyConfig =>
    mutated((c) => {
      c.autonomy.github_issue = "auto_merge"
      c.flags.autoMergeByPolicy = true
      c.tiers.tier2.paths = ["src/checkout/**"]
      over(c)
    })
  const facts = (over: Partial<MergeFacts> = {}): MergeFacts => ({
    signalClass: "github_issue",
    paused: false,
    factsFrom: "github",
    paths: ["README.md"],
    fileCount: 1,
    reviewedHeadSha: "abc123",
    headSha: "abc123",
    ciAllPassed: true,
    reviewerVerdict: "approve",
    diffLines: 50,
    ...over,
  })
  const run = (f: MergeFacts, p = policyAt(), d = ALLOW, u: UnlockRow[] | null = T3) =>
    evaluateMerge(f, p, d, u)

  it("undecided: a founder, with the one sentence, and tier1 for unknown paths", () => {
    expect(run(facts({ paths: null }), policyAt(), FOUNDER_DECISIONS, T3)).toEqual({
      requires: "founder",
      tier: "tier1",
      reasons: ["auto-merge is not enabled by the founders"],
    })
  })

  it("undecided with known files still names only the decision, and keeps the tier", () => {
    expect(run(facts(), policyAt(), FOUNDER_DECISIONS, T3)).toEqual({
      requires: "founder",
      tier: "tier3",
      reasons: ["auto-merge is not enabled by the founders"],
    })
  })

  it("undecided stays a founder whatever else is true, including a saved flag and class", () => {
    const p = policyAt()
    expect(p.flags.autoMergeByPolicy).toBe(true)
    expect(run(facts(), p, FOUNDER_DECISIONS, T3).requires).toBe("founder")
  })

  it("every condition true is policy, with the tier", () => {
    expect(run(facts())).toEqual({
      requires: "policy",
      tier: "tier3",
      reasons: [
        "not_paused",
        "facts_from_github",
        "class_at_auto_merge",
        "flag_on",
        "tier_allowed",
        "files_known",
        "ci_green",
        "reviewer_approved",
        "diff_within_limit",
        "head_unchanged",
      ],
    })
  })

  const single: [string, Partial<MergeFacts>, string][] = [
    ["ci_not_green", { ciAllPassed: false }, "ci_not_green"],
    ["reviewer request_changes", { reviewerVerdict: "request_changes" }, "reviewer_not_approved"],
    ["reviewer reject", { reviewerVerdict: "reject" }, "reviewer_not_approved"],
    ["reviewer null", { reviewerVerdict: null }, "reviewer_not_approved"],
    ["diff 201 over 200", { diffLines: 201 }, "diff_too_large"],
    ["diff null", { diffLines: null }, "diff_too_large"],
    ["diff NaN", { diffLines: Number.NaN }, "diff_too_large"],
    ["head moved", { reviewedHeadSha: "old" }, "head_changed"],
    ["no reviewed head", { reviewedHeadSha: null }, "head_changed"],
    ["empty head", { reviewedHeadSha: "", headSha: "" }, "head_changed"],
    ["paths null", { paths: null }, "files_unknown"],
    ["paths empty", { paths: [], fileCount: 0 }, "files_unknown"],
    ["fewer paths than files", { paths: ["README.md"], fileCount: 2 }, "files_unknown"],
    ["file count unknown", { fileCount: null }, "files_unknown"],
    ["a tier 1 path", { paths: ["payments/a.ts"], fileCount: 1 }, "tier1"],
    ["a tier 1 path among tier 3", { paths: ["README.md", ".env"], fileCount: 2 }, "tier1"],
    ["paused", { paused: true }, "paused"],
    ["facts from hq rows", { factsFrom: "hq_rows" }, "facts_not_from_github"],
  ]
  for (const [name, over, reason] of single) {
    it(`${name} is a founder, naming ${reason} and nothing else`, () => {
      expect(run(facts(over))).toMatchObject({ requires: "founder", reasons: [reason] })
    })
  }

  it("the diff limit is inclusive and follows the policy's maxDiffLines", () => {
    expect(run(facts({ diffLines: 200 })).requires).toBe("policy")
    const tight = policyAt((c) => void (c.autoMerge.maxDiffLines = 20))
    expect(run(facts({ diffLines: 21 }), tight)).toMatchObject({ reasons: ["diff_too_large"] })
    expect(run(facts({ diffLines: 20 }), tight).requires).toBe("policy")
  })

  it("the flag off is auto_merge_flag_off", () => {
    const p = policyAt((c) => void (c.flags.autoMergeByPolicy = false))
    expect(run(facts(), p)).toMatchObject({ requires: "founder", reasons: ["auto_merge_flag_off"] })
  })

  it("a class saved at open_pr is class_not_auto_merge", () => {
    const p = policyAt((c) => void (c.autonomy.github_issue = "open_pr"))
    expect(run(facts(), p)).toMatchObject({
      requires: "founder",
      reasons: ["class_not_auto_merge"],
    })
  })

  it("locked readiness is readiness, once", () => {
    expect(run(facts(), policyAt(), ALLOW, LOCKED)).toMatchObject({
      requires: "founder",
      reasons: ["readiness"],
    })
    expect(run(facts(), policyAt(), ALLOW, null)).toMatchObject({ reasons: ["readiness"] })
  })

  it("tier 2 files when the decision lists only tier 3 are tier_not_allowed, not also readiness", () => {
    expect(run(facts({ paths: ["src/checkout/a.ts"], fileCount: 1 }))).toEqual({
      requires: "founder",
      tier: "tier2",
      reasons: ["tier_not_allowed"],
    })
  })

  it("a decision that lists tier 2 is refused for every change, tier 3 included", () => {
    const bad: FounderDecisions = {
      ...ALLOW,
      autoMerge: { allowed: true, tiers: ["tier2", "tier3"] },
    }
    expect(run(facts(), policyAt(), bad)).toMatchObject({
      requires: "founder",
      reasons: ["tier_not_allowed"],
    })
    expect(
      run(facts({ paths: ["src/checkout/a.ts"], fileCount: 1 }), policyAt(), bad),
    ).toMatchObject({ requires: "founder", reasons: ["tier_not_allowed"] })
  })

  it("a decision with auto-merge allowed and no tiers allows no tier", () => {
    const none: FounderDecisions = { ...ALLOW, autoMerge: { allowed: true, tiers: [] } }
    expect(run(facts(), policyAt(), none)).toMatchObject({
      requires: "founder",
      reasons: ["tier_not_allowed"],
    })
  })

  it("a readiness_setup item with everything else allowed is a founder: the hard ceiling", () => {
    const p = policyAt((c) => void (c.autonomy.readiness_setup = "auto_merge"))
    expect(run(facts({ signalClass: "readiness_setup" }), p)).toMatchObject({
      requires: "founder",
      reasons: ["class_not_auto_merge"],
    })
  })

  it("an old config (class stored at auto_merge under a ceiling lowered since) is a founder", () => {
    const lowered: FounderDecisions = {
      ...ALLOW,
      levelCeiling: { ...ALLOW.levelCeiling, github_issue: "open_pr" },
    }
    expect(run(facts(), policyAt(), lowered)).toMatchObject({
      requires: "founder",
      reasons: ["class_not_auto_merge"],
    })
  })

  it("several failures list every reason, in a stable order", () => {
    const v = run(
      facts({ ciAllPassed: false, reviewerVerdict: null, diffLines: 999, paused: true }),
    )
    expect(v.requires).toBe("founder")
    expect(v.reasons).toEqual(["paused", "ci_not_green", "reviewer_not_approved", "diff_too_large"])
  })

  it("a founder verdict for unknown files says tier1", () => {
    expect(run(facts({ paths: null }))).toMatchObject({ requires: "founder", tier: "tier1" })
  })

  it("never returns policy at all-null facts", () => {
    const v = run(
      facts({
        paths: null,
        fileCount: null,
        reviewedHeadSha: null,
        ciAllPassed: false,
        reviewerVerdict: null,
        diffLines: null,
      }),
    )
    expect(v.requires).toBe("founder")
  })
})

describe("evaluateQuestionDefault", () => {
  const f = (over: Partial<Parameters<typeof evaluateQuestionDefault>[0]> = {}) => ({
    minutesOpen: 30,
    hasDefault: true,
    tier: "tier3" as const,
    paused: false,
    ...over,
  })
  const on = mutated((c) => void (c.flags.defaultAfterTimeout = true))

  it("decision off is default_not_decided", () => {
    expect(evaluateQuestionDefault(f(), on, FOUNDER_DECISIONS)).toMatchObject({
      apply: false,
      reason: "default_not_decided",
    })
  })

  it("flag off is default_flag_off", () => {
    expect(evaluateQuestionDefault(f(), DEFAULT_POLICY, ALLOW)).toMatchObject({
      apply: false,
      reason: "default_flag_off",
    })
  })

  it("no default option is question_no_default", () => {
    expect(evaluateQuestionDefault(f({ hasDefault: false }), on, ALLOW)).toMatchObject({
      reason: "question_no_default",
    })
  })

  it("24 minutes open with 25 is too_soon; 25 applies; null and NaN are too_soon", () => {
    expect(evaluateQuestionDefault(f({ minutesOpen: 24 }), on, ALLOW)).toMatchObject({
      reason: "too_soon",
    })
    expect(evaluateQuestionDefault(f({ minutesOpen: 25 }), on, ALLOW)).toEqual({ apply: true })
    expect(evaluateQuestionDefault(f({ minutesOpen: Number.NaN }), on, ALLOW)).toMatchObject({
      reason: "too_soon",
    })
    expect(
      evaluateQuestionDefault(f({ minutesOpen: null as unknown as number }), on, ALLOW),
    ).toMatchObject({ apply: false })
  })

  it("a tier 1 item is tier1", () => {
    expect(evaluateQuestionDefault(f({ tier: "tier1" }), on, ALLOW)).toMatchObject({
      reason: "tier1",
    })
  })

  it("paused is paused", () => {
    expect(evaluateQuestionDefault(f({ paused: true }), on, ALLOW)).toMatchObject({
      reason: "paused",
    })
  })

  it("all met applies, tier 2 included", () => {
    expect(evaluateQuestionDefault(f(), on, ALLOW)).toEqual({ apply: true })
    expect(evaluateQuestionDefault(f({ tier: "tier2" }), on, ALLOW)).toEqual({ apply: true })
  })

  it("the policy's minutes bind", () => {
    const slow = mutated((c) => {
      c.flags.defaultAfterTimeout = true
      c.flags.defaultAfterMinutes = 60
    })
    expect(evaluateQuestionDefault(f({ minutesOpen: 59 }), slow, ALLOW)).toMatchObject({
      reason: "too_soon",
    })
    expect(evaluateQuestionDefault(f({ minutesOpen: 60 }), slow, ALLOW)).toEqual({ apply: true })
  })
})

describe("autopilotOf", () => {
  it("paused is off with its reason", () => {
    expect(autopilotOf(dispatchableOn(), ALLOW, true)).toEqual({
      on: false,
      reason: "Agents are paused",
    })
  })

  it("all classes at observe is off", () => {
    const p = mutated((c) => void (c.flags.autoDispatch = true))
    expect(autopilotOf(p, ALLOW, false).on).toBe(false)
  })

  it("open_pr with the decision and the flag on is on", () => {
    expect(autopilotOf(dispatchableOn(), ALLOW, false).on).toBe(true)
  })

  it("otherwise off with the founder-asks text", () => {
    expect(autopilotOf(DEFAULT_POLICY, FOUNDER_DECISIONS, false)).toEqual({
      on: false,
      reason: "Agents start work only when a founder asks",
    })
    // the decision off
    expect(autopilotOf(dispatchableOn(), FOUNDER_DECISIONS, false)).toEqual({
      on: false,
      reason: "Agents start work only when a founder asks",
    })
    // the flag off
    const p = mutated((c) => void (c.autonomy.sentry = "open_pr"))
    expect(autopilotOf(p, ALLOW, false)).toEqual({
      on: false,
      reason: "Agents start work only when a founder asks",
    })
  })

  it("a class the decisions hold at observe does not turn it on", () => {
    const held: FounderDecisions = {
      ...ALLOW,
      levelCeiling: { ...ALLOW.levelCeiling, sentry: "observe" },
    }
    const p = mutated((c) => {
      c.autonomy.sentry = "open_pr"
      c.flags.autoDispatch = true
    })
    expect(autopilotOf(p, held, false).on).toBe(false)
  })

  it("under the shipped decisions it is off for every policy validatePolicy accepts", () => {
    const levels: Level[] = ["observe", "open_pr", "auto_merge"]
    const unlockedAll = T3
    let accepted = 0
    for (const a of levels) {
      for (const b of levels) {
        for (const dispatchFlag of [false, true]) {
          for (const mergeFlag of [false, true]) {
            for (const timeoutFlag of [false, true]) {
              for (const paused of [false, true]) {
                const p = mutated((c) => {
                  for (const cls of SIGNAL_CLASSES) c.autonomy[cls] = a
                  c.autonomy.sentry = b
                  c.flags.autoDispatch = dispatchFlag
                  c.flags.autoMergeByPolicy = mergeFlag
                  c.flags.defaultAfterTimeout = timeoutFlag
                })
                const r = validatePolicy(p, { decisions: FOUNDER_DECISIONS, unlocks: unlockedAll })
                if (!r.ok) continue
                accepted += 1
                expect(autopilotOf(r.policy, FOUNDER_DECISIONS, paused).on).toBe(false)
              }
            }
          }
        }
      }
    }
    // The enumeration is not vacuous: observe/open_pr with all flags off is accepted.
    expect(accepted).toBeGreaterThan(0)
  })
})

function dispatchableOn(): PolicyConfig {
  return mutated((c) => {
    c.autonomy.sentry = "open_pr"
    c.flags.autoDispatch = true
  })
}
