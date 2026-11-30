// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { MergeVerdictView } from "../api/schemas"
import { MergeGateNote } from "./merge-gate-note"

const VERDICT: MergeVerdictView = {
  itemId: "11111111-1111-4111-8111-111111111111",
  displayId: "FAC-7",
  signalClass: "github_issue",
  requires: "founder",
  tier: "tier1",
  reasons: ["auto-merge is not enabled by the founders"],
  pathsKnown: true,
  autoMergeEnabled: false,
  policyMerged: null,
}

describe("MergeGateNote", () => {
  it("says a founder merges this, with hq's reasons, its tier and that a founder decides", () => {
    const view = render(<MergeGateNote verdict={VERDICT} />)
    expect(
      view.getByText("A founder merges this: auto-merge is not enabled by the founders"),
    ).toBeTruthy()
    expect(view.getByText(/Tier 1 · Irreversible/)).toBeTruthy()
    expect(view.getByText(/founder decides/i)).toBeTruthy()
  })

  it("joins several reasons, a sentence and ids alike, as text", () => {
    const view = render(
      <MergeGateNote
        verdict={{
          ...VERDICT,
          tier: "tier3",
          reasons: ["tier1", "ci_not_green", "<b>x</b> [l](http://x)"],
        }}
      />,
    )
    expect(
      view.getByText(/A founder merges this: tier1; ci_not_green; <b>x<\/b> \[l\]\(http:\/\/x\)/),
    ).toBeTruthy()
    expect(view.container.querySelector("b, a")).toBeNull()
    expect(view.getByText(/Tier 3 · Everything else/)).toBeTruthy()
  })

  it("names tier 2 in the Phase 6 words", () => {
    const view = render(<MergeGateNote verdict={{ ...VERDICT, tier: "tier2" }} />)
    expect(view.getByText(/Tier 2 · Core journeys/)).toBeTruthy()
  })

  it("a verdict with no reasons still says a founder merges it", () => {
    const view = render(<MergeGateNote verdict={{ ...VERDICT, reasons: [] }} />)
    expect(view.getByText(/A founder merges this/)).toBeTruthy()
  })

  it("says when hq does not know the changed files", () => {
    const view = render(<MergeGateNote verdict={{ ...VERDICT, pathsKnown: false }} />)
    expect(view.getByText(/changed files are not fully known/i)).toBeTruthy()
  })

  it("says auto-merge is off while hq says it is", () => {
    const view = render(<MergeGateNote verdict={VERDICT} />)
    expect(
      view.getByText("Auto-merge by policy is off: hq merges nothing on its own."),
    ).toBeTruthy()
    // hq knows its own policy only: it must not speak for every merger of the repo
    expect(view.container.textContent).not.toMatch(/Nothing merges on its own/)
  })

  it("never says it will auto-merge, whatever the verdict (even a forged policy one)", () => {
    const forged: MergeVerdictView = {
      ...VERDICT,
      requires: "policy",
      tier: "tier3",
      reasons: ["not_paused", "ci_green"],
      autoMergeEnabled: true,
      policyMerged: { policyVersion: 4, at: "2026-11-17T12:00:00.000Z" },
    }
    for (const verdict of [VERDICT, forged]) {
      const view = render(<MergeGateNote verdict={verdict} />)
      expect(view.container.textContent).not.toMatch(
        /will (auto-)?merge|auto-merged|merged by policy|merges itself|merge automatically/i,
      )
      view.unmount()
    }
  })

  it("a verdict that names policy is not repeated as a promise: a founder merges on GitHub", () => {
    const view = render(
      <MergeGateNote
        verdict={{ ...VERDICT, requires: "policy", tier: "tier3", reasons: ["ci_green"] }}
      />,
    )
    expect(view.getByText(/This app merges nothing/)).toBeTruthy()
    expect(view.queryByText(/A founder merges this/)).toBeNull()
  })

  it("has no a11y violations and no inline style", async () => {
    const view = render(<MergeGateNote verdict={VERDICT} />)
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
