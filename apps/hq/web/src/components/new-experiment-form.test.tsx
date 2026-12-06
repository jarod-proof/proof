// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { ReplayReport } from "../api/schemas"
import { autonomyPolicyFixture } from "../test/fixtures"
import { NewExperimentForm } from "./new-experiment-form"

const WIDENING =
  "This widens what agents may do without you for the trial. It reverts on its own after the trial unless you keep it."
const PATHS = ["attempts.perItem", "attempts.perDay"]

const report = {
  days: 30,
  from: "2026-10-18T00:00:00.000Z",
  to: "2026-11-17T00:00:00.000Z",
  baseVersion: 1,
  evaluated: 5,
  headline: "1 of 5 starts would have been refused",
  blocked: null,
  notes: [],
  changes: [],
  cannotReplay: [],
  limits: "",
  startsRefused: 1,
  startsNewlyAllowed: 0,
  dispatch: { allowedBefore: 5, allowedAfter: 4 },
  mergeByPolicyBefore: 0,
  mergeByPolicy: 0,
  mergeByPolicyLaterReopened: 0,
  mergeStaysFounder: { total: 5, tiers: {}, reasons: {} },
  rowsTotal: 0,
  rows: [],
} satisfies ReplayReport

function setup(over: Partial<React.ComponentProps<typeof NewExperimentForm>> = {}) {
  const props = {
    onCreate: vi.fn(() => Promise.resolve(true)),
    onReplay: vi.fn(() => Promise.resolve(report)),
    onValidate: vi.fn(() => Promise.resolve({ ok: true, violations: [] as never[] })),
    policy: autonomyPolicyFixture().policy,
    experimentPaths: PATHS,
    ...over,
  }
  const view = render(<NewExperimentForm {...props} />)
  const user = userEvent.setup()
  const fill = async (
    values: {
      title?: string
      hypothesis?: string
      path?: string
      value?: string
      guardrail?: string
    } = {},
  ) => {
    await user.type(view.getByLabelText("Title"), values.title ?? "Fewer attempts a day")
    await user.type(
      view.getByLabelText("Hypothesis"),
      values.hypothesis ?? "A tighter cap loses nothing",
    )
    await user.selectOptions(view.getByLabelText("Setting"), values.path ?? "attempts.perDay")
    await user.clear(view.getByLabelText("New value"))
    await user.type(view.getByLabelText("New value"), values.value ?? "20")
    if (values.guardrail !== "none") {
      await user.click(view.getByLabelText(values.guardrail ?? "Change failure rate"))
    }
  }
  return { props, view, user, fill }
}

