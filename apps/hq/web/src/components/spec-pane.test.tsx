// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { specFixture } from "../test/fixtures"
import { HOSTILE, hostileFixtures } from "../test/intent-fixtures"
import { renderInRouter } from "../test/render"
import { type IntentActions, SpecPane } from "./spec-pane"

const actions = (over: Partial<IntentActions> = {}): IntentActions => ({
  onCreateItems: vi.fn(),
  onRefine: vi.fn(),
  pending: null,
  error: null,
  ...over,
})

describe("SpecPane", () => {
  it("sends nothing until the confirm button, and then once", async () => {
    const a = actions()
    const view = await renderInRouter(<SpecPane spec={specFixture()} actions={a} pickup="ask" />)
    fireEvent.click(view.getByRole("button", { name: "Create 5 items" }))
    expect(a.onCreateItems).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole("button", { name: "Yes, create 5 items" }))
    expect(a.onCreateItems).toHaveBeenCalledTimes(1)
  })

  it("a refinement is asked for twice too: the field, then the confirm", async () => {
    const a = actions()
    const view = await renderInRouter(<SpecPane spec={specFixture()} actions={a} pickup="ask" />)
    fireEvent.click(view.getByRole("button", { name: "Ask the agent to refine" }))
    fireEvent.change(view.getByLabelText("What should the agent change?"), {
      target: { value: "  shorter  " },
    })
    expect(a.onRefine).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole("button", { name: "Send request" }))
    expect(a.onRefine).toHaveBeenCalledExactlyOnceWith("shorter")
  })

  it("disables both buttons while a write is on its way", async () => {
    const view = await renderInRouter(
      <SpecPane spec={specFixture()} actions={actions({ pending: "items" })} pickup="ask" />,
    )
    expect(
      (view.getByRole("button", { name: "Create 5 items" }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole("button", { name: "Ask the agent to refine" }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it("words the pickup by mode: ask waits for a founder, dispatch for the agent's run", async () => {
    const requested = specFixture({
      refinement: {
        id: "r",
        status: "requested",
        requestedAt: "2026-11-17T09:00:00.000Z",
        proposalId: null,
      },
    })
    const ask = await renderInRouter(<SpecPane spec={requested} actions={actions()} pickup="ask" />)
    expect(ask.getByText(/Waiting for the agent\./).textContent).toMatch(/until you start/i)
    ask.unmount()
    const dispatch = await renderInRouter(
      <SpecPane spec={requested} actions={actions()} pickup="dispatch" />,
    )
    expect(dispatch.getByText(/Waiting for the agent\./).textContent).not.toMatch(
      /until you start/i,
    )
  })

  it("shows an error from a refused write", async () => {
    const view = await renderInRouter(
      <SpecPane
        spec={specFixture()}
        actions={actions({ error: "Only a founder can do that" })}
        pickup="ask"
      />,
    )
    expect(view.getByRole("alert").textContent).toBe("Only a founder can do that")
  })

  it("renders hostile fields as text", async () => {
    const view = await renderInRouter(
      <SpecPane spec={hostileFixtures().spec} actions={actions()} pickup="ask" />,
    )
    expect(view.container.querySelector("img, script, strong, b")).toBeNull()
    expect(view.container.querySelector("a[href*='evil']")).toBeNull()
    expect(view.container.textContent).toContain(HOSTILE.script)
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
