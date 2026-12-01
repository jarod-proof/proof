// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { goalsFixture, specFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import type { IntentPageProps } from "./intent-page"
import { IntentPage } from "./intent-page"

const base = (over: Partial<IntentPageProps> = {}): IntentPageProps => ({
  goals: goalsFixture(),
  spec: specFixture(),
  actions: { onCreateItems: vi.fn(), onRefine: vi.fn(), pending: null, error: null },
  onCreateGoal: vi.fn(),
  onCreateSpec: vi.fn(),
  onSetValue: vi.fn(),
  creating: false,
  createError: null,
  pickup: "ask",
  ...over,
})

describe("IntentPage", () => {
  it("lays out the header, the goals and the spec", async () => {
    const view = await renderInRouter(<IntentPage {...base()} />)
    expect(view.getByRole("heading", { level: 1, name: "Intent" })).toBeTruthy()
    expect(view.getByRole("region", { name: "Goals" })).toBeTruthy()
    expect(view.getByRole("region", { name: "Spec: Onboarding checklist" })).toBeTruthy()
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("marks the goal of the spec as active; with no spec the first active goal", async () => {
    const view = await renderInRouter(<IntentPage {...base({ spec: null })} />)
    const cards = view.getAllByRole("article")
    expect(cards[0]?.className).toContain("bg-accent")
    expect(cards[1]?.className).toContain("bg-muted")
    expect(view.getByText("Select a spec, or add one to a goal.")).toBeTruthy()
  })

  it("New goal opens the form and Cancel closes it without sending", async () => {
    const props = base()
    const view = await renderInRouter(<IntentPage {...props} />)
    fireEvent.click(view.getByRole("button", { name: "New goal" }))
    expect(view.getByRole("form", { name: "New goal" })).toBeTruthy()
    fireEvent.click(
      within(view.getByRole("form", { name: "New goal" })).getByRole("button", { name: "Cancel" }),
    )
    expect(view.queryByRole("form", { name: "New goal" })).toBeNull()
    expect(props.onCreateGoal).not.toHaveBeenCalled()
  })

  it("empty goals say No goals yet", async () => {
    const view = await renderInRouter(<IntentPage {...base({ goals: [], spec: null })} />)
    expect(view.getByText("No goals yet")).toBeTruthy()
    expect(view.getByRole("button", { name: "New goal" })).toBeTruthy()
  })

  it("shows the notice and a stand-in for the spec pane", async () => {
    const view = await renderInRouter(
      <IntentPage
        {...base({ spec: null, notice: "Created 5 items.", specNotice: <p>Loading the spec</p> })}
      />,
    )
    expect(view.getByText("Created 5 items.")).toBeTruthy()
    expect(view.getByText("Loading the spec")).toBeTruthy()
  })
})
