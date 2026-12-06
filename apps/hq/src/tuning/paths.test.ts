import { describe, expect, it } from "vitest"

import { buildEnforcement } from "../data/policy"
import { SYSTEM_SAVE_PATHS } from "../policy/constants"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions } from "../policy/types"
import { classifyChange, isCandidatePath, isExperimentPath, isWidening } from "./paths"
import type { PolicyEnforcement } from "./types"

// The shipped state: only the attempt budgets are enforced, auto-merge is undecided.
const shippedEnforcement: PolicyEnforcement = buildEnforcement(false)
const shippedDecisions: FounderDecisions = FOUNDER_DECISIONS
const ctx = { enforcement: shippedEnforcement, decisions: shippedDecisions }

describe("isCandidatePath", () => {
  it("accepts the tunable settings", () => {
    for (const p of [
      "autonomy.sentry",
      "autonomy.github_issue",
      "attempts.perDay",
      "headroomReservePercent",
      "autoMerge.maxDiffLines",
    ]) {
      expect(isCandidatePath(p), p).toBe(true)
    }
  })

  it("refuses everything else", () => {
    for (const p of [
      "notifications.everything_else",
      "sandboxTools",
      "autonomy.readiness_setup",
      "autonomy.manual",
      "tiers.tier1.paths",
      "flags.autoDispatch",
      "guardrails.changeFailRate.limit",
      "attempts.unknown",
      "",
    ]) {
      expect(isCandidatePath(p), p).toBe(false)
    }
  })

  it("is exactly the system save whitelist", () => {
    for (const p of SYSTEM_SAVE_PATHS) expect(isCandidatePath(p)).toBe(true)
  })
})

describe("isExperimentPath", () => {
  it("under the shipped enforcement only the two attempt budgets are experiment paths", () => {
    expect(isExperimentPath("attempts.perItem", ctx)).toBe(true)
    expect(isExperimentPath("attempts.perDay", ctx)).toBe(true)
    for (const p of [
      "attempts.turnLimit",
      "attempts.timeoutMinutes",
      "headroomReservePercent",
      "autonomy.ci_failure",
      "autoMerge.maxDiffLines",
    ]) {
      expect(isExperimentPath(p, ctx), p).toBe(false)
    }
  })

  it("a non-candidate is never an experiment path, whatever is enforced", () => {
    const all: PolicyEnforcement = Object.fromEntries(
      Object.keys(shippedEnforcement).map((k) => [k, "enforced"]),
    ) as PolicyEnforcement
    expect(isExperimentPath("notifications.everything_else", { ...ctx, enforcement: all })).toBe(
      false,
    )
    expect(isExperimentPath("autonomy.manual", { ...ctx, enforcement: all })).toBe(false)
  })

  it("each becomes true when its enforcement key reads enforced", () => {
    const on = (key: keyof PolicyEnforcement): PolicyEnforcement => ({
      ...shippedEnforcement,
      [key]: "enforced",
    })
    expect(isExperimentPath("attempts.turnLimit", { ...ctx, enforcement: on("turnLimit") })).toBe(
      true,
    )
    expect(
      isExperimentPath("attempts.timeoutMinutes", { ...ctx, enforcement: on("timeoutMinutes") }),
    ).toBe(true)
    expect(
      isExperimentPath("headroomReservePercent", { ...ctx, enforcement: on("headroomReserve") }),
    ).toBe(true)
    expect(isExperimentPath("autonomy.ci_failure", { ...ctx, enforcement: on("autonomy") })).toBe(
      true,
    )
    // The wrong key does not open a path.
    expect(isExperimentPath("attempts.turnLimit", { ...ctx, enforcement: on("autonomy") })).toBe(
      false,
    )
  })

  it("autoMerge.maxDiffLines needs the founders' auto-merge decision, not an enforcement key", () => {
    const allowed: FounderDecisions = {
      ...shippedDecisions,
      autoMerge: { allowed: true, tiers: ["tier3"] },
    }
    expect(isExperimentPath("autoMerge.maxDiffLines", { ...ctx, decisions: allowed })).toBe(true)
  })
})

describe("the widening rules are Task 1's", () => {
  it("re-exports classifyChange and isWidening", () => {
    expect(classifyChange({ path: "attempts.perDay", before: 40, after: 20 })).toBe("narrows")
    expect(classifyChange({ path: "attempts.perDay", before: 40, after: 60 })).toBe("widens")
    expect(isWidening([{ path: "attempts.perDay", before: 40, after: 60 }])).toBe(true)
  })
})
