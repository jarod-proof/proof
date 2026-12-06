import { describe, expect, it } from "vitest"

import { evaluateExperiment } from "./evaluate"
import type { EvalInput } from "./types"

const T0 = new Date("2026-12-01T00:00:00Z")
const hours = (h: number) => new Date(T0.getTime() + h * 3_600_000)
type Metrics = EvalInput["measured"]["metrics"]
const none = Object.fromEntries(
  [
    "changeFailRate",
    "reworkRate",
    "failedRecovery",
    "itemsResolved",
    "leadTime",
    "signalToMerged",
    "deployFrequency",
    "autoResolvedShare",
    "touchesPerItem",
    "attemptsPerFix",
    "triagePrecision",
    "costPerResolved",
    "stillResolved24h",
    "signalToFirstAction",
  ].map((id) => [id, { state: "no_data", value: null, n: null }]),
) as Metrics

function input(
  o: {
    exp?: Partial<EvalInput["exp"]>
    measured?: Partial<EvalInput["measured"]>
    now?: Date
  } = {},
): EvalInput {
  return {
    exp: {
      windowKind: "items",
      windowN: 15,
      startedAt: T0,
      primaryMetric: "changeFailRate",
      primaryDirection: "lower",
      guardrails: [],
      autoKeep: true,
      widening: false,
      baselinePrimary: 10,
      ...o.exp,
    },
    measured: { concluded: 0, metrics: none, ...o.measured },
    now: o.now ?? hours(1),
  }
}
const withPrimary = (value: number | null, n = 5): Metrics => ({
  ...none,
  changeFailRate:
    value === null ? { state: "no_data", value: null, n: null } : { state: "value", value, n },
})

describe("evaluateExperiment: guardrails", () => {
  it("a tripped guardrail needs the minimum sample", () => {
    const e = (n: number) =>
      evaluateExperiment(
        input({
          exp: { guardrails: [{ id: "changeFailRate", limit: 10, direction: "max" }] },
          measured: {
            concluded: 3,
            metrics: { ...none, changeFailRate: { state: "value", value: 33.3, n } },
          },
        }),
      )
    expect(e(2).verdict).toBe("continue")
    expect(e(3)).toMatchObject({
      verdict: "revert_guardrail",
      tripped: [{ id: "changeFailRate", value: 33.3, limit: 10 }],
    })
  })

  it("a value exactly at the limit trips (within is strict)", () => {
    const r = evaluateExperiment(
      input({
        exp: { guardrails: [{ id: "changeFailRate", limit: 10, direction: "max" }] },
        measured: { concluded: 3, metrics: withPrimary(10, 4) },
      }),
    )
    expect(r.verdict).toBe("revert_guardrail")
  })

  it("a min guardrail trips at or below its limit", () => {
    const m: Metrics = { ...none, stillResolved24h: { state: "value", value: 85, n: 6 } }
    const r = evaluateExperiment(
      input({
        exp: { guardrails: [{ id: "stillResolved24h", limit: 85, direction: "min" }] },
        measured: { concluded: 6, metrics: m },
      }),
    )
    expect(r.tripped).toEqual([{ id: "stillResolved24h", value: 85, limit: 85 }])
  })

  it("a no_data guardrail never trips", () => {
    const r = evaluateExperiment(
      input({
        exp: { guardrails: [{ id: "changeFailRate", limit: 10, direction: "max" }] },
        measured: {
          concluded: 5,
          metrics: { ...none, changeFailRate: { state: "no_data", value: 99, n: 9 } },
        },
      }),
    )
    expect(r.tripped).toEqual([])
    expect(r.verdict).toBe("continue")
  })

  it("a guardrail within its limit does not trip", () => {
    const r = evaluateExperiment(
      input({
        exp: { guardrails: [{ id: "changeFailRate", limit: 10, direction: "max" }] },
        measured: { concluded: 5, metrics: withPrimary(9.9, 6) },
      }),
    )
    expect(r.tripped).toEqual([])
  })

  it("a trip reverts even before the window ends", () => {
    const r = evaluateExperiment(
      input({
        exp: { guardrails: [{ id: "changeFailRate", limit: 10, direction: "max" }] },
        measured: { concluded: 3, metrics: withPrimary(50, 3) },
      }),
    )
    expect(r.progress.done).toBeLessThan(r.progress.of)
    expect(r.verdict).toBe("revert_guardrail")
  })
})

