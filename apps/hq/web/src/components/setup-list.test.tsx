// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { RepoReadinessView, SetupReply } from "../api/schemas"
import { setupKey } from "../lib/readiness-view"
import { renderInRouter } from "../test/render"
import { SetupList } from "./setup-list"

type Setups = RepoReadinessView["setups"]

const STATIC_BRIEF =
  'Open a pull request only. Do not merge it and do not push to the default branch.\nClose the readiness gap "e2e tests on core journeys" for the journey "checkout":\nadd an end-to-end test.'
const FOUNDER_NOTE =
  "Creating this item starts nothing. To start the work, open a GitHub issue in acme/web with the brief above as its text and add the agent:build label."

const SETUPS: Setups = [
  {
    checkId: "e2e_core_journeys",
    journeyId: "checkout",
    title: "Add an e2e test for the checkout journey",
    open: null,
  },
  {
    checkId: "e2e_on_production",
    journeyId: null,
    title: "Run the e2e suite against production on a schedule",
    open: null,
  },
]

const LABEL_REPLY: SetupReply = {
  itemId: "11111111-1111-4111-8111-111111111111",
  displayId: "FAC-9",
  brief: `${STATIC_BRIEF}\n\n---\n${FOUNDER_NOTE}`,
  started: false,
  dispatch: "label",
  message: FOUNDER_NOTE,
}

async function show(
  props: Partial<{
    setups: Setups
    briefs: Record<string, SetupReply>
    pending: string | null
    errors: Record<string, string>
  }> = {},
) {
  const onSetup = vi.fn()
  const view = await renderInRouter(
    <SetupList
      setups={props.setups ?? SETUPS}
      briefs={props.briefs ?? {}}
      pending={props.pending ?? null}
      errors={props.errors ?? {}}
      onSetup={onSetup}
    />,
  )
  return { ...view, onSetup, user: userEvent.setup() }
}

