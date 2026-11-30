import { describe, expect, it } from "vitest"

import { DEFAULT_POLICY } from "./defaults"
import { diffPolicy } from "./diff"
import type { PolicyConfig } from "./types"

const clone = (): PolicyConfig => structuredClone(DEFAULT_POLICY)

describe("diffPolicy", () => {
  it("one level change is one leaf", () => {
    const after = clone()
    after.autonomy.sentry = "open_pr"
    expect(diffPolicy(DEFAULT_POLICY, after)).toEqual([
      { path: "autonomy.sentry", before: "observe", after: "open_pr" },
    ])
  })

  it("equal policies have no changes and the inputs are not touched", () => {
    expect(diffPolicy(DEFAULT_POLICY, clone())).toEqual([])
    expect(DEFAULT_POLICY.autonomy.sentry).toBe("observe")
  })

  it("an array is one leaf, whole before and whole after", () => {
    const after = clone()
    after.sandboxTools = ["Read", "Grep"]
    after.tiers.tier1.paths = ["src/pay/**"]
    after.tiers.tier2.journeys = [{ id: "checkout", name: "Checkout", paths: ["src/checkout/**"] }]
    expect(diffPolicy(DEFAULT_POLICY, after)).toEqual([
      { path: "sandboxTools", before: DEFAULT_POLICY.sandboxTools, after: ["Read", "Grep"] },
      { path: "tiers.tier1.paths", before: [], after: ["src/pay/**"] },
      {
        path: "tiers.tier2.journeys",
        before: [],
        after: [{ id: "checkout", name: "Checkout", paths: ["src/checkout/**"] }],
      },
    ])
  })

  it("an array that only reorders still differs", () => {
    const before = clone()
    before.tiers.tier1.paths = ["a/**", "b/**"]
    const after = clone()
    after.tiers.tier1.paths = ["b/**", "a/**"]
    expect(diffPolicy(before, after).map((c) => c.path)).toEqual(["tiers.tier1.paths"])
  })

  it("lists several changes in path order, numbers and flags included", () => {
    const after = clone()
    after.flags.autoDispatch = true
    after.attempts.perDay = 10
    after.notifications.everything_else = "off"
    after.autonomy.manual = "open_pr"
    expect(diffPolicy(DEFAULT_POLICY, after)).toEqual([
      { path: "attempts.perDay", before: 40, after: 10 },
      { path: "autonomy.manual", before: "observe", after: "open_pr" },
      { path: "flags.autoDispatch", before: false, after: true },
      { path: "notifications.everything_else", before: "digest", after: "off" },
    ])
  })
})
