import { describe, expect, it, vi } from "vitest"

import { DEFAULT_GUARDRAILS } from "../policy/guardrails"
import { METRIC_IDS } from "./constants"
import { computeMetricValues, computeSdlc } from "./compute"
import { sdlcFixture } from "./fixture"
import type { SdlcFacts } from "./types"

const view = () => {
  const { facts, now } = sdlcFixture()
  return computeSdlc(facts, { range: "7d", now, guardrails: DEFAULT_GUARDRAILS })
}
const tile = (id: string, v = view()) => v.groups.flatMap((g) => g.tiles).find((t) => t.id === id)!

describe("computeSdlc on the fixture (7d)", () => {
  it("has the four groups with the I26 tiles in order", () => {
    expect(view().groups.map((g) => [g.id, g.tiles.map((t) => t.id)])).toEqual([
      ["instability", ["changeFailRate", "reworkRate", "failedRecovery"]],
      ["throughput", ["itemsResolved", "leadTime", "signalToMerged", "deployFrequency"]],
      [
        "efficiency",
        [
          "autoResolvedShare",
          "touchesPerItem",
          "attemptsPerFix",
          "triagePrecision",
          "costPerResolved",
        ],
      ],
      ["outcome", ["stillResolved24h", "signalToFirstAction"]],
    ])
    for (const g of view().groups) expect(g.sub).not.toBe("")
  })
  it("carries the range, the bounds and generatedAt as ISO text", () => {
    const { now } = sdlcFixture()
    expect(view()).toMatchObject({
      range: "7d",
      from: "2032-01-02T00:00:00.000Z",
      to: now.toISOString(),
      generatedAt: now.toISOString(),
      deploy: { connected: false },
    })
  })
  it("changeFailRate 20, n 5, breached; reworkRate 20, breached", () => {
    expect(tile("changeFailRate")).toMatchObject({
      state: "value",
      value: 20,
      n: 5,
      lowSample: false,
      unit: "percent",
      guardrail: { state: "breached", kind: "guardrail", direction: "max", limit: 10 },
    })
    expect(tile("reworkRate").guardrail?.state).toBe("breached")
  })
  it("attemptsPerFix 1.5 n 4 is a strict watch and a low sample", () => {
    expect(tile("attemptsPerFix")).toMatchObject({
      value: 1.5,
      n: 4,
      lowSample: true,
      guardrail: { state: "watch", kind: "target" },
    })
    expect(tile("attemptsPerFix").note).toContain("25%")
  })
  it("stillResolved24h 100 n 3 is within; failedRecovery uses its target", () => {
    expect(tile("stillResolved24h")).toMatchObject({ value: 100, n: 3, lowSample: true })
    expect(tile("stillResolved24h").guardrail?.state).toBe("within")
    expect(tile("failedRecovery").guardrail).toMatchObject({ state: "watch", limit: 15 })
  })
  it("metrics without a guardrail carry none", () => {
    expect(tile("touchesPerItem").guardrail).toBeNull()
    expect(tile("costPerResolved")).toMatchObject({ value: 1.33, unit: "usd" })
  })
  it("deployFrequency is not_connected and has no value", () => {
    expect(tile("deployFrequency")).toMatchObject({
      state: "not_connected",
      value: null,
      n: null,
      guardrail: null,
      note: "No deploy source is connected",
    })
  })
  it("a window with n 4 is lowSample and n 5 is not", () => {
    expect(tile("attemptsPerFix").lowSample).toBe(true)
    expect(tile("triagePrecision").lowSample).toBe(false)
  })
  it("the series has one bucket per day, [0,2,0,1,0,0,0]", () => {
    expect(view().series.map((s) => s.count)).toEqual([0, 2, 0, 1, 0, 0, 0])
    expect(view().series).toHaveLength(7)
  })
  it("the 24h range returns 24 series buckets starting 2032-01-07T13:00Z", () => {
    const { facts, now } = sdlcFixture()
    const v = computeSdlc(facts, { range: "24h", now, guardrails: DEFAULT_GUARDRAILS })
    expect(v.series).toHaveLength(24)
    expect(v.series[0]?.start).toBe("2032-01-07T13:00:00.000Z")
  })
  it("stages, goals, sources and roles are assembled", () => {
    const v = view()
    expect(v.stages.map((s) => s.stage)).toEqual(["triage", "plan", "attempt", "review"])
    expect(v.goals).toEqual([
      {
        id: "goal-1",
        name: "Fix most signals without a founder",
        label: "Items done",
        unit: "%",
        current: 50,
        target: 80,
        progressPct: 62,
      },
    ])
    expect(v.sources.map((s) => s.source)).toEqual([
      "github_issue",
      "ci_failure",
      "manual",
      "sentry",
      "posthog",
    ])
    expect(v.sources[0]).toMatchObject({ items: 3, medianMinutes: 68.5, reopened: 1 })
    expect(v.roles.map((r) => [r.role, r.count])).toEqual([
      ["triager", 5],
      ["fixer", 6],
      ["reviewer", 6],
      ["verifier", 4],
    ])
  })
})

