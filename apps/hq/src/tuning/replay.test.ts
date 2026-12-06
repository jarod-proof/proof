import { describe, expect, it } from "vitest"

import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type {
  FounderDecisions,
  MergeFacts,
  PolicyConfig,
  SignalClass,
  UnlockRow,
} from "../policy/types"
import { REPLAY_LIMITS, replayPolicy, ROWS_MAX, WIDENING_NOTE, type ReplayItem } from "./replay"

const DECIDED: FounderDecisions = {
  ...FOUNDER_DECISIONS,
  levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, ci_failure: "auto_merge" },
  autoMerge: { allowed: true, tiers: ["tier3"] },
}
const TIER3: UnlockRow[] = [
  {
    level: "auto_merge_tier3",
    state: "reached",
    needs: "",
    missing: [],
    journeys: null,
    blockedByDecision: false,
  },
]
const BEFORE: PolicyConfig = {
  ...DEFAULT_POLICY,
  autonomy: { ...DEFAULT_POLICY.autonomy, ci_failure: "open_pr" },
  flags: { ...DEFAULT_POLICY.flags, autoMergeByPolicy: true },
}
const withAutonomy = (cls: SignalClass, level: "observe" | "open_pr" | "auto_merge") => ({
  ...BEFORE,
  autonomy: { ...BEFORE.autonomy, [cls]: level },
})
const withAttempts = (patch: Partial<PolicyConfig["attempts"]>): PolicyConfig => ({
  ...BEFORE,
  attempts: { ...BEFORE.attempts, ...patch },
})

const DAY = Date.parse("2026-12-01T09:00:00Z")
const mergeFacts = (over: Partial<MergeFacts> = {}): MergeFacts => ({
  signalClass: "ci_failure",
  paused: false,
  factsFrom: "github",
  paths: ["tests/a.test.ts"],
  fileCount: 1,
  reviewedHeadSha: "abc1234",
  headSha: "abc1234",
  ciAllPassed: true,
  reviewerVerdict: "approve",
  diffLines: 50,
  ...over,
})
const item = (n: number, over: Partial<ReplayItem> = {}): ReplayItem => ({
  itemId: `id-${n}`,
  displayId: `FAC-${n}`,
  title: `Item ${n}`,
  cls: "ci_failure",
  at: new Date(DAY + n * 60_000),
  attemptsToday: 0,
  itemAttemptsUsed: 0,
  itemAttemptLimit: null,
  merge: mergeFacts(),
  outcome: "done",
  ...over,
})

const run = (
  items: ReplayItem[],
  after: PolicyConfig,
  o: { before?: PolicyConfig; decisions?: FounderDecisions; unlocks?: UnlockRow[] | null } = {},
) =>
  replayPolicy({
    items,
    before: o.before ?? BEFORE,
    after,
    decisions: o.decisions ?? DECIDED,
    unlocks: o.unlocks === undefined ? TIER3 : o.unlocks,
  })

