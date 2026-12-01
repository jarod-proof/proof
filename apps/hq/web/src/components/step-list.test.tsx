// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { describe, expect, it } from "vitest"

import { renderInRouter } from "../test/render"
import { StepList } from "./step-list"

const step = (n: number, over: Record<string, unknown> = {}) => ({
  key: `s${n}`,
  text: `Step ${n}`,
  role: "builder" as const,
  item: null,
  ...over,
})

describe("StepList", () => {
  it("numbers the steps and shows the owner role, with the detail after a dot", async () => {
    const view = await renderInRouter(
      <StepList steps={[step(1), step(2, { role: "verifier", detail: "after 14 days" })]} />,
    )
    expect(view.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "1Step 1builder",
      "2Step 2verifier · after 14 days",
    ])
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("links a step that became an item to its work page, by display id", async () => {
    const view = await renderInRouter(
      <StepList
        steps={[step(1, { item: { id: "i-1", displayId: "FAC-12", state: "triage" } }), step(2)]}
      />,
    )
    const link = view.getByRole("link", { name: "FAC-12" })
    expect(link.getAttribute("href")).toBe("/app/work/FAC-12")
    expect(link.className).toContain("min-h-touch")
    expect(view.getAllByRole("link")).toHaveLength(1)
  })

  it("renders hostile step text as text", async () => {
    const view = await renderInRouter(
      <StepList
        steps={[step(1, { text: "<script>alert(1)</script> [x](https://evil.example)" })]}
      />,
    )
    expect(view.container.querySelector("script")).toBeNull()
    expect(view.container.querySelector("a")).toBeNull()
  })
})
