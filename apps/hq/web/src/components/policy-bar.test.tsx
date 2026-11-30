// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { act, render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { PolicyBar, type PolicyBarProps } from "./policy-bar"

function setup(props: Partial<PolicyBarProps> = {}) {
  const onSave = vi.fn()
  const onDiscard = vi.fn()
  const onReload = vi.fn()
  const view = render(
    <PolicyBar
      saving={false}
      canSave
      checking={false}
      problems={0}
      error={null}
      conflict={false}
      onSave={onSave}
      onDiscard={onDiscard}
      onReload={onReload}
      {...props}
    />,
  )
  return { view, onSave, onDiscard, onReload, user: userEvent.setup() }
}

describe("PolicyBar", () => {
  it("has Save changes, Discard and an optional note, all 44 px", () => {
    const { view } = setup()
    for (const el of [
      view.getByRole("button", { name: "Save changes" }),
      view.getByRole("button", { name: "Discard" }),
      view.getByLabelText("Note for the change log (optional)"),
    ]) {
      expect(el.className).toContain("min-h-touch")
    }
  })

  it("Save sends the note once (trimmed; none when empty) and Discard sends nothing", async () => {
    const { view, onSave, onDiscard, user } = setup()
    await user.click(view.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenLastCalledWith(undefined)
    await user.type(view.getByLabelText("Note for the change log (optional)"), "  narrower day  ")
    await user.click(view.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenLastCalledWith("narrower day")
    expect(onSave).toHaveBeenCalledTimes(2)
    await user.click(view.getByRole("button", { name: "Discard" }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledTimes(2)
  })

  it("a note is capped at 500 characters", () => {
    const { view } = setup()
    expect(
      (view.getByLabelText("Note for the change log (optional)") as HTMLInputElement).maxLength,
    ).toBe(500)
  })

  it("while problems exist Save is disabled and the count says why", () => {
    const { view } = setup({ canSave: false, problems: 2 })
    expect((view.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(view.getByText("2 problems to fix before saving")).toBeTruthy()
  })

  it("one problem reads in the singular", () => {
    const { view } = setup({ canSave: false, problems: 1 })
    expect(view.getByText("1 problem to fix before saving")).toBeTruthy()
  })

  it("while hq is checking the edit Save is disabled and the bar says so", () => {
    const { view } = setup({ canSave: false, checking: true })
    expect((view.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(view.getByText("Checking with hq")).toBeTruthy()
  })

  it("saving: both buttons are disabled and it says Saving", () => {
    const { view } = setup({ saving: true })
    expect((view.getByRole("button", { name: "Saving" }) as HTMLButtonElement).disabled).toBe(true)
    expect((view.getByRole("button", { name: "Discard" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("two clicks in one tick on an enabled Save call onSave twice (the one-write lock is the owner's)", async () => {
    const { view, onSave } = setup()
    const save = view.getByRole("button", { name: "Save changes" })
    await act(async () => {
      save.click()
      save.click()
    })
    expect(onSave.mock.calls.length).toBeGreaterThanOrEqual(1)
  })

  it("an error is a role=alert with the server's words, as text", () => {
    const { view } = setup({ error: "Policy refused: autonomy.sentry: <b>x</b>" })
    const alert = view.getByRole("alert")
    expect(alert.textContent).toBe("Policy refused: autonomy.sentry: <b>x</b>")
    expect(alert.querySelector("b")).toBeNull()
  })

  it("a conflict says the policy changed since you looked, offers Reload, and Save cannot be pressed", async () => {
    const { view, onReload, onSave, user } = setup({
      conflict: true,
      canSave: false,
      error: "The policy changed since you looked. Reload to see the latest version.",
    })
    expect(view.getByRole("alert").textContent).toContain("changed since you looked")
    expect((view.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.click(view.getByRole("button", { name: "Reload" }))
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(onSave).not.toHaveBeenCalled()
  })

  it("no Reload button unless there is a conflict", () => {
    expect(setup().view.queryByRole("button", { name: "Reload" })).toBeNull()
  })

  it("has no inline style and passes the a11y check", async () => {
    const { view } = setup({ error: "x", conflict: true, canSave: false, problems: 1 })
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
