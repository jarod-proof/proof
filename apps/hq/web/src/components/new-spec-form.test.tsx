// @vitest-environment jsdom
import { fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { renderInRouter } from "../test/render"
import { NewSpecForm, slugOf } from "./new-spec-form"

const noop = () => {}

describe("slugOf", () => {
  it("makes lower-case words joined by hyphens, at most 80 characters", () => {
    expect(slugOf("Saved filters!")).toBe("saved-filters")
    expect(slugOf("  Ünïcode & more  ")).toBe("n-code-more")
    expect(slugOf("a".repeat(120))).toHaveLength(80)
    expect(slugOf("!!!")).toBe("")
  })
})

describe("NewSpecForm", () => {
  it("refuses a title with no letters or digits", async () => {
    const onCreate = vi.fn()
    const view = await renderInRouter(
      <NewSpecForm
        defaultRepo="acme/web"
        creating={false}
        blocked={false}
        error={null}
        onCreate={onCreate}
        onCancel={noop}
      />,
    )
    fireEvent.change(view.getByLabelText("Title"), { target: { value: "!!!" } })
    fireEvent.click(view.getByRole("button", { name: "Create spec" }))
    expect(view.getByRole("alert").textContent).toMatch(/title/i)
    expect(onCreate).not.toHaveBeenCalled()
  })
})
