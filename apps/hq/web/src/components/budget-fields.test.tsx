// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import { BudgetFields, ReserveField } from "./budget-fields"

const fx = () => autonomyPolicyFixture()

function setup(props: Partial<React.ComponentProps<typeof BudgetFields>> = {}) {
  const onChange = vi.fn()
  const a = fx()
  const view = render(
    <BudgetFields
      value={a.policy.attempts}
      savedPerItem={a.policy.attempts.perItem}
      onChange={onChange}
      enforcement={a.enforcement}
      violations={[]}
      {...props}
    />,
  )
  return { view, onChange, user: userEvent.setup() }
}

const LABELS = ["Attempts per item", "Attempts per day", "Turn limit", "Timeout"] as const

describe("BudgetFields", () => {
  it("has the four fields with hq's saved numbers, each a 44 px number input", () => {
    const { view } = setup()
    const values = LABELS.map((l) => (view.getByLabelText(l) as HTMLInputElement).value)
    expect(values).toEqual(["3", "40", "60", "20"])
    for (const l of LABELS) {
      const input = view.getByLabelText(l) as HTMLInputElement
      expect(input.type).toBe("number")
      expect(input.className).toContain("min-h-touch")
    }
  })

  it("typing a number calls onChange with the whole attempts object, that number in its place", async () => {
    const { view, onChange, user } = setup()
    const input = view.getByLabelText("Attempts per day")
    await user.clear(input)
    await user.type(input, "55")
    const last = onChange.mock.calls.at(-1)?.[0]
    expect(last).toEqual({ perItem: 3, perDay: 55, turnLimit: 60, timeoutMinutes: 20 })
  })

  it("an empty field is reported as NaN (so the screen can refuse it), a fraction as itself", async () => {
    const { view, onChange, user } = setup()
    await user.clear(view.getByLabelText("Turn limit"))
    expect(Number.isNaN(onChange.mock.calls.at(-1)?.[0].turnLimit)).toBe(true)
    await user.type(view.getByLabelText("Turn limit"), "7")
    expect(onChange.mock.calls.at(-1)?.[0].turnLimit).toBe(7)
  })

  it("each label reads Enforced or 'Recorded, not enforced' exactly as hq says, field by field", () => {
    const a = fx()
    const { view } = setup({
      enforcement: {
        ...a.enforcement,
        attemptsPerItem: "enforced",
        attemptsPerDay: "enforced",
        turnLimit: "recorded",
        timeoutMinutes: "enforced",
      },
    })
    const of = (label: string) => view.getByLabelText(label).closest("[data-field]") as HTMLElement
    expect(of("Attempts per item").textContent).toContain("Enforced")
    expect(of("Attempts per day").textContent).toContain("Enforced")
    expect(of("Turn limit").textContent).toContain("Recorded, not enforced")
    expect(of("Timeout").textContent).toContain("Enforced")
    expect(of("Timeout").textContent).not.toContain("Recorded")
  })

  it("flipping hq's word flips the label (nothing is a constant of the page)", () => {
    const a = fx()
    const first = setup({
      enforcement: { ...a.enforcement, turnLimit: "enforced", timeoutMinutes: "enforced" },
    })
    expect(first.view.getAllByText("Enforced").length).toBeGreaterThanOrEqual(2)
    first.view.unmount()
    const second = setup({
      enforcement: {
        ...a.enforcement,
        turnLimit: "recorded",
        timeoutMinutes: "recorded",
        attemptsPerItem: "recorded",
        attemptsPerDay: "recorded",
      },
    })
    expect(second.view.queryByText("Enforced")).toBeNull()
    expect(second.view.getAllByText("Recorded, not enforced")).toHaveLength(4)
  })

  it("says money per station is not set here", () => {
    const { view } = setup()
    expect(view.getByText("Money per station is set by the plan gate, not here")).toBeTruthy()
  })

  it("states the effective attempt limit and how a stored limit counts", () => {
    const { view } = setup()
    expect(view.getByText(/Effective limit: 3 attempts per item/)).toBeTruthy()
    expect(
      view.getByText(
        /an item's stored limit counts only up to this, plus one for each Retry a founder pressed/i,
      ),
    ).toBeTruthy()
    expect(view.queryByText(/stranded/i)).toBeNull()
  })

  it("lowering attempts per item warns that an item may be stranded, and names why", () => {
    const { view } = setup({ value: { ...fx().policy.attempts, perItem: 2 }, savedPerItem: 3 })
    const warning = view.getByText(/may be stranded/i)
    expect(warning.textContent).toMatch(/from 3 to 2/)
    expect(warning.textContent).toMatch(/narrows every stored limit/i)
    expect(warning.textContent).toMatch(/not marked exhausted until it reaches its stored limit/i)
    expect(
      view.getByText(/Effective limit: 3 attempts per item today, 2 after you save/),
    ).toBeTruthy()
  })

  it("raising it, or leaving it, shows no warning", () => {
    const up = setup({ value: { ...fx().policy.attempts, perItem: 4 }, savedPerItem: 3 })
    expect(up.view.queryByText(/stranded/i)).toBeNull()
    expect(
      up.view.getByText(/Effective limit: 3 attempts per item today, 4 after you save/),
    ).toBeTruthy()
  })

  it("a violation is shown beside its own field, as text", () => {
    const { view } = setup({
      violations: [
        {
          path: "attempts.perDay",
          rule: "budget_out_of_range",
          message: "Attempts per day must be a whole number from 1 to 200",
        },
      ],
    })
    const field = view.getByLabelText("Attempts per day").closest("[data-field]") as HTMLElement
    expect(field.textContent).toContain("Attempts per day must be a whole number from 1 to 200")
    expect(view.getByLabelText("Attempts per day").getAttribute("aria-invalid")).toBe("true")
    expect(view.getByLabelText("Turn limit").getAttribute("aria-invalid")).not.toBe("true")
  })

  it("passes the a11y check with no inline style", async () => {
    const { view } = setup({ value: { ...fx().policy.attempts, perItem: 2 }, savedPerItem: 3 })
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})

describe("ReserveField", () => {
  it("is a percent field that says it counts against the Eve spend cap, not the Claude plan", async () => {
    const onChange = vi.fn()
    const view = render(
      <ReserveField value={0} onChange={onChange} enforcement="recorded" violations={[]} />,
    )
    const input = view.getByLabelText("Reserve") as HTMLInputElement
    expect(input.className).toContain("min-h-touch")
    expect(view.getByText(/counts against the Eve spend cap, not your Claude plan/)).toBeTruthy()
    expect(view.getByText("Recorded, not enforced")).toBeTruthy()
    const user = userEvent.setup()
    await user.clear(input)
    await user.type(input, "30")
    expect(onChange).toHaveBeenLastCalledWith(30)
  })

  it("reads Enforced only when hq says so, and shows its own violation", () => {
    const view = render(
      <ReserveField
        value={95}
        onChange={() => {}}
        enforcement="enforced"
        violations={[
          {
            path: "headroomReservePercent",
            rule: "budget_out_of_range",
            message: "Reserve must be a whole number from 0 to 90",
          },
        ]}
      />,
    )
    expect(view.getByText("Enforced")).toBeTruthy()
    expect(
      view.getByText("headroomReservePercent: Reserve must be a whole number from 0 to 90"),
    ).toBeTruthy()
  })
})
