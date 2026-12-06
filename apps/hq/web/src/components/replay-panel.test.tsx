// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { ReplayReport } from "../api/schemas"
import { ReplayPanel } from "./replay-panel"

function report(over: Partial<ReplayReport> = {}): ReplayReport {
  return {
    days: 7,
    from: "2026-11-10T00:00:00.000Z",
    to: "2026-11-17T00:00:00.000Z",
    baseVersion: 1,
    evaluated: 12,
    headline: "2 of 12 starts would have been refused",
    blocked: null,
    notes: ["Each item is judged by its own repo's readiness checks."],
    changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
    cannotReplay: ["Prompts and models", "Notifications"],
    limits: "A replay re-judges the policy, it never re-runs an agent.",
    startsRefused: 2,
    startsNewlyAllowed: 0,
    dispatch: { allowedBefore: 12, allowedAfter: 10 },
    mergeByPolicyBefore: 1,
    mergeByPolicy: 3,
    mergeByPolicyLaterReopened: 1,
    mergeStaysFounder: {
      total: 9,
      tiers: { tier1: 6, tier2: 3 },
      reasons: { "founder decision": 9 },
    },
    rowsTotal: 60,
    rows: [
      {
        itemId: "item-1",
        displayId: "FAC-1",
        title: "Crash on login",
        cls: "github_issue",
        at: "2026-11-12T10:00:00.000Z",
        outcome: "done",
        start: { before: "allowed", after: "refused" },
        dispatch: { before: "allowed", after: "allowed" },
        merge: null,
        what: "Would have stopped before a third attempt",
      },
    ],
    ...over,
  }
}

describe("ReplayPanel", () => {
  it("the replay panel prints 'would have', the counts, the first rows as text and the cannotReplay list; an <img onerror> title renders as text", () => {
    const first = render(<ReplayPanel report={report()} />)
    const text = first.container.textContent ?? ""
    expect(text).toContain("would have")
    expect(text).toContain("2 of 12 starts would have been refused")
    expect(text).toContain("12 items")
    expect(text).toContain("0 starts would have been newly allowed")
    expect(text).toContain("3 would have merged by policy")
    expect(text).toContain("1 of them was later reopened")
    expect(text).toContain("9 merges would have stayed with a founder")
    expect(text).toContain("FAC-1")
    expect(text).toContain("Crash on login")
    expect(text).toContain("Showing 1 of 60")
    const list = first.getByRole("list", { name: "What replay cannot show" })
    expect(Array.from(list.querySelectorAll("li")).map((l) => l.textContent)).toEqual([
      "Prompts and models",
      "Notifications",
    ])
    first.unmount()

    const title = '<img src=x onerror="alert(1)">'
    const hostile = render(
      <ReplayPanel report={report({ rows: [{ ...report().rows[0]!, title }] })} />,
    )
    expect(hostile.container.querySelector("img")).toBeNull()
    expect(hostile.container.querySelector("a")).toBeNull()
    expect(hostile.getByText(title)).toBeTruthy()
  })

  it("shows 'Blocked by <message>' from report.blocked, with each violation", () => {
    const blocked = {
      message: "autonomy.github_issue: above the founders' ceiling",
      violations: [
        {
          path: "autonomy.github_issue",
          rule: "level_above_founder_ceiling",
          message: "above the ceiling",
        },
      ],
    }
    const view = render(<ReplayPanel report={report({ blocked })} />)
    expect(view.getByText(`Blocked by ${blocked.message}`)).toBeTruthy()
    expect(view.getByText("autonomy.github_issue: above the ceiling")).toBeTruthy()
  })

  it("shows no Blocked line when nothing blocks the change", () => {
    const view = render(<ReplayPanel report={report()} />)
    expect(view.queryByText(/Blocked by/)).toBeNull()
  })

  it("has no a11y violations and no inline style", async () => {
    const view = render(<ReplayPanel report={report()} />)
    expect(view.container.innerHTML).not.toMatch(/\sstyle=/)
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
