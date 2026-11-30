import { describe, expect, it } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import {
  AUTO_MERGE_NEEDS_DECISION,
  draftProblems,
  levelBlockers,
  parseLines,
  parseRefusal,
  samePolicy,
  WAITING_FOR_DECISION,
} from "./policy-draft"

const fixture = () => autonomyPolicyFixture()
const decisions = (over: Partial<ReturnType<typeof fixture>["decisions"]> = {}) => ({
  ...fixture().decisions,
  ...over,
})

describe("samePolicy", () => {
  it("compares by value, whatever the key order, and notices every kind of change", () => {
    const a = fixture().policy
    expect(samePolicy(a, structuredClone(a))).toBe(true)
    const reordered = JSON.parse(JSON.stringify(a)) as typeof a
    reordered.attempts = { timeoutMinutes: 20, turnLimit: 60, perDay: 40, perItem: 3 }
    expect(samePolicy(a, reordered)).toBe(true)
    const b = structuredClone(a)
    b.autonomy.sentry = "open_pr"
    expect(samePolicy(a, b)).toBe(false)
    const c = structuredClone(a)
    c.sandboxTools = c.sandboxTools.slice(1)
    expect(samePolicy(a, c)).toBe(false)
    const d = structuredClone(a)
    d.tiers.tier1.paths = ["a/**"]
    expect(samePolicy(a, d)).toBe(false)
  })
})

describe("levelBlockers: why a level cannot be pressed", () => {
  it("undecided: Open PR is free; Auto-merge is above the ceiling and needs the auto-merge decision, and says both", () => {
    expect(levelBlockers("sentry", decisions())).toEqual({
      auto_merge: [WAITING_FOR_DECISION, AUTO_MERGE_NEEDS_DECISION],
    })
  })

  it("a level above the founders' ceiling for that class is waiting for a decision", () => {
    const d = decisions({
      levelCeiling: { ...fixture().decisions.levelCeiling, sentry: "observe" },
    })
    expect(levelBlockers("sentry", d)).toEqual({
      open_pr: [WAITING_FOR_DECISION],
      auto_merge: [WAITING_FOR_DECISION, AUTO_MERGE_NEEDS_DECISION],
    })
  })

  it("with auto-merge decided, a level over the ceiling still waits, and one under it is free", () => {
    const d = decisions({
      autoMerge: true,
      levelCeiling: { ...fixture().decisions.levelCeiling, sentry: "open_pr" },
    })
    expect(levelBlockers("sentry", d)).toEqual({ auto_merge: [WAITING_FOR_DECISION] })
    const all = decisions({
      autoMerge: true,
      levelCeiling: { ...fixture().decisions.levelCeiling, sentry: "auto_merge" },
    })
    expect(levelBlockers("sentry", all)).toEqual({})
  })

  it("auto-merge decided in the ceiling but not in the flag still says it needs the decision", () => {
    const d = decisions({
      autoMerge: false,
      levelCeiling: { ...fixture().decisions.levelCeiling, sentry: "auto_merge" },
    })
    expect(levelBlockers("sentry", d)).toEqual({ auto_merge: [AUTO_MERGE_NEEDS_DECISION] })
  })

  it("readiness setup is capped at Open PR in code whatever the decisions say, and never 'waiting'", () => {
    const all = decisions({
      autoMerge: true,
      levelCeiling: Object.fromEntries(
        Object.keys(fixture().decisions.levelCeiling).map((c) => [c, "auto_merge"]),
      ) as ReturnType<typeof fixture>["decisions"]["levelCeiling"],
    })
    expect(Object.keys(levelBlockers("readiness_setup", all))).toEqual(["auto_merge"])
    expect(levelBlockers("readiness_setup", all).auto_merge).toEqual([
      "Capped at Open PR in code, whatever is decided",
    ])
    // undecided too: the cap is the whole reason, a decision would not lift it
    expect(levelBlockers("readiness_setup", decisions()).auto_merge).toEqual([
      "Capped at Open PR in code, whatever is decided",
    ])
    expect(levelBlockers("sentry", all)).toEqual({})
  })

  it("Observe is never blocked", () => {
    for (const cls of Object.keys(fixture().decisions.levelCeiling) as "sentry"[]) {
      expect(levelBlockers(cls, decisions()).observe).toBeUndefined()
    }
  })
})