describe("NewExperimentForm", () => {
  const validates0 = async () => {
    const { view, user, props } = setup()
    const select = view.getByLabelText("Setting") as HTMLSelectElement
    const options = Array.from(select.options).map((o) => o.value)
    expect(options).toEqual(["", "attempts.perItem", "attempts.perDay"])
    expect(options).not.toContain("attempts.turnLimit")
    // a path outside the list, forced into the select (a stray option, as a tampered page has),
    // is refused with the reason: it is not "no value" that is wrong, it is the setting
    select.add(new Option("attempts.turnLimit", "attempts.turnLimit"))
    fireEvent.change(select, { target: { value: "attempts.turnLimit" } })
    await user.type(view.getByLabelText("New value"), "30")
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(view.getByRole("alert").textContent).toContain(
      "Choose a setting an experiment may change.",
    )
    expect(view.getByRole("alert").textContent).not.toContain("Give the new value.")
    expect(props.onValidate).not.toHaveBeenCalled()
    expect(props.onCreate).not.toHaveBeenCalled()
    view.unmount()
  }

  const validates1 = async () => {
    const { view, user, props } = setup()
    fireEvent.change(view.getByLabelText("Hypothesis"), { target: { value: "x".repeat(501) } })
    fireEvent.change(view.getByLabelText("Window size"), { target: { value: "101" } })
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    const text = view.getByRole("alert").textContent ?? ""
    expect(text).toContain("Give the experiment a title.")
    expect(text).toContain("The hypothesis is at most 500 characters (it is 501).")
    expect(text).toContain("Choose a setting an experiment may change.")
    expect(text).toContain("Choose at least one guardrail.")
    expect(text).toContain("A window is at most 100 items.")
    expect(props.onValidate).not.toHaveBeenCalled()
    expect(props.onCreate).not.toHaveBeenCalled()
    expect(props.onReplay).not.toHaveBeenCalled()
    view.unmount()
  }

  const validates2 = async () => {
    const { view, user, props, fill } = setup()
    await fill({ value: "40" })
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(view.getByRole("alert").textContent).toContain("attempts.perDay is already 40.")
    await user.clear(view.getByLabelText("New value"))
    await user.type(view.getByLabelText("New value"), "2.5")
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(view.getByRole("alert").textContent).toContain("The new value must be a whole number.")
    expect(props.onCreate).not.toHaveBeenCalled()
    view.unmount()
  }

  it("the form validates: empty title, hypothesis over 500, a path outside `experimentPaths` (the form offers only those: `attempts.turnLimit` is absent under the shipped enforcement), no guardrail, a window over 100 items are refused client-side with the reason and nothing is sent", async () => {
    await validates0()
    await validates1()
    await validates2()
  })

  const sends0 = async () => {
    const { view, user, props, fill } = setup()
    await fill()
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledTimes(1))
    const sent = (
      vi.mocked(props.onValidate).mock.calls[0] as unknown as [
        ReturnType<typeof autonomyPolicyFixture>["policy"],
      ]
    )[0]
    expect(sent.attempts.perDay).toBe(20)
    expect({ ...sent, attempts: { ...sent.attempts, perDay: 40 } }).toEqual(
      autonomyPolicyFixture().policy,
    )
    expect(props.onCreate).toHaveBeenCalledWith({
      title: "Fewer attempts a day",
      hypothesis: "A tighter cap loses nothing",
      changes: [{ path: "attempts.perDay", after: 20 }],
      primaryMetric: expect.any(String),
      guardrails: [{ id: "changeFailRate" }],
      window: { kind: "items", n: 15 },
    })
    view.unmount()
  }

  const sends1 = async () => {
    const onValidate = vi.fn(() =>
      Promise.resolve({
        ok: false,
        violations: [
          {
            path: "attempts.perDay",
            rule: "budget_out_of_range",
            message: "Attempts per day must be a whole number from 1 to 50",
          },
        ],
      }),
    )
    const { view, user, props, fill } = setup({ onValidate })
    await fill({ value: "0" })
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(
      await view.findByText(
        "attempts.perDay: Attempts per day must be a whole number from 1 to 50",
      ),
    ).toBeTruthy()
    expect(props.onCreate).not.toHaveBeenCalled()
    view.unmount()
  }

  const sends2 = async () => {
    const onValidate = vi.fn(() => Promise.reject(new Error("offline")))
    const { view, user, props, fill } = setup({ onValidate })
    await fill()
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect((await view.findByRole("alert")).textContent).toContain(
      "Could not check the policy with hq",
    )
    expect(props.onCreate).not.toHaveBeenCalled()
    view.unmount()
  }

  it("the form sends the resulting policy to validateAutonomyPolicy and shows Phase 5's violations as text", async () => {
    await sends0()
    await sends1()
    await sends2()
  })

  const widen0 = async () => {
    const { view, user, props, fill } = setup()
    await fill({ value: "50" })
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(view.getByText(WIDENING)).toBeTruthy()
    expect(props.onCreate).not.toHaveBeenCalled()
    await user.click(view.getByRole("button", { name: "Create widening experiment" }))
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledTimes(1))
    view.unmount()
  }

  const widen1 = async () => {
    // the create is still on its way when the second click lands, and nothing has re-rendered yet
    const onCreate = vi.fn(() => new Promise<boolean>(() => {}))
    const { view, user, fill, props } = setup({ onCreate })
    await fill({ value: "50" })
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    const confirm = view.getByRole("button", { name: "Create widening experiment" })
    act(() => {
      confirm.click()
      confirm.click()
    })
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(props.onValidate).toHaveBeenCalledTimes(1)
    view.unmount()
  }

  it("a widening change shows a ConfirmInline 'This widens what agents may do without you for the trial. It reverts on its own after the trial unless you keep it.' (an `awaiting_founder` widening card says 'Reverts on <date> unless you keep it') and the POST goes out once after the confirmation and once only on a double click", async () => {
    await widen0()
    await widen1()
  })

  it("Replay this draft replays the draft's change and shows the panel", async () => {
    const { view, user, props, fill } = setup()
    await fill({ guardrail: "none" })
    await user.click(view.getByRole("button", { name: "Replay this draft" }))
    expect(await view.findByText("1 of 5 starts would have been refused")).toBeTruthy()
    expect(props.onReplay).toHaveBeenCalledWith([{ path: "attempts.perDay", after: 20 }])
  })

  it("a replay request from the header runs the draft once per request", async () => {
    const onReplay = vi.fn(() => Promise.resolve(report))
    const props = {
      onCreate: vi.fn(),
      onReplay,
      onValidate: vi.fn(),
      policy: autonomyPolicyFixture().policy,
      experimentPaths: PATHS,
    }
    const view = render(<NewExperimentForm {...props} replayRequest={0} />)
    const user = userEvent.setup()
    await user.selectOptions(view.getByLabelText("Setting"), "attempts.perDay")
    await user.clear(view.getByLabelText("New value"))
    await user.type(view.getByLabelText("New value"), "20")
    view.rerender(<NewExperimentForm {...props} replayRequest={1} />)
    await waitFor(() => expect(onReplay).toHaveBeenCalledTimes(1))
    view.rerender(<NewExperimentForm {...props} replayRequest={1} />)
    expect(onReplay).toHaveBeenCalledTimes(1)
  })

  it("a replay request with no setting chosen opens quietly: no alert, nothing replayed", () => {
    const onReplay = vi.fn(() => Promise.resolve(report))
    const view = render(
      <NewExperimentForm
        onCreate={vi.fn()}
        onReplay={onReplay}
        onValidate={vi.fn()}
        policy={autonomyPolicyFixture().policy}
        experimentPaths={PATHS}
        replayRequest={1}
      />,
    )
    expect(view.queryByRole("alert")).toBeNull()
    expect(onReplay).not.toHaveBeenCalled()
  })

  it("the policy is read again when the draft is sent: a change that widens against it asks first", async () => {
    // cached perDay is 40, so 30 narrows; hq now says 20, so 30 widens
    const stale = autonomyPolicyFixture().policy
    const now = { ...stale, attempts: { ...stale.attempts, perDay: 20 } }
    const onFreshPolicy = vi.fn(() => Promise.resolve(now))
    const { view, user, props, fill } = setup({ onFreshPolicy })
    await fill({ value: "30" })
    // judged on the cached policy it is a narrowing: a plain button, no question
    expect(view.queryByText(WIDENING)).toBeNull()
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(onFreshPolicy).toHaveBeenCalledTimes(1)
    expect(props.onCreate).not.toHaveBeenCalled()
    expect(props.onValidate).not.toHaveBeenCalled()
    // and now the confirmation is what the form offers, against the policy as it is
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect(view.getByText(WIDENING)).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Create widening experiment" }))
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledTimes(1))
    const validated = vi.mocked(props.onValidate).mock.calls[0]?.[0] as typeof stale
    expect(validated.attempts.perDay).toBe(30)
  })

  it("says so, and sends nothing, when the policy cannot be read at send time", async () => {
    const onFreshPolicy = vi.fn(() => Promise.reject(new Error("offline")))
    const { view, user, props, fill } = setup({ onFreshPolicy })
    await fill()
    await user.click(view.getByRole("button", { name: "Create experiment" }))
    expect((await view.findByRole("alert")).textContent).toContain("Could not read the policy")
    expect(props.onCreate).not.toHaveBeenCalled()
  })

  it("with no setting an experiment may change, says so and disables Create", () => {
    const { view } = setup({ experimentPaths: [] })
    expect(view.getByText(/Nothing is enforced yet/)).toBeTruthy()
    expect(
      (view.getByRole("button", { name: "Create experiment" }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it("is touch sized, unstyled inline and free of a11y violations", async () => {
    const { view } = setup()
    expect(view.container.innerHTML).not.toMatch(/\sstyle=/)
    for (const c of view.container.querySelectorAll(
      "button, select, textarea, input:not([type=checkbox])",
    )) {
      expect(c.className, c.outerHTML).toContain("min-h-touch")
    }
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