describe("evaluateExperiment: progress and window", () => {
  it("an items window counts concluded items", () => {
    const r = evaluateExperiment(input({ measured: { concluded: 9, metrics: none } }))
    expect(r.progress).toMatchObject({ done: 9, of: 15, pct: 60, label: "9 of 15 items" })
  })

  it("a days window counts whole days since the start", () => {
    const r = evaluateExperiment(input({ exp: { windowKind: "days", windowN: 7 }, now: hours(96) }))
    expect(r.progress).toMatchObject({ done: 4, of: 7, pct: 57, label: "4 of 7 days" })
    expect(r.verdict).toBe("continue")
  })

  it("a days window is complete after its days", () => {
    const r = evaluateExperiment(
      input({
        exp: { windowKind: "days", windowN: 7 },
        measured: { concluded: 2, metrics: withPrimary(8, 4) },
        now: hours(7 * 24),
      }),
    )
    expect(r.verdict).toBe("keep")
  })

  it("an items window ends after 14 days even when incomplete", () => {
    const base = {
      exp: { widening: true },
      measured: { concluded: 4, metrics: withPrimary(8, 4) },
    }
    const ended = evaluateExperiment(input({ ...base, now: hours(14 * 24) }))
    expect(ended.progress.label).toBe("window ended after 14 days: 4 of 15 items")
    expect(ended.tripped).toEqual([])
    expect(ended.verdict).toBe("await_founder")
    const early = evaluateExperiment(input({ ...base, now: hours(13 * 24 + 23) }))
    expect(early.verdict).toBe("continue")
    expect(early.progress.label).toBe("4 of 15 items")
  })

  it("never reports more done than the window holds", () => {
    const r = evaluateExperiment(
      input({ measured: { concluded: 20, metrics: withPrimary(5, 20) } }),
    )
    expect(r.progress).toMatchObject({ done: 15, of: 15, pct: 100 })
  })
})

describe("evaluateExperiment: the verdict at the end of the window", () => {
  const done = (value: number | null, o: Partial<EvalInput["exp"]> = {}) =>
    evaluateExperiment(
      input({ exp: o, measured: { concluded: 15, metrics: withPrimary(value, 15) } }),
    )

  it("better than the baseline and auto-keep keeps", () => {
    expect(done(8).verdict).toBe("keep")
  })

  it("a widening is never kept without a founder", () => {
    expect(done(8, { widening: true }).verdict).toBe("await_founder")
  })

  it("autoKeep false waits for a founder", () => {
    expect(done(8, { autoKeep: false }).verdict).toBe("await_founder")
  })

  it("worse than the tolerance reverts as regressed", () => {
    expect(done(11.1).verdict).toBe("revert_regressed")
    expect(done(11).verdict).not.toBe("revert_regressed")
  })

  it("a higher-is-better primary regresses downwards", () => {
    const hi = (v: number) =>
      evaluateExperiment(
        input({
          exp: { primaryDirection: "higher", baselinePrimary: 100 },
          measured: { concluded: 15, metrics: withPrimary(v, 15) },
        }),
      )
    expect(hi(89).verdict).toBe("revert_regressed")
    expect(hi(120).verdict).toBe("keep")
  })

  it("the regression boundary is relative to the baseline, lower and higher", () => {
    const at = (v: number, baseline: number, dir: "lower" | "higher") =>
      evaluateExperiment(
        input({
          exp: { primaryDirection: dir, baselinePrimary: baseline },
          measured: { concluded: 15, metrics: withPrimary(v, 15) },
        }),
      ).verdict
    expect(at(5.5, 5, "lower")).not.toBe("revert_regressed")
    expect(at(5.51, 5, "lower")).toBe("revert_regressed")
    expect(at(90, 100, "higher")).not.toBe("revert_regressed")
    expect(at(89.9, 100, "higher")).toBe("revert_regressed")
  })

  it("a value equal to the baseline keeps", () => {
    expect(done(10).verdict).toBe("keep")
  })

  it("worse than the baseline but inside the tolerance waits for a founder", () => {
    const r = done(10.5)
    expect(r.verdict).toBe("await_founder")
    expect(r.reason).toContain("slightly worse than")
  })

  it("no baseline, or no primary value, waits for a founder", () => {
    expect(done(8, { baselinePrimary: null }).verdict).toBe("await_founder")
    expect(done(null).verdict).toBe("await_founder")
  })

  it("incomplete and clean continues", () => {
    const r = evaluateExperiment(input({ measured: { concluded: 5, metrics: withPrimary(8, 5) } }))
    expect(r.verdict).toBe("continue")
    expect(r.reason.length).toBeGreaterThan(0)
    expect(r.sofar.length).toBeGreaterThan(0)
  })
})
