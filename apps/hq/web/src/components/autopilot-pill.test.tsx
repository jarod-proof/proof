// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import { AutopilotPill } from "./autopilot-pill"

const offReason = () => autonomyPolicyFixture().autopilot.reason

describe("AutopilotPill", () => {
  it("on says Autopilot on, in teal", () => {
    const view = render(
      <AutopilotPill autopilot={{ on: true, reason: "A class runs" }} paused={false} />,
    )
    const pill = view.getByText("Autopilot on")
    expect(pill.closest("[title]")?.getAttribute("title")).toBe("A class runs")
    expect(pill.closest("span")?.className).toContain("text-success")
  })

  it("off says Autopilot off, neutral, with hq's reason as its title", () => {
    const view = render(
      <AutopilotPill autopilot={{ on: false, reason: offReason() }} paused={false} />,
    )
    const pill = view.getByText("Autopilot off")
    expect(pill.closest("[title]")?.getAttribute("title")).toBe(offReason())
    expect(pill.closest("span")?.className).not.toContain("text-success")
    expect(view.queryByText(/Autopilot on/)).toBeNull()
  })

  it("paused says Paused, in coral, whatever autopilot says", () => {
    for (const on of [true, false]) {
      const view = render(<AutopilotPill autopilot={{ on, reason: "r" }} paused />)
      const pill = view.getByText("Paused")
      expect(pill.closest("span")?.className).toContain("text-destructive")
      expect(view.queryByText(/Autopilot/)).toBeNull()
      view.unmount()
    }
  })

  it("with no answer from hq it says Autopilot not reported, never on", () => {
    const view = render(<AutopilotPill autopilot={null} paused={false} />)
    expect(view.getByText("Autopilot not reported")).toBeTruthy()
    expect(view.queryByText(/Autopilot on/)).toBeNull()
  })

  it("'Autopilot on' appears only when get_autonomy_policy says on", () => {
    // A fresh hq: every class observe, no auto-dispatch: hq says off, so the pill does.
    const fresh = autonomyPolicyFixture()
    expect(fresh.autopilot.on).toBe(false)
    const off = render(<AutopilotPill autopilot={fresh.autopilot} paused={fresh.pause.paused} />)
    expect(off.container.textContent).not.toMatch(/Autopilot on/i)
    off.unmount()
    // Only an answer that says on shows it.
    const on = render(<AutopilotPill autopilot={{ on: true, reason: "x" }} paused={false} />)
    expect(on.container.textContent).toMatch(/Autopilot on/)
  })

  it("has no inline style and no accessibility violations in any state", async () => {
    for (const props of [
      { autopilot: { on: true, reason: "r" }, paused: false },
      { autopilot: { on: false, reason: "r" }, paused: false },
      { autopilot: { on: false, reason: "r" }, paused: true },
      { autopilot: null, paused: false },
    ]) {
      const view = render(<AutopilotPill {...props} />)
      expect(view.container.querySelector("[style]")).toBeNull()
      await expectNoA11yViolations(view.container.innerHTML)
      view.unmount()
    }
  })
})
