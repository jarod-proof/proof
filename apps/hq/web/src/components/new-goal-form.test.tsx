// @vitest-environment jsdom
import { fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { renderInRouter } from "../test/render"
import { NewGoalForm } from "./new-goal-form"

const noop = () => {}

describe("NewGoalForm", () => {
  it("offers the two connected sources and never posthog", async () => {
    const view = await renderInRouter(
      <NewGoalForm creating={false} blocked={false} error={null} onCreate={noop} onCancel={noop} />,
    )
    const source = view.getByLabelText("Source") as HTMLSelectElement
    expect([...source.options].map((o) => o.textContent)).toEqual([
      "You enter it",
      "Linked items done",
    ])
  })

  it("disables Create goal while a write is on its way or another one is", async () => {
    const onCreate = vi.fn()
    const view = await renderInRouter(
      <NewGoalForm
        creating={true}
        blocked={false}
        error={null}
        onCreate={onCreate}
        onCancel={noop}
      />,
    )
    expect((view.getByRole("button", { name: "Create goal" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.submit(view.getByRole("form", { name: "New goal" }))
    expect(onCreate).not.toHaveBeenCalled()
  })

  it("shows the server's refusal", async () => {
    const view = await renderInRouter(
      <NewGoalForm
        creating={false}
        blocked={false}
        error="Only a founder can do that"
        onCreate={noop}
        onCancel={noop}
      />,
    )
    expect(view.getByRole("alert").textContent).toBe("Only a founder can do that")
  })
})