describe("replayPolicy", () => {
  it("14 ci_failure merges with known test-only paths go by policy, the 15th with unknown paths stays founder (tier 1, files_unknown)", () => {
    const items = [
      ...Array.from({ length: 14 }, (_, i) => item(i + 1)),
      item(15, { merge: mergeFacts({ paths: null, fileCount: null }) }),
    ]
    const report = run(items, withAutonomy("ci_failure", "auto_merge"))
    expect(report.mergeByPolicy).toBe(14)
    expect(report.mergeByPolicyBefore).toBe(0)
    expect(report.mergeByPolicyLaterReopened).toBe(0)
    expect(report.evaluated).toBe(15)
    expect(report.rowsTotal).toBe(14)
    const fifteenth = item(15)
    expect(report.rows.find((r) => r.itemId === fifteenth.itemId)).toBeUndefined()
    expect(report.blocked).toBeNull()
    expect(report.mergeStaysFounder).toEqual({
      total: 1,
      tiers: { tier1: 1 },
      reasons: { files_unknown: 1 },
    })
    expect(report.headline).toContain("would have")
  })

  describe("a per-item `unlocks` overrides the report's, null included", () => {
    it("an item with `unlocks: null` beside a report-level TIER3 stays founder: its own repo has no readiness results", () => {
      const report = run([item(1, { unlocks: null })], withAutonomy("ci_failure", "auto_merge"), {
        unlocks: TIER3,
      })
      expect(report.mergeByPolicy).toBe(0)
      expect(report.mergeStaysFounder.total).toBe(1)
      // the reason is readiness (the item's own repo has no results), not a missing fact
      expect(Object.keys(report.mergeStaysFounder.reasons)).toEqual(["readiness"])
    })

    it("an item with its own TIER3 beside a report-level null merges: the repo's results are the item's", () => {
      const report = run([item(1, { unlocks: TIER3 })], withAutonomy("ci_failure", "auto_merge"), {
        unlocks: null,
      })
      expect(report.mergeByPolicy).toBe(1)
      expect(report.mergeStaysFounder.total).toBe(0)
    })

    it("an item with no `unlocks` of its own takes the report's, and each item is judged by its own", () => {
      const items = [item(1), item(2, { unlocks: null }), item(3, { unlocks: TIER3 })]
      const withReportLevel = run(items, withAutonomy("ci_failure", "auto_merge"), {
        unlocks: TIER3,
      })
      expect(withReportLevel.mergeByPolicy).toBe(2)
      const withoutReportLevel = run(items, withAutonomy("ci_failure", "auto_merge"), {
        unlocks: null,
      })
      expect(withoutReportLevel.mergeByPolicy).toBe(1)
    })
  })

  it("counts the policy merges that were later reopened", () => {
    const items = [item(1), item(2, { outcome: "reopened" }), item(3, { outcome: "open" })]
    const report = run(items, withAutonomy("ci_failure", "auto_merge"))
    expect(report.mergeByPolicy).toBe(3)
    expect(report.mergeByPolicyLaterReopened).toBe(1)
  })

  it("the unknown-paths item is founder under the new policy with tier1 and files_unknown", () => {
    const only = item(15, { merge: mergeFacts({ paths: null, fileCount: null }) })
    const report = run([only], withAutonomy("ci_failure", "auto_merge"))
    expect(report.mergeByPolicy).toBe(0)
    expect(report.rows).toEqual([])
  })

  it("attempts.perDay 40 to 5 with six starts on one day refuses exactly the sixth", () => {
    const items = Array.from({ length: 6 }, (_, i) =>
      item(i + 1, { attemptsToday: i, merge: null }),
    )
    const report = run(items, withAttempts({ perDay: 5 }), {
      before: withAttempts({ perDay: 40 }),
    })
    expect(report.startsRefused).toBe(1)
    expect(report.rows.map((r) => r.displayId)).toEqual(["FAC-6"])
    expect(report.rows[0]?.start).toEqual({ before: "allowed", after: "daily_attempts" })
    expect(report.rows[0]?.what).toContain("daily limit of 5")
  })

  it("agent_start is limited by budgets only: raising a class level changes no start", () => {
    const items = [item(1, { merge: null })]
    const report = run(items, withAutonomy("ci_failure", "auto_merge"))
    expect(report.startsRefused).toBe(0)
    expect(report.rows).toEqual([])
  })

  it("policy_dispatch is the only origin the class level limits", () => {
    const decided: FounderDecisions = {
      ...DECIDED,
      autoDispatch: { allowed: true },
    }
    const before: PolicyConfig = { ...withAutonomy("ci_failure", "observe") }
    const after: PolicyConfig = { ...withAutonomy("ci_failure", "open_pr") }
    const on = (p: PolicyConfig): PolicyConfig => ({
      ...p,
      flags: { ...p.flags, autoDispatch: true },
    })
    const report = run([item(1, { merge: null })], on(after), {
      before: on(before),
      decisions: decided,
    })
    expect(report.dispatch).toEqual({ allowedBefore: 0, allowedAfter: 1 })
    expect(report.startsRefused).toBe(0)
  })

  it("attempts.perItem is read against the item's recorded limit", () => {
    const items = [
      item(1, { itemAttemptsUsed: 2, itemAttemptLimit: 3, merge: null }),
      item(2, { itemAttemptsUsed: 2, itemAttemptLimit: null, merge: null }),
      item(3, { itemAttemptsUsed: 3, itemAttemptLimit: 3, merge: null }),
    ]
    const report = run(items, withAttempts({ perItem: 2 }))
    expect(report.startsRefused).toBe(2) // the third was refused before too
    const wide = run(items, withAttempts({ perItem: 5 }), { before: withAttempts({ perItem: 2 }) })
    expect(wide.startsNewlyAllowed).toBe(2) // the third keeps its stored limit of 3
  })

  it("autoMerge.maxDiffLines changes merges over the new limit", () => {
    const items = [item(1, { merge: mergeFacts({ diffLines: 150 }) })]
    const base = withAutonomy("ci_failure", "auto_merge")
    const tight = { ...base, autoMerge: { maxDiffLines: 100 } }
    const report = run(items, tight, { before: base })
    expect(report.mergeByPolicyBefore).toBe(1)
    expect(report.mergeByPolicy).toBe(0)
    expect(report.rows[0]?.merge?.reasons).toContain("diff_too_large")
  })

  it("turn limit and timeout changes are listed in cannotReplay and change no row", () => {
    const items = [item(1), item(2)]
    const report = run(items, withAttempts({ turnLimit: 30 }))
    expect(report.cannotReplay).toEqual(["attempts.turnLimit"])
    expect(report.rows).toEqual([])
    expect(report.startsRefused).toBe(0)
    expect(report.mergeByPolicy).toBe(report.mergeByPolicyBefore)
    expect(report.limits).toBe(REPLAY_LIMITS)
    expect(REPLAY_LIMITS).toContain("turn limit and timeout (recorded, not enforced)")
  })

  it("a change outside the candidate paths is cannotReplay too, alongside the replayable ones", () => {
    const after: PolicyConfig = {
      ...withAttempts({ perDay: 1 }),
      flags: { ...BEFORE.flags, defaultAfterMinutes: 30 },
    }
    const report = run([item(1, { merge: null })], after)
    expect(report.cannotReplay).toEqual(["flags.defaultAfterMinutes"])
  })

  it("only the items of the changed class are evaluated: a class with no items has evaluated 0", () => {
    const report = run([item(1), item(2)], withAutonomy("sentry", "open_pr"))
    expect(report.evaluated).toBe(0)
  })

  it("is deterministic and reads no clock", () => {
    const items = Array.from({ length: 20 }, (_, i) => item(i + 1, { attemptsToday: i }))
    const spy = Object.getOwnPropertyDescriptor(Date, "now")
    Date.now = () => {
      throw new Error("the clock was read")
    }
    try {
      const a = run(items, withAttempts({ perDay: 5 }))
      const b = run(items, withAttempts({ perDay: 5 }))
      expect(b).toEqual(a)
    } finally {
      if (spy) Object.defineProperty(Date, "now", spy)
    }
  })

  it("holds at most 50 rows but counts them all, in time order", () => {
    const items = Array.from({ length: 80 }, (_, i) =>
      item(80 - i, { attemptsToday: 10, merge: null }),
    )
    const report = run(items, withAttempts({ perDay: 5 }))
    expect(report.rowsTotal).toBe(80)
    expect(report.rows).toHaveLength(ROWS_MAX)
    expect(report.startsRefused).toBe(80)
    const times = report.rows.map((r) => r.at.getTime())
    expect(times).toEqual([...times].sort((a, b) => a - b))
  })

  it("titles are plain text: control characters go, markup stays as characters, and it is cut", () => {
    const evil = `<img src=x onerror=alert(1)>\u0000‮ line\nbreak ${"x".repeat(400)}`
    const report = run(
      [item(1, { title: evil, attemptsToday: 10, merge: null })],
      withAttempts({ perDay: 5 }),
    )
    const title = report.rows[0]?.title ?? ""
    expect(title).toContain("<img src=x onerror=alert(1)>")
    const unsafe = Array.from(title).filter((c) => {
      const code = c.codePointAt(0) ?? 0
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0x202a && code <= 0x202e)
    })
    expect(unsafe).toEqual([])
    expect(title.length).toBeLessThanOrEqual(120)
  })

  it("an unchanged policy changes nothing and says so", () => {
    const report = run([item(1)], BEFORE)
    expect(report.rows).toEqual([])
    expect(report.changes).toEqual([])
    expect(report.evaluated).toBe(0)
  })

  it("REPLAY_LIMITS names everything the decision record lists", () => {
    for (const phrase of [
      "prompts",
      "model choices",
      "notification rules",
      "headroom reserve",
      "sandbox tools",
      "turn limit and timeout (recorded, not enforced)",
      "anything outside the candidate paths",
    ]) {
      expect(REPLAY_LIMITS, phrase).toContain(phrase)
    }
  })

  describe("honesty about what the record holds", () => {
    it("a widening change carries the note, and 'changed nothing' says it is among the work that started", () => {
      const items = [item(1, { merge: null })]
      for (const after of [
        withAttempts({ perDay: 50 }),
        withAutonomy("ci_failure", "auto_merge"),
      ]) {
        const report = run(items, after)
        expect(report.notes).toContain(WIDENING_NOTE)
        expect(report.headline).toContain("Among the 1 item that started")
        expect(report.headline).toContain("changed nothing")
      }
      expect(WIDENING_NOTE).toBe(
        "Only work that started is in the record: a wider limit shows what it would stop, not what it would add.",
      )
    })

    it("a narrowing change has no such note and keeps the plain headline", () => {
      const report = run([item(1, { merge: null })], withAttempts({ perDay: 5 }))
      expect(report.notes).toEqual([])
      expect(report.headline).toBe("Over 1 item, this would have changed nothing.")
    })

    it("a change that only widens a setting the record cannot show still says it", () => {
      const report = run([item(1, { merge: null })], withAttempts({ perItem: 9 }))
      expect(report.notes).toContain(WIDENING_NOTE)
    })
  })

  describe("the headline never reads as history or as a negative count", () => {
    const decided: FounderDecisions = { ...DECIDED, autoDispatch: { allowed: true } }
    const on = (p: PolicyConfig): PolicyConfig => ({
      ...p,
      flags: { ...p.flags, autoDispatch: true },
    })
    const one = [item(1, { merge: null })]

    it("words more and fewer starts by policy separately", () => {
      const more = run(one, on(withAutonomy("ci_failure", "open_pr")), {
        before: on(withAutonomy("ci_failure", "observe")),
        decisions: decided,
      })
      expect(more.headline).toContain("started 1 more item by policy")
      const fewer = run(one, on(withAutonomy("ci_failure", "observe")), {
        before: on(withAutonomy("ci_failure", "open_pr")),
        decisions: decided,
      })
      expect(fewer.headline).toContain("started 1 fewer item by policy")
      for (const r of [more, fewer]) expect(r.headline).not.toMatch(/-\d/)
    })

    it("a merge count is re-evaluated under the current policy, not history", () => {
      const report = run([item(1), item(2)], withAutonomy("ci_failure", "auto_merge"))
      expect(report.headline).toContain("merged 2 changes by policy instead of the 0")
      expect(report.headline).toContain("the current policy would allow")
    })
  })

  it("an item whose pull request never merged adds a note and no merge", () => {
    const report = run(
      [item(1, { merge: null, unmergedPullRequest: true }), item(2)],
      withAutonomy("ci_failure", "auto_merge"),
    )
    expect(report.mergeByPolicy).toBe(1)
    expect(report.notes.join(" ")).toContain("never merged")
  })
})
