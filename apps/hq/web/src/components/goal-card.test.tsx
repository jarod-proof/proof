// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { goalFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { GoalCard } from "./goal-card"

describe("GoalCard", () => {
  it("shows the name, the metric line, a native progress, the value and the counts", async () => {
    const view = await renderInRouter(<GoalCard goal={goalFixture()} active={true} />)
    expect(view.getByRole("article", { name: "Onboarding activation" })).toBeTruthy()
    expect(view.getByText("Activation within 7 days, 38% to 50%")).toBeTruthy()
    const bar = view.getByRole("progressbar")
    expect(bar.tagName).toBe("PROGRESS")
    expect(bar.getAttribute("value")).toBe("25")
    expect(view.getByText("now 41%")).toBeTruthy()
    expect(view.getByText("1 spec · 0 items")).toBeTruthy()
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("puts a space before a unit other than percent and says Not reported without a value", async () => {
    const goal = goalFixture({
      metric: {
        ...goalFixture().metric,
        unit: "tickets",
        baseline: 14,
        target: 5,
        current: null,
        currentAt: null,
      },
      progressPct: null,
    })
    const view = await renderInRouter(<GoalCard goal={goal} active={false} />)
    expect(view.getByText("Activation within 7 days, 14 tickets to 5 tickets")).toBeTruthy()
    expect(view.getByText("Not reported")).toBeTruthy()
    expect(view.queryByRole("progressbar")).toBeNull()
  })

  it("active and other cards carry the mock's two looks", async () => {
    const on = await renderInRouter(<GoalCard goal={goalFixture()} active={true} />)
    expect(on.getByRole("article").className).toMatch(
      /bg-accent[\s\S]*border-input|border-input[\s\S]*bg-accent/,
    )
    on.unmount()
    const off = await renderInRouter(<GoalCard goal={goalFixture()} active={false} />)
    expect(off.getByRole("article").className).toContain("bg-muted")
    expect(off.getByRole("article").className).toContain("border-border")
  })

  it("Enter value sends a finite number once and refuses text", async () => {
    const onSetValue = vi.fn()
    const view = await renderInRouter(
      <GoalCard goal={goalFixture()} active={false} onSetValue={onSetValue} />,
    )
    const input = view.getByLabelText("Enter value")
    fireEvent.change(input, { target: { value: "abc" } })
    fireEvent.click(view.getByRole("button", { name: "Save value" }))
    expect(onSetValue).not.toHaveBeenCalled()
    expect(view.getByRole("alert").textContent).toMatch(/number/i)
    fireEvent.change(input, { target: { value: "43.5" } })
    fireEvent.click(view.getByRole("button", { name: "Save value" }))
    expect(onSetValue).toHaveBeenCalledExactlyOnceWith(43.5)
  })

  it("a goal measured by linked items has no value input", async () => {
    const goal = goalFixture({
      metric: {
        ...goalFixture().metric,
        source: "items_done",
        unit: "%",
        baseline: 0,
        target: 100,
      },
    })
    const view = await renderInRouter(<GoalCard goal={goal} active={false} onSetValue={() => {}} />)
    expect(view.queryByLabelText("Enter value")).toBeNull()
  })

  it("renders a hostile name as text", async () => {
    const view = await renderInRouter(
      <GoalCard goal={goalFixture({ name: "<img src=x onerror=alert(1)>" })} active={false} />,
    )
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getByText("<img src=x onerror=alert(1)>")).toBeTruthy()
  })
})
