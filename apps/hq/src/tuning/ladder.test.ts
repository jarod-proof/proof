import { describe, expect, it } from "vitest"

import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig, SignalClass, UnlockRow } from "../policy/types"
import { ladderOf } from "./ladder"
import type { LadderItem } from "./types"

const SHIPPED: FounderDecisions = FOUNDER_DECISIONS
const OPEN: FounderDecisions = {
  ...SHIPPED,
  levelCeiling: { ...SHIPPED.levelCeiling, github_issue: "auto_merge", ci_failure: "auto_merge" },
}
const reached: UnlockRow[] = [
  {
    level: "auto_merge_tier3",
    state: "reached",
    needs: "",
    missing: [],
    journeys: null,
    blockedByDecision: false,
  },
]
const at = (cls: SignalClass, level: PolicyConfig["autonomy"][SignalClass]): PolicyConfig => ({
  ...DEFAULT_POLICY,
  autonomy: { ...DEFAULT_POLICY.autonomy, [cls]: level },
})

const NOW = Date.parse("2026-12-01T00:00:00Z")
// Newest first when `i` is small: item i is created i days before NOW.
const item = (i: number, o: Partial<LadderItem> = {}): LadderItem => {
  return {
    itemId: `item-${i}`,
    displayId: `#${100 - i}`,
    prNumber: 500 - i,
    createdAt: new Date(NOW - i * 86_400_000),
    hadFixAttempt: true,
    stopped: false,
    merged: true,
    open: false,
    reopenedAfterMerge: false,
    ...o,
  }
}
const many = (count: number, o: (i: number) => Partial<LadderItem> = () => ({})) =>
  Array.from({ length: count }, (_, i) => item(i, o(i)))
const run = (
  level: PolicyConfig["autonomy"][SignalClass],
  items: LadderItem[],
  extra: Partial<Parameters<typeof ladderOf>[0]> = {},
) =>
  ladderOf({
    cls: "github_issue",
    policy: at("github_issue", level),
    decisions: OPEN,
    unlocks: reached,
    connected: true,
    items,
    ...extra,
  })

describe("ladderOf: observe", () => {
  it("10 consecutive correct detections are eligible", () => {
    const e = run("observe", many(10))
    expect(e).toMatchObject({
      level: "observe",
      nextLevel: "open_pr",
      eligible: true,
      blockedBy: null,
      progress: { have: 10, need: 10, label: "10 of 10" },
    })
  })

  it("9 are not", () => {
    const e = run("observe", many(9))
    expect(e.eligible).toBe(false)
    expect(e.progress).toMatchObject({ have: 9, need: 10, label: "9 of 10" })
  })

  it("a stopped item breaks the streak", () => {
    const e = run(
      "observe",
      many(12, (i) => (i === 3 ? { stopped: true } : {})),
    )
    expect(e.progress).toMatchObject({ have: 3, label: "3 of 10" })
    expect(e.eligible).toBe(false)
  })

  it("the order of the input does not matter: the newest come first", () => {
    const items = many(12, (i) => (i === 3 ? { stopped: true } : {})).reverse()
    expect(run("observe", items).progress.have).toBe(3)
  })

  it("an item nobody decided yet is skipped, not counted", () => {
    const e = run(
      "observe",
      many(6, (i) => (i === 0 ? { hadFixAttempt: false, merged: false, open: true } : {})),
    )
    expect(e.progress.have).toBe(5)
  })

  it("counts at most what it needs and lists the evidence, anchored on the newest", () => {
    const e = run("observe", many(30))
    expect(e.counted).toHaveLength(10)
    expect(e.counted[0]).toEqual({ displayId: "#100", prNumber: 500 })
    expect(e.anchorItemId).toBe("item-0")
  })
})

