import { describe, expect, it } from "vitest"

import { DEFAULT_GUARDRAILS, type GuardrailConfig } from "../policy/guardrails"
import {
  GUARDRAIL_MIN_SAMPLE,
  LOW_SAMPLE,
  RESOLVED_AFTER_HOURS,
  REWORK_DAYS,
  TREND_SAME_BAND,
  METRIC_IDS,
  METRIC_LABELS,
  METRIC_UNITS,
  type MetricId,
} from "./constants"
import { METRIC_DEFINITIONS, guardrailState, statusTextOf, trendOf } from "./definitions"

const max = (limit: number, kind: GuardrailConfig["kind"] = "guardrail"): GuardrailConfig => ({
  kind,
  direction: "max",
  limit,
})
const min = (limit: number): GuardrailConfig => ({ kind: "guardrail", direction: "min", limit })

describe("METRIC_DEFINITIONS", () => {
  it("every MetricId has a definition and every definition names its unit and its denominator", () => {
    expect(Object.keys(METRIC_DEFINITIONS).sort()).toEqual([...METRIC_IDS].sort())
    for (const id of METRIC_IDS) {
      const text = METRIC_DEFINITIONS[id]
      expect(text, id).toContain(`Unit: ${METRIC_UNITS[id]}.`)
      expect(text, id).toMatch(/Denominator: \S+/)
      expect(METRIC_LABELS[id], id).not.toBe("")
    }
  })

  it("states the touch rules and names item.createdAt", () => {
    for (const id of ["autoResolvedShare", "touchesPerItem"] as const) {
      expect(METRIC_DEFINITIONS[id], id).toContain("ONE touch")
      expect(METRIC_DEFINITIONS[id], id).toContain("unknown merger counts as a person")
      expect(METRIC_DEFINITIONS[id], id).toContain("auto_merge_decided")
    }
    expect(METRIC_DEFINITIONS.signalToMerged).toContain("item.createdAt")
    expect(METRIC_DEFINITIONS.signalToFirstAction).toContain("item.createdAt")
  })

  it("pins the pinned numbers", () => {
    expect([
      GUARDRAIL_MIN_SAMPLE,
      LOW_SAMPLE,
      REWORK_DAYS,
      RESOLVED_AFTER_HOURS,
      TREND_SAME_BAND,
    ]).toEqual([3, 5, 7, 24, 0.05])
    expect(METRIC_LABELS.leadTime).toBe("Lead time to merge")
    expect(METRIC_LABELS.failedRecovery).toBe("Failed change recovery")
  })

  it("the default guardrails match the plan", () => {
    expect(DEFAULT_GUARDRAILS.changeFailRate).toEqual(max(10))
    expect(DEFAULT_GUARDRAILS.stillResolved24h).toEqual(min(85))
  })
})

describe("guardrailState", () => {
  it("is strict at the limit", () => {
    expect(guardrailState(10, max(10))).toBe("breached")
    expect(guardrailState(9.9, max(10))).toBe("within")
    expect(guardrailState(85, min(85))).toBe("breached")
    expect(guardrailState(85.1, min(85))).toBe("within")
  })
  it("a target watches instead of breaching", () => {
    expect(guardrailState(1.5, max(1.5, "target"))).toBe("watch")
    expect(guardrailState(18, max(15, "target"))).toBe("watch")
    expect(guardrailState(14, max(15, "target"))).toBe("within")
  })
  it("no value is no_data, never within", () => {
    expect(guardrailState(null, max(10))).toBe("no_data")
    expect(guardrailState(null, min(85))).toBe("no_data")
    expect(guardrailState(0, max(10))).toBe("within")
  })
})

describe("trendOf", () => {
  it("reads the direction of each metric", () => {
    expect(trendOf("leadTime", 38, 47)).toBe("better")
    expect(trendOf("leadTime", 60, 47)).toBe("worse")
    expect(trendOf("itemsResolved", 9, 6)).toBe("better")
    expect(trendOf("stillResolved24h", 70, 90)).toBe("worse")
  })
  it("is same within the 5% band and at the edge, not beyond it", () => {
    expect(trendOf("leadTime", 47, 47.5)).toBe("same")
    expect(trendOf("leadTime", 100, 100)).toBe("same")
    expect(trendOf("leadTime", 105, 100)).toBe("same")
    expect(trendOf("leadTime", 105.1, 100)).toBe("worse")
  })
  it("is null without both values and handles a zero previous", () => {
    expect(trendOf("leadTime", null, 47)).toBeNull()
    expect(trendOf("leadTime", 47, null)).toBeNull()
    expect(trendOf("changeFailRate", 0, 0)).toBe("same")
    expect(trendOf("changeFailRate", 10, 0)).toBe("worse")
  })
})

describe("statusTextOf", () => {
  const base = { state: "value" as const, trend: null, guardrail: null }
  const g = (
    state: "within" | "watch" | "breached" | "no_data",
    direction: "max" | "min",
    limit: number,
  ) => ({ state, kind: "guardrail", direction, limit })

  it("words a guardrail", () => {
    expect(statusTextOf({ ...base, id: "changeFailRate", guardrail: g("within", "max", 10) })).toBe(
      "Within, under 10%",
    )
    expect(
      statusTextOf({ ...base, id: "changeFailRate", guardrail: g("breached", "max", 10) }),
    ).toBe("Breached, under 10%")
    expect(statusTextOf({ ...base, id: "failedRecovery", guardrail: g("watch", "max", 15) })).toBe(
      "Watch, target 15 min",
    )
    expect(
      statusTextOf({ ...base, id: "stillResolved24h", guardrail: g("within", "min", 85) }),
    ).toBe("Within, over 85%")
    expect(statusTextOf({ ...base, id: "attemptsPerFix", guardrail: g("watch", "max", 1.5) })).toBe(
      "Watch, target 1.5",
    )
  })

  it("words a trend with no guardrail", () => {
    const better = (id: MetricId) => statusTextOf({ ...base, id, trend: "better" })
    for (const id of [
      "leadTime",
      "signalToMerged",
      "failedRecovery",
      "costPerResolved",
      "attemptsPerFix",
    ] as const) {
      expect(better(id), id).toBe("Improving")
    }
    for (const id of [
      "itemsResolved",
      "autoResolvedShare",
      "triagePrecision",
      "stillResolved24h",
    ] as const) {
      expect(better(id), id).toBe("Rising")
    }
    expect(better("touchesPerItem")).toBe("Falling")
    expect(statusTextOf({ ...base, id: "leadTime", trend: "worse" })).toBe(
      "Worse than the previous period",
    )
    expect(statusTextOf({ ...base, id: "leadTime", trend: "same" })).toBe("Steady")
  })

  it("words the states with no value", () => {
    expect(statusTextOf({ ...base, id: "leadTime" })).toBe("No target set")
    expect(statusTextOf({ ...base, id: "leadTime", state: "no_data" })).toBe("No data in range")
    expect(
      statusTextOf({
        ...base,
        id: "changeFailRate",
        state: "no_data",
        guardrail: g("no_data", "max", 10),
      }),
    ).toBe("No data in range")
    expect(statusTextOf({ ...base, id: "deployFrequency", state: "not_connected" })).toBe(
      "Not connected",
    )
  })
})