describe("SetupList", () => {
  it("offers Request setup for each gap, never Start setup, and one click asks once with the gap", async () => {
    const view = await show()
    expect(view.queryByRole("button", { name: /Start setup/i })).toBeNull()
    const buttons = view.getAllByRole("button", { name: "Request setup" })
    expect(buttons).toHaveLength(2)
    await view.user.click(buttons[0] as HTMLElement)
    expect(view.onSetup).toHaveBeenCalledTimes(1)
    expect(view.onSetup).toHaveBeenCalledWith({
      checkId: "e2e_core_journeys",
      journeyId: "checkout",
    })
    await view.user.click(buttons[1] as HTMLElement)
    expect(view.onSetup).toHaveBeenLastCalledWith({ checkId: "e2e_on_production", journeyId: null })
  })

  it("keeps the section copy as what the brief asks for, never as a guarantee, and says you open the issue", async () => {
    const view = await show()
    expect(view.container.textContent).toMatch(/You merge/)
    expect(view.container.textContent).toMatch(/asks the agent/i)
    // only what BOTH briefs say: a pull request only, not merged, no push to the default branch.
    // The environment-file, key and secret line is in one brief only, so it is not in the copy.
    expect(view.container.textContent).toContain(
      "The brief asks the agent to open a pull request only: not to merge it and not to push to the default branch.",
    )
    expect(view.container.textContent).not.toMatch(/environment|secret|key|workflow/i)
    expect(view.container.textContent).not.toMatch(
      /never touches|cannot touch|will not touch|guarantee/i,
    )
    expect(view.container.textContent).not.toMatch(/Opens pull requests that close the gaps/)
  })

  it("label mode: shows 'Requested: FAC-9' as a link to the item, the static brief in a pre, and says nothing has started", async () => {
    const view = await show({
      briefs: { [setupKey("e2e_core_journeys", "checkout")]: LABEL_REPLY },
    })
    const link = view.getByRole("link", { name: "FAC-9" })
    expect(link.getAttribute("href")).toBe("/app/work/FAC-9")
    expect(view.getByText(/Requested:/)).toBeTruthy()
    const pre = view.container.querySelector("pre")
    expect(pre?.textContent).toBe(STATIC_BRIEF)
    expect(view.container.textContent).toContain("Nothing has started.")
    expect(view.container.textContent).toContain("agent:build")
    expect(view.container.textContent).toContain(
      "The agent then works under the ordinary rules for a labelled issue; a pull request that touches a Tier 1 path still needs your merge.",
    )
    expect(view.container.textContent).not.toMatch(/Started:/)
  })

  it("copies only the static part of the brief: the founder note after the dashes is not in the pre", async () => {
    const view = await show({
      briefs: { [setupKey("e2e_core_journeys", "checkout")]: LABEL_REPLY },
    })
    const pre = view.container.querySelector("pre")
    expect(pre?.textContent).not.toContain("Creating this item starts nothing")
    expect(pre?.textContent).not.toContain("---")
    expect(pre?.textContent).not.toContain("agent:build")
  })

  it("renders a brief as text: planted markup is literal", async () => {
    const planted = "<b>x</b> [l](http://x) <script>alert(1)</script>"
    const view = await show({
      briefs: {
        [setupKey("e2e_core_journeys", "checkout")]: {
          ...LABEL_REPLY,
          brief: `${planted}\n\n---\n${FOUNDER_NOTE}`,
        },
      },
    })
    expect(view.container.querySelector("pre")?.textContent).toBe(planted)
    expect(view.container.querySelector("pre b, pre a, pre script")).toBeNull()
  })

  it("claim mode that started says Started: FAC-9 with the same link", async () => {
    const view = await show({
      briefs: {
        [setupKey("e2e_core_journeys", "checkout")]: {
          ...LABEL_REPLY,
          brief: STATIC_BRIEF,
          started: true,
          dispatch: "claim",
          message: null,
        },
      },
    })
    expect(view.getByText(/Started:/)).toBeTruthy()
    expect(view.getByRole("link", { name: "FAC-9" }).getAttribute("href")).toBe("/app/work/FAC-9")
    expect(view.container.textContent).not.toContain("Nothing has started")
  })

  it("claim mode that did not start says Requested, says nothing has started, and shows hq's message as text", async () => {
    const view = await show({
      briefs: {
        [setupKey("e2e_core_journeys", "checkout")]: {
          ...LABEL_REPLY,
          brief: STATIC_BRIEF,
          started: false,
          dispatch: "claim",
          message: "The daily limit <b>was</b> reached",
        },
      },
    })
    expect(view.getByText(/Requested:/)).toBeTruthy()
    expect(view.container.textContent).not.toMatch(/Started:/)
    expect(view.container.textContent).toContain("Nothing has started.")
    expect(view.getByText("The daily limit <b>was</b> reached")).toBeTruthy()
    expect(view.container.querySelector("b")).toBeNull()
  })

  it("no text on the page says a setup has started while started is false", async () => {
    const view = await show({
      briefs: { [setupKey("e2e_core_journeys", "checkout")]: LABEL_REPLY },
    })
    expect(view.container.textContent).not.toMatch(
      /\bstarted:|has started\b(?!\.)|is started|was started|now running|in progress/i,
    )
  })

  it("an open setup with no reply in memory (a reload) says Requested and never Started, and has no button", async () => {
    const view = await show({
      setups: [{ ...(SETUPS[0] as Setups[number]), open: { itemId: "i-1", displayId: "FAC-4" } }],
    })
    expect(view.queryByRole("button", { name: "Request setup" })).toBeNull()
    expect(view.getByText(/Requested:/)).toBeTruthy()
    expect(view.getByRole("link", { name: "FAC-4" }).getAttribute("href")).toBe("/app/work/FAC-4")
    expect(view.container.textContent).not.toMatch(/Started/)
    expect(view.container.querySelector("pre")).toBeNull()
  })

  it("shows hq's refusal of one request beside that gap, as an alert", async () => {
    const view = await show({
      errors: {
        [setupKey("e2e_on_production", null)]:
          "A setup for this is already open: FAC-3. Stop that work item to ask again.",
      },
    })
    const alert = view.getByRole("alert")
    expect(alert.textContent).toContain("A setup for this is already open: FAC-3")
    const item = alert.closest("li") as HTMLElement
    expect(
      within(item).getByText("Run the e2e suite against production on a schedule"),
    ).toBeTruthy()
  })

  it("disables every Request setup while a write is on its way", async () => {
    const view = await show({ pending: setupKey("e2e_core_journeys", "checkout") })
    for (const button of view.getAllByRole("button", { name: /Request setup|Requesting/ })) {
      expect((button as HTMLButtonElement).disabled).toBe(true)
    }
  })

  it("with nothing to set up says so, and offers nothing", async () => {
    const view = await show({ setups: [] })
    expect(view.getByText(/No gap a setup can close/)).toBeTruthy()
    expect(view.queryByRole("button")).toBeNull()
  })

  it("every control is min-h-touch; no a11y violations; no inline style", async () => {
    const view = await show({
      briefs: { [setupKey("e2e_core_journeys", "checkout")]: LABEL_REPLY },
    })
    for (const button of view.getAllByRole("button"))
      expect(button.className).toContain("min-h-touch")
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
