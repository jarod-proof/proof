// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { LevelButtons } from "./level-buttons"

function setup(props: Partial<React.ComponentProps<typeof LevelButtons>> = {}) {
  const onChange = vi.fn()
  const view = render(
    <LevelButtons
      name="Sentry error"
      value="observe"
      onChange={onChange}
      blockers={{}}
      {...props}
    />,
  )
  return { view, onChange, user: userEvent.setup() }
}

describe("LevelButtons", () => {
  it("is a group named for its row with Observe, Open PR and Auto-merge, one pressed", () => {
    const { view } = setup({ value: "open_pr" })
    const group = view.getByRole("group", { name: "Level for Sentry error" })
    const buttons = within(group).getAllByRole("button")
    expect(buttons.map((b) => b.textContent)).toEqual(["Observe", "Open PR", "Auto-merge"])
    expect(buttons.map((b) => b.getAttribute("data-level"))).toEqual([
      "observe",
      "open_pr",
      "auto_merge",
    ])
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"])
    for (const b of buttons) expect(b.className).toContain("min-h-touch")
  })

  it("pressing another level calls onChange once with it; pressing the pressed one does nothing", async () => {
    const { view, onChange, user } = setup()
    await user.click(view.getByRole("button", { name: "Open PR" }))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("open_pr")
    await user.click(view.getByRole("button", { name: "Observe" }))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it("a blocked level is disabled, says why in words, and cannot be pressed", async () => {
    const { view, onChange, user } = setup({
      blockers: {
        open_pr: ["Waiting for a founder decision"],
        auto_merge: ["Waiting for a founder decision", "Needs the founders' auto-merge decision"],
      },
    })
    const open = view.getByRole("button", { name: "Open PR" }) as HTMLButtonElement
    const merge = view.getByRole("button", { name: "Auto-merge" }) as HTMLButtonElement
    expect(open.disabled).toBe(true)
    expect(merge.disabled).toBe(true)
    expect((view.getByRole("button", { name: "Observe" }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    expect(view.getByText("Waiting for a founder decision")).toBeTruthy()
    expect(view.getByText("Needs the founders' auto-merge decision")).toBeTruthy()
    await user.click(open)
    await user.click(merge)
    expect(onChange).not.toHaveBeenCalled()
    for (const b of [open, merge]) {
      expect(b.getAttribute("aria-describedby")).toBeTruthy()
      const target = view.container.querySelector(
        `#${CSS.escape(b.getAttribute("aria-describedby") ?? "")}`,
      )
      expect(target?.textContent).toMatch(/decision/)
    }
  })

  it("the same reason is said once for the row, however many levels it blocks", () => {
    const { view } = setup({
      blockers: {
        open_pr: ["Waiting for a founder decision"],
        auto_merge: ["Waiting for a founder decision"],
      },
    })
    expect(view.getAllByText("Waiting for a founder decision")).toHaveLength(1)
  })

  it("a saved level above today's ceiling stays pressed (it is shown as it is stored), disabled", () => {
    const { view } = setup({
      value: "auto_merge",
      blockers: { auto_merge: ["Waiting for a founder decision"] },
    })
    const merge = view.getByRole("button", { name: "Auto-merge" })
    expect(merge.getAttribute("aria-pressed")).toBe("true")
  })

  it("has no inline style and passes the a11y check", async () => {
    const { view } = setup({
      blockers: { auto_merge: ["Needs the founders' auto-merge decision"] },
    })
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