describe("the join with Task 3 on the fixture", () => {
  it("the time tiles are 68.5, 53.5, 6 and 90", () => {
    expect(tile("signalToMerged")).toMatchObject({ value: 68.5, n: 4 })
    expect(tile("leadTime")).toMatchObject({ value: 53.5, n: 4 })
    expect(tile("signalToFirstAction")).toMatchObject({ value: 6, n: 5 })
    expect(tile("failedRecovery")).toMatchObject({ value: 90, n: 1 })
  })
  it("the source medians are 68.5 (github_issue) and 70 (ci_failure), manual has none", () => {
    const s = view().sources
    expect(s.find((x) => x.source === "github_issue")).toMatchObject({
      items: 3,
      autoResolvedPct: 0,
      medianMinutes: 68.5,
      reopened: 1,
    })
    expect(s.find((x) => x.source === "ci_failure")).toMatchObject({
      items: 2,
      medianMinutes: 70,
      reopened: 1,
    })
    expect(s.find((x) => x.source === "manual")).toMatchObject({
      items: 1,
      autoResolvedPct: null,
      medianMinutes: null,
      reopened: 0,
    })
    for (const x of s.filter((y) => y.source === "sentry" || y.source === "posthog"))
      expect(x).toMatchObject({ connected: false, items: null, medianMinutes: null })
  })
  it("the four stage medians", () => {
    expect(view().stages).toEqual([
      { stage: "triage", medianMinutes: 3.5, n: 4 },
      { stage: "plan", medianMinutes: 4.5, n: 4 },
      { stage: "attempt", medianMinutes: 32.5, n: 4 },
      { stage: "review", medianMinutes: 23.5, n: 4 },
    ])
  })
  it("failedRecovery counts the unrecovered failures in its note", () => {
    expect(tile("failedRecovery").note).toBe("0 not yet recovered")
    const { facts, now } = sdlcFixture()
    // FAC-1's contract failed 40 minutes after its merge and it was never merged again.
    facts.events.push({
      itemId: "FAC-1",
      at: new Date("2032-01-03T10:30:00.000Z"),
      kind: "transition",
      fromState: "verify",
      toState: "reopened",
      actor: "system",
      reason: "contract_failed",
    })
    const v = computeSdlc(facts, { range: "7d", now, guardrails: DEFAULT_GUARDRAILS })
    expect(tile("failedRecovery", v)).toMatchObject({
      value: 90,
      n: 1,
      note: "1 not yet recovered",
    })
    expect(tile("changeFailRate", v).value).toBe(40)
  })
  it("a window without a failure has no recovery note", () => {
    const { facts, now } = sdlcFixture()
    const v = computeSdlc(
      { ...facts, events: facts.events.filter((e) => e.reason !== "contract_failed") },
      { range: "7d", now, guardrails: DEFAULT_GUARDRAILS },
    )
    expect(tile("failedRecovery", v)).toMatchObject({ state: "no_data", note: "" })
  })
  it("a reopen with reason revert_requested and its event are one failure", () => {
    const { facts, now } = sdlcFixture()
    const at = new Date("2032-01-03T10:30:00.000Z")
    facts.events.push(
      {
        itemId: "FAC-1",
        at,
        kind: "transition",
        fromState: "verify",
        toState: "reopened",
        actor: "system",
        reason: "revert_requested",
      },
      {
        itemId: "FAC-1",
        at: new Date(at.getTime() + 1),
        kind: "revert_requested",
        fromState: null,
        toState: null,
        actor: "founder",
        reason: null,
      },
    )
    const v = computeSdlc(facts, { range: "7d", now, guardrails: DEFAULT_GUARDRAILS })
    expect(tile("changeFailRate", v).value).toBe(40)
  })
})

describe("honest empty and group text", () => {
  it("every tile on empty facts has n null and is not lowSample", () => {
    const { now } = sdlcFixture()
    const empty: SdlcFacts = {
      items: [],
      events: [],
      attempts: [],
      goals: [],
      connected: { sources: [], deploys: false },
    }
    const v = computeSdlc(empty, { range: "7d", now, guardrails: DEFAULT_GUARDRAILS })
    const tiles = v.groups.flatMap((g) => g.tiles)
    expect(tiles).toHaveLength(14)
    for (const t of tiles) expect(t, t.id).toMatchObject({ n: null, lowSample: false })
  })
  it("the four group subtitles", () => {
    expect(view().groups.map((g) => g.sub)).toEqual([
      "Guardrails. Tuning may never trade these for speed.",
      "The speed measures. Lead time counts from the first fix attempt, signal to merged from the signal.",
      "Whether the agents earn their keep.",
      "Did the problem actually go away.",
    ])
  })
})