describe("ladderOf: open_pr", () => {
  it("20 clean merges are eligible", () => {
    const e = run("open_pr", many(20))
    expect(e).toMatchObject({
      level: "open_pr",
      nextLevel: "auto_merge",
      eligible: true,
      progress: { have: 20, need: 20, label: "20 of 20" },
    })
    expect(e.counted).toHaveLength(20)
    expect(e.counted[0]).toEqual({ displayId: "#100", prNumber: 500 })
  })

  it("a reopened merge in position 3 breaks the streak", () => {
    const e = run(
      "open_pr",
      many(25, (i) => (i === 2 ? { reopenedAfterMerge: true } : {})),
    )
    expect(e.progress.have).toBe(2)
    expect(e.eligible).toBe(false)
  })

  it("open items are skipped", () => {
    const e = run(
      "open_pr",
      many(21, (i) => (i === 0 ? { open: true, merged: false } : {})),
    )
    expect(e.progress.have).toBe(20)
    expect(e.counted[0]?.displayId).toBe("#99")
  })

  it("under the shipped decisions an open_pr class is blocked by the founders", () => {
    const e = run("open_pr", many(20), { decisions: SHIPPED })
    expect(e).toMatchObject({ eligible: false, blockedBy: "founder_decision" })
    expect(e.progress.have).toBe(20)
  })

  it("promotion to auto-merge also needs the readiness unlock", () => {
    const e = run("open_pr", many(20), { unlocks: null })
    expect(e).toMatchObject({ eligible: false, blockedBy: "readiness" })
  })
})

describe("ladderOf: auto_merge", () => {
  it("2 reopens in the newest 20 outcomes is a demotion", () => {
    const e = run(
      "auto_merge",
      many(25, (i) => (i === 4 || i === 19 ? { reopenedAfterMerge: true } : {})),
    )
    expect(e).toMatchObject({
      level: "auto_merge",
      nextLevel: null,
      eligible: false,
      demotionDue: true,
      progress: { have: 2, need: 2, label: "2 of 2 used" },
    })
  })

  it("1 reopen is not, and a reopen outside the newest 20 is not counted", () => {
    const one = run(
      "auto_merge",
      many(25, (i) => (i === 4 ? { reopenedAfterMerge: true } : {})),
    )
    expect(one.demotionDue).toBe(false)
    expect(one.progress.label).toBe("1 of 2 used")
    const old = run(
      "auto_merge",
      many(25, (i) => (i === 4 || i === 20 ? { reopenedAfterMerge: true } : {})),
    )
    expect(old.demotionDue).toBe(false)
    const edge = run(
      "auto_merge",
      many(25, (i) => (i === 4 || i === 19 ? { reopenedAfterMerge: true } : {})),
    )
    expect(edge.demotionDue).toBe(true)
  })

  it("only the other levels never demote", () => {
    expect(
      run(
        "open_pr",
        many(20, () => ({ reopenedAfterMerge: true })),
      ).demotionDue,
    ).toBe(false)
  })
})

describe("ladderOf: edges", () => {
  it("a class that is not connected shows no counts", () => {
    const e = run("observe", many(10), { connected: false })
    expect(e.connected).toBe(false)
    expect(e.progress).toMatchObject({ have: 0, label: "Not connected" })
    expect(e.counted).toEqual([])
    expect(e.anchorItemId).toBeNull()
    expect(e.eligible).toBe(false)
  })

  it("a level above the code's hard ceiling is never promotable", () => {
    const e = ladderOf({
      cls: "readiness_setup",
      policy: at("readiness_setup", "auto_merge"),
      decisions: OPEN,
      unlocks: reached,
      connected: true,
      items: many(30),
    })
    expect(e).toMatchObject({ eligible: false, nextLevel: null, blockedBy: "founder_decision" })
    expect(e.rule).toMatch(/fixed ceiling/i)
  })

  it("a class at its hard ceiling with decisions allowing more is not eligible", () => {
    const e = ladderOf({
      cls: "readiness_setup",
      policy: at("readiness_setup", "open_pr"),
      decisions: {
        ...OPEN,
        levelCeiling: { ...OPEN.levelCeiling, readiness_setup: "auto_merge" },
      },
      unlocks: reached,
      connected: true,
      items: many(30),
    })
    expect(e).toMatchObject({
      level: "open_pr",
      eligible: false,
      nextLevel: null,
      blockedBy: "founder_decision",
    })
    expect(e.rule).toMatch(/fixed ceiling/i)
  })

  it("a policy level the founders' ceiling clamps reads the clamped level", () => {
    const e = run("auto_merge", many(3), { decisions: SHIPPED })
    expect(e.level).toBe("open_pr")
    expect(e.nextLevel).toBe("auto_merge")
    expect(e.blockedBy).toBe("founder_decision")
  })

  it("an empty history has nothing counted", () => {
    const e = run("observe", [])
    expect(e.progress).toMatchObject({ have: 0, need: 10, label: "0 of 10" })
    expect(e.anchorItemId).toBeNull()
  })

  it("carries the class label and a rule", () => {
    const e = run("observe", many(1))
    expect(e.cls).toBe("github_issue")
    expect(e.label).toBe("GitHub issues")
    expect(e.rule.length).toBeGreaterThan(0)
  })
})
