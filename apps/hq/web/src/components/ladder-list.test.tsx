// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { LadderEntryView } from "../api/schemas"
import { tuningFixture } from "../test/fixtures"
import { LadderList } from "./ladder-list"

const ladder = () => tuningFixture().ladder
const row = (entries: LadderEntryView[], cls: string) =>
  entries.find((e) => e.cls === cls) as LadderEntryView

describe("LadderList", () => {
  it("shows the class, its level, the rule and a native progress element with its label", () => {
    const entries = ladder()
    const view = render(<LadderList entries={entries} />)
    const github = view.getByTestId("ladder-github_issue")
    expect(github.textContent).toContain("GitHub issues")
    expect(github.textContent).toContain("Observe")
    expect(github.textContent).toContain(row(entries, "github_issue").rule)
    const bar = github.querySelector("progress") as HTMLProgressElement
    expect(bar.value).toBe(10)
    expect(bar.max).toBe(10)
    expect(github.textContent).toContain("10 of 10")
    const ci = view
      .getByTestId("ladder-ci_failure")
      .querySelector("progress") as HTMLProgressElement
    expect(ci.value).toBe(4)
  })

  it("says 'Waiting for a founder decision' on a row a founder decision blocks", () => {
    const entries = ladder().map((e) =>
      e.cls === "github_issue"
        ? { ...e, level: "open_pr" as const, blockedBy: "founder_decision" as const }
        : e,
    )
    const view = render(<LadderList entries={entries} />)
    expect(view.getByTestId("ladder-github_issue").textContent).toContain(
      "Waiting for a founder decision",
    )
    expect(view.getByTestId("ladder-ci_failure").textContent).not.toContain("Waiting for a founder")
  })

  it("shows a class that is not connected as Not connected, with no progress bar", () => {
    const view = render(<LadderList entries={ladder()} />)
    const sentry = view.getByTestId("ladder-sentry")
    expect(sentry.textContent).toContain("Not connected")
    expect(sentry.querySelector("progress")).toBeNull()
  })

  it("says so when a class is due to come down a level", () => {
    const entries = ladder().map((e) => (e.cls === "ci_failure" ? { ...e, demotionDue: true } : e))
    const view = render(<LadderList entries={entries} />)
    expect(view.getByTestId("ladder-ci_failure").textContent).toContain("Due to come down a level")
  })

  it("renders the rule as text, never as markup", () => {
    const entries = ladder().map((e) =>
      e.cls === "github_issue" ? { ...e, rule: '<img src=x onerror="alert(1)">' } : e,
    )
    const view = render(<LadderList entries={entries} />)
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getByText('<img src=x onerror="alert(1)">')).toBeTruthy()
  })

  it("has no a11y violations", async () => {
    const view = render(<LadderList entries={ladder()} />)
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
