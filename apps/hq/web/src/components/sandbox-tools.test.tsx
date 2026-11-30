// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import { SandboxTools } from "./sandbox-tools"

const fx = () => autonomyPolicyFixture()
const ALL = fx().policy.sandboxTools

function setup(props: Partial<React.ComponentProps<typeof SandboxTools>> = {}) {
  const onChange = vi.fn()
  const view = render(
    <SandboxTools
      value={ALL}
      onChange={onChange}
      enforcement="recorded"
      violations={[]}
      {...props}
    />,
  )
  return { view, onChange, user: userEvent.setup() }
}

describe("SandboxTools", () => {
  it("is the eight known tools as checkboxes, checked as saved", () => {
    const { view } = setup({ value: ["Read", "Grep"] })
    const boxes = view.getAllByRole("checkbox") as HTMLInputElement[]
    expect(boxes).toHaveLength(8)
    expect(
      boxes
        .filter((b) => b.checked)
        .map((b) => b.getAttribute("aria-label") ?? b.labels?.[0]?.textContent),
    ).toEqual(["Read", "Grep"])
    expect((view.getByLabelText("Sentry MCP, read only") as HTMLInputElement).checked).toBe(false)
  })

  it("each checkbox has a label that is 44 px tall", () => {
    const { view } = setup()
    for (const box of view.getAllByRole("checkbox")) {
      expect(box.closest("label")?.className).toContain("min-h-touch")
    }
  })

  it("unchecking a tool calls onChange with the rest, in the known order", async () => {
    const { view, onChange, user } = setup()
    await user.click(view.getByLabelText("Edit"))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(ALL.filter((t) => t !== "Edit"))
  })

  it("checking one adds it in the known order, not at the end", async () => {
    const { view, onChange, user } = setup({ value: ["Read", "Write"] })
    await user.click(view.getByLabelText("Grep"))
    expect(onChange).toHaveBeenCalledWith(["Read", "Grep", "Write"])
  })

  it("says 'Recorded, not enforced' while hq does, and Enforced only when it says so", () => {
    expect(setup().view.getByText("Recorded, not enforced")).toBeTruthy()
    const on = setup({ enforcement: "enforced" })
    expect(on.view.getByText("Enforced")).toBeTruthy()
  })

  it("never claims what the sandbox does beyond the tool list", () => {
    const { view } = setup()
    expect(view.container.textContent).not.toMatch(/worktree|no secrets|fresh git/i)
  })

  it("shows a violation as text, and passes the a11y check", async () => {
    const { view } = setup({
      violations: [
        { path: "sandboxTools.0", rule: "sandbox_tool_unknown", message: "<b>nope</b>" },
      ],
    })
    expect(view.container.querySelector("b")).toBeNull()
    expect(view.getByText("sandboxTools.0: <b>nope</b>")).toBeTruthy()
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
