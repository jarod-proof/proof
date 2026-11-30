// @vitest-environment jsdom
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { EnforcementLabel, enforcementText } from "./enforcement-label"

describe("EnforcementLabel", () => {
  it("says Enforced for enforced and 'Recorded, not enforced' for recorded, as hq says", () => {
    expect(enforcementText("enforced")).toBe("Enforced")
    expect(enforcementText("recorded")).toBe("Recorded, not enforced")
    const view = render(
      <>
        <EnforcementLabel value="enforced" />
        <EnforcementLabel value="recorded" />
      </>,
    )
    expect(view.getByText("Enforced").getAttribute("data-enforcement")).toBe("enforced")
    expect(view.getByText("Recorded, not enforced").getAttribute("data-enforcement")).toBe(
      "recorded",
    )
  })

  it("carries its detail in the same text, and never claims more than the value says", () => {
    const view = render(<EnforcementLabel value="recorded" detail="no push relay yet" />)
    expect(view.getByText("Recorded, not enforced: no push relay yet")).toBeTruthy()
    expect(view.container.textContent).not.toMatch(/\benforced by hq\b/i)
  })
})
