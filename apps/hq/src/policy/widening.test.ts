import { describe, expect, it } from "vitest"

import { SYSTEM_SAVE_PATHS } from "./constants"
import { classifyChange, isSystemSavePath, isWidening, valuesEqual } from "./widening"

type Row = [path: string, before: unknown, after: unknown, result: "narrows" | "widens"]

// Each row reads "path before -> after is result". A change is narrows only when provably so.
const TABLE: Row[] = [
  ["autonomy.ci_failure", "observe", "open_pr", "widens"],
  ["autonomy.ci_failure", "open_pr", "observe", "narrows"],
  ["autonomy.ci_failure", "open_pr", "auto_merge", "widens"],
  ["autonomy.ci_failure", "auto_merge", "open_pr", "narrows"],
  ["autonomy.ci_failure", "auto_merge", "observe", "narrows"],
  ["attempts.perDay", 40, 60, "widens"],
  ["attempts.perDay", 40, 20, "narrows"],
  ["attempts.perItem", 3, 2, "narrows"],
  ["attempts.perItem", 2, 3, "widens"],
  ["attempts.turnLimit", 60, 45, "narrows"],
  ["attempts.turnLimit", 45, 60, "widens"],
  ["attempts.timeoutMinutes", 20, 10, "narrows"],
  ["attempts.timeoutMinutes", 10, 20, "widens"],
  ["headroomReservePercent", 0, 30, "narrows"],
  ["headroomReservePercent", 30, 0, "widens"],
  ["autoMerge.maxDiffLines", 200, 100, "narrows"],
  ["autoMerge.maxDiffLines", 200, 300, "widens"],
  ["notifications.guardrail_tripped", "push", "digest", "widens"],
  ["notifications.guardrail_tripped", "digest", "push", "narrows"],
  ["notifications.guardrail_tripped", "digest", "off", "widens"],
  ["notifications.guardrail_tripped", "off", "digest", "narrows"],
  ["notifications.everything_else", "off", "push", "narrows"],
  // no defined direction: always widens
  ["tiers.tier1.paths", ["a"], [], "widens"],
  ["tiers.tier1.paths", [], ["a"], "widens"],
  ["tiers.tier2.paths", ["a"], [], "widens"],
  ["flags.autoDispatch", false, true, "widens"],
  ["flags.autoDispatch", true, false, "widens"],
  ["guardrails.changeFailRate.limit", 10, 15, "widens"],
  ["guardrails.changeFailRate.limit", 10, 5, "widens"],
  ["sandboxTools", ["Read", "Edit"], ["Read"], "widens"],
  ["some.unknown.path", 2, 1, "widens"],
  ["", 2, 1, "widens"],
]

describe("classifyChange", () => {
  it.each(TABLE)("%s %j -> %j %s", (path, before, after, result) => {
    expect(classifyChange({ path, before, after })).toBe(result)
  })

  it("anything not provably narrower widens: equal values, wrong types, NaN, non-levels, unknown classes", () => {
    const widens: Row[] = [
      ["attempts.perDay", 40, 40, "widens"],
      ["attempts.perDay", 40, 39.5, "widens"],
      ["attempts.perDay", "40", "20", "widens"],
      ["attempts.perDay", 40, Number.NaN, "widens"],
      ["attempts.perDay", Number.NaN, 20, "widens"],
      ["attempts.perDay", 40, null, "widens"],
      ["attempts.perDay", 40, undefined, "widens"],
      ["attempts.perDay", 40, -Infinity, "widens"],
      ["headroomReservePercent", 30, 30, "widens"],
      ["headroomReservePercent", 0, 30.5, "widens"],
      ["autonomy.ci_failure", "open_pr", "open_pr", "widens"],
      ["autonomy.ci_failure", "open_pr", "nothing", "widens"],
      ["autonomy.ci_failure", "nothing", "observe", "widens"],
      ["autonomy.ci_failure", "open_pr", undefined, "widens"],
      ["autonomy.ci_failure", "open_pr", 0, "widens"],
      ["autonomy.slack", "open_pr", "observe", "widens"],
      ["autonomy", "open_pr", "observe", "widens"],
      ["autonomy.ci_failure.x", "open_pr", "observe", "widens"],
      ["autonomy.__proto__", "open_pr", "observe", "widens"],
      ["notifications.guardrail_tripped", "digest", "digest", "widens"],
      ["notifications.guardrail_tripped", "digest", "loud", "widens"],
      ["notifications.nothing", "off", "push", "widens"],
    ]
    for (const [path, before, after] of widens) {
      expect(
        classifyChange({ path, before, after }),
        `${path} ${String(before)} -> ${String(after)}`,
      ).toBe("widens")
    }
  })
})

describe("isWidening", () => {
  const down = { path: "attempts.perDay", before: 40, after: 20 }
  const up = { path: "attempts.perItem", before: 3, after: 4 }
  it("is true when any change widens, false when all narrow", () => {
    expect(isWidening([down])).toBe(false)
    expect(isWidening([down, up])).toBe(true)
    expect(isWidening([up])).toBe(true)
    expect(isWidening([{ path: "flags.autoDispatch", before: true, after: false }])).toBe(true)
  })
  it("an empty list changes nothing and is not a widening", () => {
    expect(isWidening([])).toBe(false)
  })
})

describe("isSystemSavePath", () => {
  it("is an exact match on the candidate paths and nothing else", () => {
    for (const path of SYSTEM_SAVE_PATHS) expect(isSystemSavePath(path), path).toBe(true)
    for (const path of [
      "autonomy",
      "autonomy.manual",
      "autonomy.readiness_setup",
      "autonomy.sentry.x",
      "attempts",
      "attempts.unknown",
      "Attempts.perDay",
      " attempts.perDay",
      "notifications.guardrail_tripped",
      "guardrails.changeFailRate.limit",
      "__proto__",
      "constructor",
    ]) {
      expect(isSystemSavePath(path), path).toBe(false)
    }
  })
})

describe("valuesEqual", () => {
  it("compares JSON values deeply, ignoring key order, and NaN equals nothing", () => {
    expect(valuesEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true)
    expect(valuesEqual({ a: 1 }, { a: 2 })).toBe(false)
    expect(valuesEqual([1, 2], [1, 2, 3])).toBe(false)
    expect(valuesEqual([1], { 0: 1 })).toBe(false)
    expect(valuesEqual(null, {})).toBe(false)
    expect(valuesEqual(Number.NaN, Number.NaN)).toBe(false)
    expect(valuesEqual("a", "a")).toBe(true)
  })
})
