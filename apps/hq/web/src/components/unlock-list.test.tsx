// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { unlockFixture } from "../test/fixtures"
import { UnlockList } from "./unlock-list"

const NAMES = {
  feature_flags: "Feature flags for risky changes",
  revert_rollback: "One-command revert and rollback",
  e2e_core_journeys: "e2e tests on core journeys",
}

const ROWS = [
  unlockFixture({ level: "observe", needs: "Always on." }),
  unlockFixture({
    level: "open_pr",
    needs: "No readiness check: a founder starts it and approves the merge.",
  }),
  unlockFixture({
    level: "auto_merge_tier3",
    state: "reached",
    needs: "Feature flags and one-command revert both pass, each with a founder's attestation.",
    blockedByDecision: true,
  }),
  unlockFixture({
    level: "auto_merge_tier2",
    state: "partial",
    needs: "Tier 3, plus e2e covers that journey. Uncovered journeys stay at Open PR.",
    missing: ["e2e_core_journeys", "revert_rollback"],
    journeys: { covered: 3, total: 5 },
    blockedByDecision: true,
  }),
]

describe("UnlockList", () => {
  it("lists hq's four rows with their words and what each needs", () => {
    const view = render(<UnlockList unlocks={ROWS} names={NAMES} />)
    for (const label of [
      "Observe",
      "Open PR",
      "Auto-merge, Tier 3",
      "Auto-merge, Tier 2 journeys",
    ]) {
      expect(view.getByText(label)).toBeTruthy()
    }
    expect(view.getByText("Always on.")).toBeTruthy()
    expect(view.getByText(/Feature flags and one-command revert both pass/)).toBeTruthy()
  })

  it("every auto-merge row says Blocked by founder decision while hq says it is blocked, and Observe and Open PR do not", () => {
    const view = render(<UnlockList unlocks={ROWS} names={NAMES} />)
    const rows = view.getAllByRole("listitem")
    expect(rows).toHaveLength(4)
    const blocked = rows.filter((r) => r.textContent?.includes("Blocked by founder decision"))
    expect(blocked.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Auto-merge, Tier 3"),
      expect.stringContaining("Auto-merge, Tier 2"),
    ])
  })

  it("does not say Blocked once hq stops saying it (the text follows hq's flag, not the level)", () => {
    const open = ROWS.map((r) => ({ ...r, blockedByDecision: false }))
    const view = render(<UnlockList unlocks={open} names={NAMES} />)
    expect(view.queryByText(/Blocked by founder decision/)).toBeNull()
  })

  it("a reached auto-merge row reads as readiness reached, never as unlocked or merged", () => {
    const view = render(<UnlockList unlocks={ROWS} names={NAMES} />)
    const tier3 = view.getAllByRole("listitem")[2]
    expect(tier3?.textContent).toContain("Readiness reached")
    expect(view.container.textContent).not.toMatch(/unlocked|auto-merged|will merge|merges itself/i)
  })

  it("names the missing checks by name, and shows the journeys as 'covered of total'", () => {
    const view = render(<UnlockList unlocks={ROWS} names={NAMES} />)
    expect(view.getByText(/Missing:.*e2e tests on core journeys/)).toBeTruthy()
    expect(view.getByText(/One-command revert and rollback/)).toBeTruthy()
    expect(view.getByText("3 of 5 journeys")).toBeTruthy()
  })

  it("a missing id it has no name for is shown as the id, as text", () => {
    const view = render(
      <UnlockList
        unlocks={[
          unlockFixture({
            level: "auto_merge_tier3",
            missing: ["<b>zzz</b>"],
            blockedByDecision: true,
          }),
        ]}
        names={{}}
      />,
    )
    expect(view.getByText(/<b>zzz<\/b>/)).toBeTruthy()
    expect(view.container.querySelector("b")).toBeNull()
  })

  it("has no a11y violations and no inline style", async () => {
    const view = render(<UnlockList unlocks={ROWS} names={NAMES} />)
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
