// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { ViolationList } from "./violation-list"

const v = (path: string, message: string) => ({ path, rule: "level_above_hard_ceiling", message })

describe("ViolationList", () => {
  it("renders nothing for no violations", () => {
    const view = render(<ViolationList violations={[]} />)
    expect(view.container.innerHTML).toBe("")
  })

  it("lists each violation as its path and hq's words, in text", async () => {
    const view = render(
      <ViolationList
        violations={[v("autonomy.sentry", "above the ceiling"), v("attempts.perDay", "too many")]}
      />,
    )
    const items = view.getAllByRole("listitem").map((li) => li.textContent)
    expect(items).toEqual(["autonomy.sentry: above the ceiling", "attempts.perDay: too many"])
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("renders markup as text, never as HTML, a link or an image", () => {
    const view = render(
      <ViolationList
        violations={[
          v("tiers.tier1.checks", '<b>x</b> [l](http://x) <img src=x onerror="alert(1)">'),
        ]}
      />,
    )
    expect(view.container.querySelector("b, a, img")).toBeNull()
    expect(view.getByRole("listitem").textContent).toContain("<b>x</b> [l](http://x) <img src=x")
  })

  it("is an error colour from the tokens, with no inline style and no alert role", () => {
    const view = render(<ViolationList violations={[v("a", "b")]} />)
    expect(view.container.querySelector("[style]")).toBeNull()
    expect(view.getByRole("list").className).toContain("text-destructive")
    expect(view.queryByRole("alert")).toBeNull()
  })

  it("long paths and messages wrap", () => {
    const view = render(<ViolationList violations={[v("x".repeat(300), "y".repeat(300))]} />)
    expect(view.getByRole("listitem").className).toContain("wrap-anywhere")
  })
})
