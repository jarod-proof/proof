// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { PauseControl, type PauseControlProps } from "./pause-control"

const CONFIRM_TEXT =
  "Stops new attempts and the next station of a running one. A station already running finishes. Resume from Runner and policy."

function setup(props: Partial<PauseControlProps> = {}) {
  const onPause = vi.fn()
  const onResume = vi.fn()
  const view = render(
    <PauseControl
      paused={false}
      since={null}
      now={null}
      onPause={onPause}
      onResume={onResume}
      pending={false}
      error={null}
      {...props}
    />,
  )
  return { view, onPause, onResume, user: userEvent.setup() }
}

describe("PauseControl", () => {
  it("running: a coral outline Pause all agents that asks first and sends nothing on that click", async () => {
    const { view, onPause, user } = setup()
    const open = view.getByRole("button", { name: "Pause all agents" })
    expect(open.className).toContain("min-h-touch")
    expect(open.closest("div, span")?.className ?? "").toContain("destructive")
    expect(view.queryByText(CONFIRM_TEXT)).toBeNull()
    await user.click(open)
    expect(view.getByText(CONFIRM_TEXT)).toBeTruthy()
    expect(onPause).not.toHaveBeenCalled()
  })

  it("Confirm calls onPause once, with the note when one was typed, and Cancel calls nothing", async () => {
    const { view, onPause, user } = setup()
    await user.click(view.getByRole("button", { name: "Pause all agents" }))
    await user.click(view.getByRole("button", { name: "Cancel" }))
    expect(onPause).not.toHaveBeenCalled()
    await user.click(view.getByRole("button", { name: "Pause all agents" }))
    await user.click(view.getByRole("button", { name: "Pause now" }))
    expect(onPause).toHaveBeenCalledTimes(1)
    expect(onPause).toHaveBeenLastCalledWith(undefined)
    view.unmount()

    const noted = setup()
    await noted.user.click(noted.view.getByRole("button", { name: "Pause all agents" }))
    await noted.user.type(noted.view.getByLabelText("Note (optional)"), "  Stand down  ")
    await noted.user.click(noted.view.getByRole("button", { name: "Pause now" }))
    expect(noted.onPause).toHaveBeenCalledTimes(1)
    expect(noted.onPause).toHaveBeenLastCalledWith("Stand down")
  })

  it("paused shows Resume agents and the since text", async () => {
    const { view, onResume, onPause, user } = setup({
      paused: true,
      since: "2026-11-17T11:55:00.000Z",
      now: "2026-11-17T12:00:00.000Z",
    })
    expect(view.getByText("Paused 5m ago by a founder")).toBeTruthy()
    expect(view.queryByRole("button", { name: "Pause all agents" })).toBeNull()
    const resume = view.getByRole("button", { name: "Resume agents" })
    expect(resume.className).toContain("min-h-touch")
    await user.click(resume)
    expect(onResume).toHaveBeenCalledTimes(1)
    expect(onPause).not.toHaveBeenCalled()
  })

  it("paused without hq's clock names the time itself, and shows a pause note as text", () => {
    const { view } = setup({
      paused: true,
      since: "2026-11-17T11:55:00.000Z",
      note: "<b>hold</b>",
    })
    expect(view.getByText("Paused 2026-11-17 11:55 UTC by a founder")).toBeTruthy()
    expect(view.getByText("<b>hold</b>")).toBeTruthy()
    expect(view.container.querySelector("b")).toBeNull()
  })

  it("a 403 shows the server's message and leaves the state: still Pause all agents", async () => {
    const { view, user } = setup({ error: "Only a signed-in founder can call it." })
    expect(view.getByRole("alert").textContent).toBe("Only a signed-in founder can call it.")
    expect(view.getByRole("button", { name: "Pause all agents" })).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Pause all agents" }))
    expect(view.getByRole("alert").textContent).toBe("Only a signed-in founder can call it.")
  })

  it("pending disables every control and a click sends nothing", async () => {
    const running = setup({ pending: true })
    const open = running.view.getByRole("button", { name: "Pause all agents" }) as HTMLButtonElement
    expect(open.disabled).toBe(true)
    await running.user.click(open)
    expect(running.onPause).not.toHaveBeenCalled()
    running.view.unmount()
    const paused = setup({ pending: true, paused: true, since: "2026-11-17T11:55:00.000Z" })
    const resume = paused.view.getByRole("button", { name: "Resume agents" }) as HTMLButtonElement
    expect(resume.disabled).toBe(true)
    await paused.user.click(resume)
    expect(paused.onResume).not.toHaveBeenCalled()
  })

  // (nothing is sent on render, on focus or on a re-render)
  it("no write on load, focus or retry", async () => {
    const { view, onPause, onResume, user } = setup()
    await user.tab()
    view.rerender(
      <PauseControl
        paused={false}
        since={null}
        now={null}
        onPause={onPause}
        onResume={onResume}
        pending={false}
        error={null}
      />,
    )
    expect(onPause).not.toHaveBeenCalled()
    expect(onResume).not.toHaveBeenCalled()
  })

  // (and every button is min-h-touch, and no accessibility violation in any state)
  it("no inline style", async () => {
    const running = setup()
    await running.user.click(running.view.getByRole("button", { name: "Pause all agents" }))
    for (const button of running.view.container.querySelectorAll("button")) {
      expect(button.className).toContain("min-h-touch")
    }
    expect(running.view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(running.view.container.innerHTML)
    running.view.unmount()
    const paused = setup({ paused: true, since: "2026-11-17T11:55:00.000Z", error: "refused" })
    expect(paused.view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(paused.view.container.innerHTML)
  })
})
