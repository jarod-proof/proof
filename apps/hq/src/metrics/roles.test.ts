import { describe, expect, it } from "vitest"

import { sdlcFixture } from "./fixture"
import { computeRoles } from "./roles"

const WINDOW = {
  from: new Date("2032-01-02T00:00:00.000Z"),
  to: new Date("2032-01-08T12:30:00.000Z"),
}

describe("computeRoles on the fixture", () => {
  const { facts } = sdlcFixture()
  const roles = computeRoles(facts, WINDOW)
  const of = (r: string) => roles.find((x) => x.role === r)

  it("lists the four roles in order", () => {
    expect(roles.map((r) => r.role)).toEqual(["triager", "fixer", "reviewer", "verifier"])
  })
  it("triager is the investigate attempts (5), not every entry into triage (FAC-3 is retriaged)", () => {
    expect(of("triager")?.count).toBe(5)
  })
  it("fixer is 6 of which 5 approved", () => {
    expect(of("fixer")?.count).toBe(6)
    expect(of("fixer")?.detail).toEqual([{ label: "Approved", count: 5 }])
  })
  it("reviewer is 6 of which 1 not approved (the plan's rejected)", () => {
    expect(of("reviewer")?.count).toBe(6)
    expect(of("reviewer")?.detail).toEqual([{ label: "Not approved", count: 1 }])
  })
  it("verifier is the window_closed events only: 4, 1 failed, 0 reverted", () => {
    expect(of("verifier")?.count).toBe(4)
    expect(of("verifier")?.detail).toEqual([
      { label: "Failed", count: 1 },
      { label: "Reverted", count: 0 },
    ])
  })
  it("attempts outside the window are not counted", () => {
    const late = computeRoles(facts, { from: new Date("2032-01-04T00:00:00.000Z"), to: WINDOW.to })
    expect(late.find((r) => r.role === "triager")?.count).toBe(2) // FAC-4 and FAC-6
    expect(late.find((r) => r.role === "verifier")?.count).toBe(1)
  })
})