describe("draftProblems: the bounds a screen can tell without asking hq", () => {
  const bad = (edit: (p: ReturnType<typeof fixture>["policy"]) => void) => {
    const p = structuredClone(fixture().policy)
    edit(p)
    return draftProblems(p)
  }

  it("a policy inside its bounds has none", () => {
    expect(draftProblems(fixture().policy)).toEqual([])
  })

  it("names each budget outside its own bounds, at its own path, in words", () => {
    const cases: [string, (p: ReturnType<typeof fixture>["policy"]) => void][] = [
      ["attempts.perItem", (p) => void (p.attempts.perItem = 0)],
      ["attempts.perItem", (p) => void (p.attempts.perItem = 11)],
      ["attempts.perDay", (p) => void (p.attempts.perDay = 0)],
      ["attempts.perDay", (p) => void (p.attempts.perDay = 201)],
      ["attempts.turnLimit", (p) => void (p.attempts.turnLimit = 0)],
      ["attempts.turnLimit", (p) => void (p.attempts.turnLimit = 201)],
      ["attempts.timeoutMinutes", (p) => void (p.attempts.timeoutMinutes = 0)],
      ["attempts.timeoutMinutes", (p) => void (p.attempts.timeoutMinutes = 121)],
      ["headroomReservePercent", (p) => void (p.headroomReservePercent = -1)],
      ["headroomReservePercent", (p) => void (p.headroomReservePercent = 91)],
    ]
    for (const [path, edit] of cases) {
      const problems = bad(edit)
      expect(
        problems.map((v) => v.path),
        path,
      ).toEqual([path])
      expect(problems[0]?.message).toMatch(/whole number from \d+ to \d+/)
    }
  })

  it("a fraction or an empty field (NaN) is out too, and the edges are in", () => {
    expect(bad((p) => void (p.attempts.perItem = 2.5)).map((v) => v.path)).toEqual([
      "attempts.perItem",
    ])
    expect(bad((p) => void (p.attempts.perDay = Number.NaN)).map((v) => v.path)).toEqual([
      "attempts.perDay",
    ])
    expect(
      bad((p) => {
        p.attempts = { perItem: 10, perDay: 200, turnLimit: 200, timeoutMinutes: 120 }
        p.headroomReservePercent = 90
      }),
    ).toEqual([])
    expect(
      bad((p) => {
        p.attempts = { perItem: 1, perDay: 1, turnLimit: 1, timeoutMinutes: 1 }
        p.headroomReservePercent = 0
      }),
    ).toEqual([])
  })
})

describe("parseLines", () => {
  it("one entry per non-empty line, trimmed", () => {
    expect(parseLines("  a/** \n\n b/*.ts\r\n")).toEqual(["a/**", "b/*.ts"])
    expect(parseLines("")).toEqual([])
    expect(parseLines(" \n \n")).toEqual([])
  })
})

describe("parseRefusal: hq's hint, a path and a message to a line", () => {
  it("reads 'path: message' lines and keeps anything else out of the fields", () => {
    const hint = [
      "autonomy.sentry: a level above what the founders decided",
      "tiers.tier2.paths.0: payments/** belongs to Tier 1",
      "(+3 more)",
      "",
    ].join("\n")
    expect(parseRefusal(hint)).toEqual({
      violations: [
        {
          path: "autonomy.sentry",
          rule: "refused",
          message: "a level above what the founders decided",
        },
        { path: "tiers.tier2.paths.0", rule: "refused", message: "payments/** belongs to Tier 1" },
      ],
      rest: ["(+3 more)"],
    })
  })

  it("a null or empty hint is nothing", () => {
    expect(parseRefusal(null)).toEqual({ violations: [], rest: [] })
    expect(parseRefusal("")).toEqual({ violations: [], rest: [] })
  })

  it("markup stays text: it is carried byte for byte", () => {
    const parsed = parseRefusal("autonomy.sentry: <b>x</b> [l](http://x)")
    expect(parsed.violations[0]?.message).toBe("<b>x</b> [l](http://x)")
  })
})
