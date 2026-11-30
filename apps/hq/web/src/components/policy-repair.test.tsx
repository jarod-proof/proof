// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { act, render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { PolicyRepair, type PolicyRepairProps } from "./policy-repair"

const MESSAGE = "The stored policy is unreadable: version 7 does not match the policy shape"

function setup(props: Partial<PolicyRepairProps> = {}) {
  const onRepair = vi.fn()
  const view = render(
    <PolicyRepair
      message={MESSAGE}
      version={7}
      pending={false}
      error={null}
      onRepair={onRepair}
      {...props}
    />,
  )
  return { view, onRepair, user: userEvent.setup() }
}

describe("PolicyRepair", () => {
  it("says the stored policy cannot be read, in hq's words, and that agents are refused until it reads", () => {
    const { view } = setup()
    expect(view.getByRole("heading", { name: "The stored policy cannot be read" })).toBeTruthy()
    expect(view.getByText(MESSAGE)).toBeTruthy()
    expect(view.getByText(/Agents are refused until it reads again/)).toBeTruthy()
    expect(view.getByText(/Pause all agents still works/)).toBeTruthy()
  })

  it("the first click on the repair button asks and sends nothing; only the confirm repairs, once", async () => {
    const { view, onRepair, user } = setup()
    await user.click(view.getByRole("button", { name: "Repair the stored policy" }))
    expect(onRepair).not.toHaveBeenCalled()
    expect(view.getByText(/saved as version 8/)).toBeTruthy()
    expect(view.getByText(/hq checks it like any other save/)).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Cancel" }))
    expect(onRepair).not.toHaveBeenCalled()
    await user.click(view.getByRole("button", { name: "Repair the stored policy" }))
    await user.click(view.getByRole("button", { name: "Replace with the defaults" }))
    expect(onRepair).toHaveBeenCalledTimes(1)
  })

  it("says in plain words that nothing of the unreadable version carries over, and what the defaults put back", async () => {
    const { view, user } = setup()
    await user.click(view.getByRole("button", { name: "Repair the stored policy" }))
    // the founder cannot see what version 7 held: all of it is replaced
    expect(
      view.getByText("Nothing in version 7 carries over. Every setting becomes the default."),
    ).toBeTruthy()
    const text = view.container.textContent ?? ""
    expect(text).toMatch(/every class on Observe/i)
    expect(text).toMatch(
      /3 attempts per item and 40 per day, which can be higher than what was stored/,
    )
    expect(text).toMatch(/a turn limit of 60 and a timeout of 20 minutes/)
    expect(text).toMatch(/reserve 0/)
    expect(text).toMatch(/all 8 sandbox tools back on/)
    expect(text).toMatch(
      /no extra Tier 1 paths, no Tier 2 paths or journeys, and the default checks texts/,
    )
    expect(text).toMatch(/notifications push for 4 events and digest for the rest/)
    expect(view.getByText("Review the policy after the repair.")).toBeTruthy()
  })

  it("version N stays in the history but is not applied: it never reads as 'my settings are kept'", async () => {
    const { view, user } = setup()
    await user.click(view.getByRole("button", { name: "Repair the stored policy" }))
    expect(view.getByText("Version 7 stays in the history but is not applied.")).toBeTruthy()
    expect(view.container.textContent).not.toMatch(/stays stored|kept|keeps/i)
  })

  it("a message with no version offers no repair and says why", () => {
    const { view } = setup({ version: null })
    expect(view.queryByRole("button", { name: "Repair the stored policy" })).toBeNull()
    expect(view.getByText(/hq did not name the stored version/)).toBeTruthy()
  })

  it("shows hq's refusal of the repair in a role=alert, as text", () => {
    const { view } = setup({ error: "The policy changed since you looked <b>x</b>" })
    expect(view.getByRole("alert").textContent).toBe("The policy changed since you looked <b>x</b>")
    expect(view.container.querySelector("b")).toBeNull()
  })

  it("while pending nothing can be pressed", async () => {
    const { view, onRepair, user } = setup()
    await user.click(view.getByRole("button", { name: "Repair the stored policy" }))
    view.rerender(
      <PolicyRepair message={MESSAGE} version={7} pending error={null} onRepair={onRepair} />,
    )
    for (const b of view.getAllByRole("button"))
      expect((b as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {})
  })

  it("the message is text, never HTML; 44 px; no inline style; a11y", async () => {
    const { view } = setup({
      message: "The stored policy is unreadable: <img src=x onerror=1> version 7",
    })
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getByRole("button", { name: "Repair the stored policy" }).className).toContain(
      "min-h-touch",
    )
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
