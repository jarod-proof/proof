// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import { NotificationRules } from "./notification-rules"

const fx = () => autonomyPolicyFixture()

function setup(props: Partial<React.ComponentProps<typeof NotificationRules>> = {}) {
  const onChange = vi.fn()
  const view = render(
    <NotificationRules
      value={fx().policy.notifications}
      onChange={onChange}
      enforcement="recorded"
      violations={[]}
      {...props}
    />,
  )
  return { view, onChange, user: userEvent.setup() }
}

const EVENTS = [
  "Tier 1 approval needed",
  "Guardrail tripped",
  "Factory silent",
  "Agent question with no default",
  "Everything else",
]

describe("NotificationRules", () => {
  it("lists the five events, each with Push, Digest and Off, the saved one pressed", () => {
    const { view } = setup()
    for (const name of EVENTS) {
      const group = view.getByRole("group", { name: `Notify for ${name}` })
      expect(
        within(group)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Push", "Digest", "Off"])
    }
    const last = within(view.getByRole("group", { name: "Notify for Everything else" }))
    expect(last.getByRole("button", { name: "Digest" }).getAttribute("aria-pressed")).toBe("true")
    const first = within(view.getByRole("group", { name: "Notify for Tier 1 approval needed" }))
    expect(first.getByRole("button", { name: "Push" }).getAttribute("aria-pressed")).toBe("true")
    for (const b of view.getAllByRole("button")) expect(b.className).toContain("min-h-touch")
  })

  it("pressing a channel calls onChange with the event id and the channel, once", async () => {
    const { view, onChange, user } = setup()
    const group = within(view.getByRole("group", { name: "Notify for Factory silent" }))
    await user.click(group.getByRole("button", { name: "Off" }))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("factory_silent", "off")
    await user.click(group.getByRole("button", { name: "Push" }))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it("carries 'Recorded, not enforced: no push relay yet' while hq says recorded", () => {
    const { view } = setup()
    expect(view.getByText("Recorded, not enforced: no push relay yet")).toBeTruthy()
  })

  it("reads Enforced only when hq says enforced", () => {
    const { view } = setup({ enforcement: "enforced" })
    expect(view.queryByText(/Recorded, not enforced/)).toBeNull()
    expect(view.getByText("Enforced")).toBeTruthy()
  })

  it("never claims a threshold, a relay or a push count hq does not have", () => {
    const { view } = setup()
    expect(view.container.textContent).not.toMatch(/10 min|Pushes today|relay pushes|Beat \d/)
  })

  it("shows a violation beside its own event", () => {
    const { view } = setup({
      violations: [
        { path: "notifications.factory_silent", rule: "invalid_shape", message: "not a channel" },
      ],
    })
    const row = view
      .getByRole("group", { name: "Notify for Factory silent" })
      .closest("li") as HTMLElement
    expect(row.textContent).toContain("notifications.factory_silent: not a channel")
  })

  it("passes the a11y check with no inline style", async () => {
    const { view } = setup()
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
