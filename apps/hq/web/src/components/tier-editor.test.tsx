// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, render, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"

import { autonomyPolicyFixture } from "../test/fixtures"
import { TierEditor } from "./tier-editor"

const fx = () => autonomyPolicyFixture()
const NEVER = ["payments/**", "billing/**", "**/auth/**", "db/migrations/**"]

function setup(props: Partial<React.ComponentProps<typeof TierEditor>> = {}) {
  const onChange = vi.fn()
  const view = render(
    <TierEditor
      value={fx().policy.tiers}
      onChange={onChange}
      neverAutoMerge={NEVER}
      violations={[]}
      {...props}
    />,
  )
  return { view, onChange, user: userEvent.setup() }
}

/** A controlled wrapper, so typing builds on what was typed. */
function Controlled({ initial }: { initial: ReturnType<typeof fx>["policy"]["tiers"] }) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <TierEditor value={value} onChange={setValue} neverAutoMerge={NEVER} violations={[]} />
      <output data-testid="json">{JSON.stringify(value)}</output>
    </>
  )
}

describe("TierEditor", () => {
  it("names the three tiers as Phase 6 does", () => {
    const { view } = setup()
    expect(view.getByRole("heading", { name: "Tier 1 · Irreversible" })).toBeTruthy()
    expect(view.getByRole("heading", { name: "Tier 2 · Core journeys" })).toBeTruthy()
    expect(view.getByRole("heading", { name: "Tier 3 · Everything else" })).toBeTruthy()
  })

  it("Tier 1 shows the built-in never-auto-merge paths read-only, and they cannot be edited", () => {
    const { view } = setup()
    const list = view.getByRole("list", { name: "Built-in Tier 1 paths" })
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(NEVER)
    expect(list.querySelector("input, textarea, button")).toBeNull()
    expect(view.getByText(/Built in: set in code, needs a founder decision record/)).toBeTruthy()
  })

  it("an added Tier 1 path is one line of the 'also gate' box and reaches the value", () => {
    const { view, onChange } = setup()
    const box = view.getByLabelText("Also gate these paths (one per line)") as HTMLTextAreaElement
    expect(box.className).toContain("min-h-touch")
    fireEvent.change(box, { target: { value: "ops/**\nscripts/deploy.sh" } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0]?.[0].tier1.paths).toEqual(["ops/**", "scripts/deploy.sh"])
    expect(onChange.mock.calls[0]?.[0].tier1.checks).toBe(fx().policy.tiers.tier1.checks)
  })

  it("typing a path with a trailing newline keeps the newline (the box is not rewritten under the cursor)", async () => {
    const view = render(<Controlled initial={fx().policy.tiers} />)
    const user = userEvent.setup()
    const box = view.getByLabelText("Also gate these paths (one per line)") as HTMLTextAreaElement
    await user.type(box, "ops/**{Enter}")
    expect(box.value).toBe("ops/**\n")
    await user.type(box, "infra/**")
    expect(JSON.parse(view.getByTestId("json").textContent ?? "{}").tier1.paths).toEqual([
      "ops/**",
      "infra/**",
    ])
  })

  it("Tier 2 has a path list and a journeys editor: add, edit id, name and paths, remove", async () => {
    const view = render(<Controlled initial={fx().policy.tiers} />)
    const user = userEvent.setup()
    await user.click(view.getByRole("button", { name: "Add journey" }))
    const journey = view.getByRole("group", { name: "Journey 1" })
    await user.type(within(journey).getByLabelText("Journey id"), "signup")
    await user.type(within(journey).getByLabelText("Journey name"), "Sign up")
    await user.type(within(journey).getByLabelText("Journey paths (one per line)"), "app/signup/**")
    const tiers = JSON.parse(view.getByTestId("json").textContent ?? "{}")
    expect(tiers.tier2.journeys).toEqual([
      { id: "signup", name: "Sign up", paths: ["app/signup/**"] },
    ])
    await user.click(within(journey).getByRole("button", { name: "Remove journey 1" }))
    expect(JSON.parse(view.getByTestId("json").textContent ?? "{}").tier2.journeys).toEqual([])
  })

  it("each tier's checks text is editable and reaches the value", async () => {
    const view = render(<Controlled initial={fx().policy.tiers} />)
    const user = userEvent.setup()
    const t3 = view.getByLabelText("Tier 3 checks") as HTMLTextAreaElement
    await user.clear(t3)
    await user.type(t3, "Smoke test only")
    expect(JSON.parse(view.getByTestId("json").textContent ?? "{}").tier3.checks).toBe(
      "Smoke test only",
    )
    expect(view.getByLabelText("Tier 1 checks")).toBeTruthy()
    expect(view.getByLabelText("Tier 2 checks")).toBeTruthy()
  })

  it("changes nothing it was not asked to: a path edit leaves the checks and journeys alone", async () => {
    const view = render(<Controlled initial={fx().policy.tiers} />)
    const user = userEvent.setup()
    await user.type(view.getByLabelText("Also gate these paths (one per line)"), "a/**")
    const tiers = JSON.parse(view.getByTestId("json").textContent ?? "{}")
    expect(tiers.tier1.checks).toBe(fx().policy.tiers.tier1.checks)
    expect(tiers.tier2).toEqual(fx().policy.tiers.tier2)
    expect(tiers.tier3).toEqual(fx().policy.tiers.tier3)
  })

  it("shows a violation at its own path, in text", () => {
    const { view } = setup({
      violations: [
        {
          path: "tiers.tier2.paths.0",
          rule: "path_in_lower_tier",
          message: "payments/** is Tier 1: <b>x</b>",
        },
      ],
    })
    expect(view.getByText("tiers.tier2.paths.0: payments/** is Tier 1: <b>x</b>")).toBeTruthy()
    expect(view.container.querySelector("b")).toBeNull()
  })

  it("passes the a11y check, with no inline style", async () => {
    const { view } = setup({
      value: {
        ...fx().policy.tiers,
        tier2: { ...fx().policy.tiers.tier2, journeys: [{ id: "a", name: "A", paths: [] }] },
      },
    })
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
