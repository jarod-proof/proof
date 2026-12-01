// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { VersionSwitch } from "./version-switch"

describe("VersionSwitch", () => {
  it("is a group named Versions of aria-pressed buttons, the selected one pressed", () => {
    const view = render(<VersionSwitch versions={[1, 2, 3]} selected={3} onSelect={() => {}} />)
    const group = view.getByRole("group", { name: "Versions" })
    expect(group.querySelectorAll("button")).toHaveLength(3)
    expect(view.getByRole("button", { name: "v3" }).getAttribute("aria-pressed")).toBe("true")
    expect(view.getByRole("button", { name: "v1" }).getAttribute("aria-pressed")).toBe("false")
    expect(view.getByRole("button", { name: "v2" }).getAttribute("aria-pressed")).toBe("false")
  })

  it("selects a version on a click and says nothing for the one already selected", async () => {
    const onSelect = vi.fn()
    const view = render(<VersionSwitch versions={[1, 2, 3]} selected={3} onSelect={onSelect} />)
    const user = userEvent.setup()
    await user.click(view.getByRole("button", { name: "v2" }))
    expect(onSelect).toHaveBeenCalledWith(2)
    onSelect.mockClear()
    await user.click(view.getByRole("button", { name: "v3" }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("makes every control 44 px and has no inline style or accessibility violation", async () => {
    const view = render(<VersionSwitch versions={[1, 2]} selected={1} onSelect={() => {}} />)
    for (const b of view.getAllByRole("button")) expect(b.className).toContain("min-h-touch")
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
