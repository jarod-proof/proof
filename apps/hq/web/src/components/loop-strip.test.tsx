// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { LoopStrip } from "./loop-strip"

describe("LoopStrip", () => {
  it("shows the four steps of the loop, numbered, each with its text", () => {
    const view = render(<LoopStrip />)
    const items = view.getAllByRole("listitem")
    expect(items.map((i) => i.textContent)).toEqual([
      "01MeasureThe event log feeds every metric, so nothing is counted twice.",
      "02ProposeA tuner agent reads trends and drafts one change with its evidence.",
      "03TestReplay past incidents first, then a live trial on one signal class.",
      "04Keep or revertGuardrails decide, not enthusiasm. A tripped guardrail reverts on its own.",
    ])
  })

  it("has no a11y violations and no inline style", async () => {
    const view = render(<LoopStrip />)
    expect(view.container.innerHTML).not.toMatch(/\sstyle=/)
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
