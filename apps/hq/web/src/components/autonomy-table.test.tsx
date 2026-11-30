// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import { AutonomyTable } from "./autonomy-table"

const fx = () => autonomyPolicyFixture()

function setup(props: Partial<React.ComponentProps<typeof AutonomyTable>> = {}) {
  const onChange = vi.fn()
  const a = fx()
  const view = render(
    <AutonomyTable
      value={a.policy.autonomy}
      saved={a.policy.autonomy}
      onChange={onChange}
      decisions={a.decisions}
      effective={a.effective}
      enforcement={a.enforcement.autonomy}
      violations={[]}
      {...props}
    />,
  )
  return { view, onChange, user: userEvent.setup() }
}

const CLASSES = [
  "GitHub issue",
  "CI failure on main",
  "Manual item",
  "Sentry error",
  "PostHog signal",
  "Readiness setup",
]

describe("AutonomyTable", () => {
  it("seven rows: the six classes with Readiness setup last, then Design comment, not connected", () => {
    const { view } = setup()
    const rows = view.getAllByRole("listitem")
    expect(rows).toHaveLength(7)
    CLASSES.forEach((name, i) => expect(rows[i]?.textContent).toContain(name))
    expect(rows[6]?.textContent).toContain("Design comment")
    expect(rows[6]?.textContent).toContain("Not connected")
    expect(within(rows[6] as HTMLElement).queryAllByRole("button")).toHaveLength(0)
    expect(view.getAllByRole("list")).toHaveLength(1)
  })

  it("every class row has three level buttons; pressed ones follow the value", () => {
    const a = fx()
    const value = { ...a.policy.autonomy, sentry: "open_pr" as const }
    const { view } = setup({ value })
    for (const name of CLASSES) {
      const group = view.getByRole("group", { name: `Level for ${name}` })
      expect(within(group).getAllByRole("button")).toHaveLength(3)
    }
    const sentry = within(view.getByRole("group", { name: "Level for Sentry error" }))
    expect(sentry.getByRole("button", { name: "Open PR" }).getAttribute("aria-pressed")).toBe(
      "true",
    )
    const ci = within(view.getByRole("group", { name: "Level for CI failure on main" }))
    expect(ci.getByRole("button", { name: "Observe" }).getAttribute("aria-pressed")).toBe("true")
  })

  it("undecided: Auto-merge is disabled on every row and Open PR is selectable", () => {
    const { view } = setup()
    const merges = view.getAllByRole("button", { name: "Auto-merge" }) as HTMLButtonElement[]
    expect(merges).toHaveLength(6)
    expect(merges.every((b) => b.disabled)).toBe(true)
    const opens = view.getAllByRole("button", { name: "Open PR" }) as HTMLButtonElement[]
    expect(opens.every((b) => !b.disabled)).toBe(true)
    // the shipped ceiling is Open PR, so Auto-merge is above it AND needs the auto-merge decision: both lines, on five rows
    expect(view.getAllByText("Waiting for a founder decision")).toHaveLength(5)
    expect(view.getAllByText("Needs the founders' auto-merge decision")).toHaveLength(5)
    // readiness setup is capped in code, whatever is decided: that is its whole reason
    expect(view.getAllByText(/Capped at Open PR in code/)).toHaveLength(1)
  })

  it("a level above the ceiling is disabled and the row says 'Waiting for a founder decision'", async () => {
    const a = fx()
    const { view, onChange, user } = setup({
      decisions: {
        ...a.decisions,
        levelCeiling: { ...a.decisions.levelCeiling, sentry: "observe" },
      },
    })
    const sentry = within(
      view.getByRole("group", { name: "Level for Sentry error" }).closest("li") as HTMLElement,
    )
    const open = sentry.getByRole("button", { name: "Open PR" }) as HTMLButtonElement
    expect(open.disabled).toBe(true)
    expect(sentry.getByText("Waiting for a founder decision")).toBeTruthy()
    await user.click(open)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("pressing Open PR on Sentry calls onChange with the class and the level, once", async () => {
    const { view, onChange, user } = setup()
    const sentry = within(view.getByRole("group", { name: "Level for Sentry error" }))
    await user.click(sentry.getByRole("button", { name: "Open PR" }))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("sentry", "open_pr")
  })

  it("readiness setup stays capped at Open PR even when every decision is made", () => {
    const a = fx()
    const all = Object.fromEntries(
      Object.keys(a.decisions.levelCeiling).map((c) => [c, "auto_merge"]),
    )
    const { view } = setup({
      decisions: {
        ...a.decisions,
        autoMerge: true,
        levelCeiling: all as typeof a.decisions.levelCeiling,
      },
    })
    const setupRow = within(view.getByRole("group", { name: "Level for Readiness setup" }))
    expect(
      (setupRow.getByRole("button", { name: "Auto-merge" }) as HTMLButtonElement).disabled,
    ).toBe(true)
    const sentry = within(view.getByRole("group", { name: "Level for Sentry error" }))
    expect((sentry.getByRole("button", { name: "Auto-merge" }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it("shows what limits a class's effective level only when it differs from what is saved", () => {
    const a = fx()
    const saved = { ...a.policy.autonomy, sentry: "open_pr" as const, manual: "open_pr" as const }
    const effective = {
      ...a.effective,
      sentry: { level: "observe" as const, limitedBy: "readiness" as const },
      manual: { level: "observe" as const, limitedBy: "founder_decision" as const },
      // the same level as saved: the fixture's "policy" is no limit worth a line
      ci_failure: { level: "observe" as const, limitedBy: "policy" as const },
    }
    const { view } = setup({ value: saved, saved, effective })
    const row = (name: string) =>
      within(view.getByRole("group", { name: `Level for ${name}` }).closest("li") as HTMLElement)
    expect(
      row("Sentry error").getByText(/Effective today: Observe, limited by readiness/),
    ).toBeTruthy()
    expect(
      row("Manual item").getByText(/Effective today: Observe, limited by a founder decision/),
    ).toBeTruthy()
    expect(row("CI failure on main").queryByText(/Effective today/)).toBeNull()
    expect(row("GitHub issue").queryByText(/Effective today/)).toBeNull()
  })

  it("says the levels are recorded, not what agents do: a founder starts every attempt", () => {
    const { view } = setup()
    expect(
      view.getByText(
        /Recorded: applies when the founders decide autonomous starts\. Today a founder starts every attempt; agents start work on their own only after the founders record that decision/,
      ),
    ).toBeTruthy()
    expect(view.container.textContent).not.toMatch(/auto-merged by policy|applies the default/i)
  })

  it("with autonomous starts decided and enforced, the recorded line is gone and Enforced reads", () => {
    const a = fx()
    const { view } = setup({
      decisions: { ...a.decisions, autoDispatch: true },
      enforcement: "enforced",
    })
    expect(view.queryByText(/Recorded: applies when the founders decide/)).toBeNull()
    expect(view.getByText("Enforced")).toBeTruthy()
  })

  it("shows violations of a class beside that class only", () => {
    const { view } = setup({
      violations: [
        {
          path: "autonomy.sentry",
          rule: "level_above_founder_ceiling",
          message: "above the ceiling",
        },
      ],
    })
    const sentry = within(
      view.getByRole("group", { name: "Level for Sentry error" }).closest("li") as HTMLElement,
    )
    expect(sentry.getByText("autonomy.sentry: above the ceiling")).toBeTruthy()
    expect(view.getAllByText(/above the ceiling/)).toHaveLength(1)
  })

  it("has no inline style and passes the a11y check", async () => {
    const { view } = setup()
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
