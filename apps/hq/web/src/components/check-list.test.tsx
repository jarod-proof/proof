// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { describe, expect, it } from "vitest"

import { renderInRouter } from "../test/render"
import { CheckList } from "./check-list"

describe("CheckList", () => {
  it("shows each check's text and its method label, and no status", async () => {
    const view = await renderInRouter(
      <CheckList
        checks={[
          { key: "a", text: "First", method: "e2e" },
          { key: "b", text: "Second", method: "metric", detail: "14 days" },
          { key: "c", text: "Third", method: "manual" },
          { key: "d", text: "Fourth", method: "reviewer" },
        ]}
      />,
    )
    const items = view.getAllByRole("listitem").map((li) => li.textContent)
    expect(items).toEqual([
      "Firste2e",
      "Secondverifier · goal metric · 14 days",
      "Thirdfounder check",
      "Fourthreviewer",
    ])
    expect(view.container.textContent).not.toMatch(/pass|fail/i)
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("renders a hostile check text as text", async () => {
    const view = await renderInRouter(
      <CheckList checks={[{ key: "a", text: "<img src=x onerror=alert(1)>", method: "e2e" }]} />,
    )
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getByText("<img src=x onerror=alert(1)>")).toBeTruthy()
  })
})
