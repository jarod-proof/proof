// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { sdlcTileFixture } from "../test/fixtures"
import { MetricTile } from "./metric-tile"

const guardrail = (state: "within" | "watch" | "breached" | "no_data", limit = 10) => ({
  state,
  kind: "guardrail" as const,
  direction: "max" as const,
  limit,
})

describe("MetricTile", () => {
  it("a value tile shows its label, value with unit, status line and note", () => {
    const tile = sdlcTileFixture("changeFailRate", {
      state: "value",
      value: 4,
      unit: "percent",
      n: 9,
      lowSample: false,
      trend: "better",
      guardrail: guardrail("within"),
      note: "1 of 9 merges failed",
    })
    const view = render(<MetricTile tile={tile} />)
    expect(view.getByText("Change failure rate")).toBeTruthy()
    expect(view.getByText("4%")).toBeTruthy()
    expect(view.getByText("Within, under 10%")).toBeTruthy()
    expect(view.getByText("1 of 9 merges failed")).toBeTruthy()
  })

  it("a not_connected tile says Not connected and shows no number", () => {
    const tile = sdlcTileFixture("deployFrequency", {
      state: "not_connected",
      value: null,
      n: null,
      trend: null,
      guardrail: null,
    })
    const view = render(<MetricTile tile={tile} />)
    expect(view.getAllByText("Not connected")).toHaveLength(1)
    expect(view.container.textContent).not.toMatch(/\d/)
  })

  it("a no_data tile says No data in range and never 0%", () => {
    const tile = sdlcTileFixture("changeFailRate", {
      state: "no_data",
      value: null,
      n: 0,
      trend: null,
      previous: null,
      guardrail: guardrail("no_data"),
    })
    const view = render(<MetricTile tile={tile} />)
    expect(view.getByText("No data in range")).toBeTruthy()
    expect(view.container.textContent).not.toContain("0%")
  })

  it("a lowSample tile says low sample and its n", () => {
    const tile = sdlcTileFixture("triagePrecision", {
      state: "value",
      value: 50,
      n: 3,
      lowSample: true,
      guardrail: null,
      trend: null,
      note: "2 of 4 decided",
    })
    const view = render(<MetricTile tile={tile} />)
    expect(view.container.textContent).toMatch(/low sample/i)
    expect(view.container.textContent).toContain("n=3")
    expect(view.getByText("2 of 4 decided")).toBeTruthy()
  })

  it("a breached guardrail reads Breached, under 10%, in the bad tone; 10.0 is not within", () => {
    const tile = sdlcTileFixture("changeFailRate", {
      state: "value",
      value: 10,
      n: 8,
      lowSample: false,
      guardrail: guardrail("breached"),
    })
    const view = render(<MetricTile tile={tile} />)
    expect(view.getByText("Breached, under 10%")).toBeTruthy()
    expect(view.queryByText(/^Within/)).toBeNull()
    expect(view.getByText("10%").className).toContain("text-destructive")
  })

  it("a watched target takes the attention tone and a within guardrail the ok tone", () => {
    const watch = render(
      <MetricTile
        tile={sdlcTileFixture("failedRecovery", {
          state: "value",
          value: 18,
          lowSample: false,
          trend: null,
          guardrail: { state: "watch", kind: "target", direction: "max", limit: 15 },
        })}
      />,
    )
    expect(watch.getByText("Watch, target 15 min")).toBeTruthy()
    expect(watch.getByText("18 min").className).toContain("text-solar")
    const ok = render(
      <MetricTile
        tile={sdlcTileFixture("reworkRate", {
          state: "value",
          value: 2,
          lowSample: false,
          guardrail: guardrail("within"),
        })}
      />,
    )
    expect(ok.getByText("2%").className).toContain("text-success")
  })

  it("has no a11y violations in any state", async () => {
    const states = [
      sdlcTileFixture("deployFrequency", { state: "not_connected", value: null, guardrail: null }),
      sdlcTileFixture("changeFailRate", { state: "no_data", value: null, guardrail: null }),
      sdlcTileFixture("changeFailRate", {
        state: "value",
        value: 12,
        guardrail: guardrail("breached"),
      }),
    ]
    for (const tile of states) {
      const view = render(<MetricTile tile={tile} />)
      await expectNoA11yViolations(view.container.innerHTML)
      view.unmount()
    }
  })
})
