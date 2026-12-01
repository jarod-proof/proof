// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { HqError } from "../api/errors"
import { designFixture, designsFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { DesignReviewSection } from "./design-review-section"

describe("DesignReviewSection", () => {
  it("is a Design reviews section with the amber count and one card per waiting design", async () => {
    const view = await renderInRouter(
      <DesignReviewSection load={{ status: "ready", items: designsFixture() }} />,
    )
    const region = view.getByRole("region", { name: /Design reviews/ })
    const heading = within(region).getByRole("heading", { level: 2 })
    expect(heading.id).toBe("design-reviews")
    expect(heading.textContent).toBe("Design reviews2")
    expect(heading.querySelector("span")?.className).toContain("bg-solar")
    expect(within(region).getAllByRole("article")).toHaveLength(2)
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("says No design waits for you, with no count, when nothing waits", async () => {
    const view = await renderInRouter(<DesignReviewSection load={{ status: "ready", items: [] }} />)
    const region = view.getByRole("region", { name: "Design reviews" })
    expect(within(region).getByText("No design waits for you")).toBeTruthy()
    expect(region.querySelector("h2 span")).toBeNull()
    expect(within(region).queryAllByRole("article")).toEqual([])
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("shows loading and an error block with a retry, only inside its own section", async () => {
    const loading = await renderInRouter(<DesignReviewSection load={{ status: "loading" }} />)
    expect(
      within(loading.getByRole("region", { name: /Design reviews/ })).getByText(/Loading/),
    ).toBeTruthy()
    loading.unmount()
    const onRetry = vi.fn()
    const error = new HqError({ kind: "server", status: 500, message: "boom" })
    const failed = await renderInRouter(
      <DesignReviewSection load={{ status: "error", error, onRetry }} />,
    )
    const region = failed.getByRole("region", { name: /Design reviews/ })
    fireEvent.click(within(region).getByRole("button", { name: /Try again|Retry/ }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    await expectNoA11yViolations(failed.container.innerHTML)
  })

  it("never shows an Accept button", async () => {
    const view = await renderInRouter(
      <DesignReviewSection load={{ status: "ready", items: [designFixture()] }} />,
    )
    expect(view.queryByRole("button", { name: /accept/i })).toBeNull()
    expect(view.queryAllByRole("button")).toEqual([])
  })
})