describe("previous period and trend", () => {
  const prevFacts = (): SdlcFacts => ({
    items: [
      {
        id: "P",
        number: 9,
        source: "github_issue",
        createdAt: new Date("2031-12-29T00:00:00Z"),
        mergedByPolicy: false,
      },
    ],
    events: [
      {
        itemId: "P",
        at: new Date("2031-12-30T10:00:00Z"),
        kind: "transition",
        fromState: "review",
        toState: "deploy",
        actor: "agent",
        reason: "pull_request_merged",
      },
      {
        itemId: "P",
        at: new Date("2031-12-31T10:00:00Z"),
        kind: "transition",
        fromState: "verify",
        toState: "done",
        actor: "system",
        reason: "window_passed",
      },
    ],
    attempts: [],
    goals: [],
    connected: { sources: ["github_issue"], deploys: false },
  })
  it("previous and trend come from prevFacts over the previous bounds", () => {
    const { facts, now } = sdlcFixture()
    const v = computeSdlc(facts, {
      range: "7d",
      now,
      guardrails: DEFAULT_GUARDRAILS,
      prevFacts: prevFacts(),
    })
    expect(tile("changeFailRate", v)).toMatchObject({ previous: 0, trend: "worse" })
    expect(tile("itemsResolved", v)).toMatchObject({ previous: 1, trend: "better" })
    // Not enough data in the previous period: previous and trend are null, not 0.
    expect(tile("attemptsPerFix", v)).toMatchObject({ previous: null, trend: null })
  })
  it("without prevFacts previous and trend are null", () => {
    expect(tile("changeFailRate")).toMatchObject({ previous: null, trend: null })
  })
})

describe("guardrail edge and honesty", () => {
  function merges(total: number, failed: number): SdlcFacts {
    const items: SdlcFacts["items"] = []
    const events: SdlcFacts["events"] = []
    for (let i = 0; i < total; i++) {
      const id = `M${i}`
      items.push({
        id,
        number: i,
        source: "github_issue",
        createdAt: new Date("2032-01-01T00:00:00Z"),
        mergedByPolicy: false,
      })
      events.push({
        itemId: id,
        at: new Date("2032-01-08T01:00:00Z"),
        kind: "transition",
        fromState: "review",
        toState: "deploy",
        actor: "agent",
        reason: "pull_request_merged",
      })
      if (i < failed)
        events.push({
          itemId: id,
          at: new Date("2032-01-08T02:00:00Z"),
          kind: "revert_requested",
          fromState: null,
          toState: null,
          actor: "founder",
          reason: null,
        })
    }
    return {
      items,
      events,
      attempts: [],
      goals: [],
      connected: { sources: ["github_issue"], deploys: false },
    }
  }
  const now = new Date("2032-01-08T12:30:00Z")
  const cfr = (f: SdlcFacts) =>
    tile("changeFailRate", computeSdlc(f, { range: "7d", now, guardrails: DEFAULT_GUARDRAILS }))
  it("a 10.0 percent changeFailRate is breached and 9.9 is within", () => {
    expect(cfr(merges(10, 1))).toMatchObject({ value: 10, guardrail: { state: "breached" } })
    expect(cfr(merges(101, 10))).toMatchObject({ value: 9.9, guardrail: { state: "within" } })
  })
  it("no data is not zero: no merges reads no_data with a no_data guardrail", () => {
    const t = cfr(merges(0, 0))
    expect(t).toMatchObject({ state: "no_data", value: null, n: null, lowSample: false })
    expect(t.guardrail?.state).toBe("no_data")
  })
  it("computeMetricValues returns every id and applies the scope", () => {
    const { facts } = sdlcFixture()
    const all = computeMetricValues(
      facts,
      { from: new Date("2032-01-02T00:00:00Z"), to: new Date("2032-01-08T12:30:00Z") },
      { signalClass: "ci_failure" },
    )
    expect(Object.keys(all).sort()).toEqual([...METRIC_IDS].sort())
    expect(all.changeFailRate.n).toBe(2)
    expect(all.signalToMerged).toMatchObject({ value: 70, n: 2 })
    expect(all.deployFrequency).toEqual({ state: "not_connected", value: null, n: null })
  })
  it("no metric function reads the clock", () => {
    const spy = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("clock read")
    })
    try {
      expect(view().groups).toHaveLength(4)
    } finally {
      spy.mockRestore()
    }
  })
})
