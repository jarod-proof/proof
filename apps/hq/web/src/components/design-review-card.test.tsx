// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { commentFixture, designFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { DesignReviewCard } from "./design-review-card"

const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script> [a](javascript:alert(3))'

describe("DesignReviewCard", () => {
  it("names the design and its newest version, counts what the agent addressed and links to that version", async () => {
    const design = designFixture()
    const view = await renderInRouter(<DesignReviewCard design={design} />)
    const card = view.getByRole("article")
    expect(within(card).getByText("onboarding-checklist · design review")).toBeTruthy()
    expect(
      within(card).getByRole("heading", { name: "Onboarding checklist, v3 is ready" }),
    ).toBeTruthy()
    expect(card.textContent).toContain("4 comments addressed, 1 waiting for you.")
    const link = within(card).getByRole("link", { name: "Open design" })
    expect(link.getAttribute("href")).toBe("/app/designs/onboarding-checklist?v=3")
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("has no Accept button, no Later and no other button: accepting happens on the design page", async () => {
    const view = await renderInRouter(<DesignReviewCard design={designFixture()} />)
    expect(view.queryAllByRole("button")).toEqual([])
    expect(view.queryByText(/accept/i)).toBeNull()
    expect(view.queryByText("Later")).toBeNull()
  })

  it("counts only the comments resolved in this version, and says 1 comment for one", async () => {
    const base = designFixture()
    const design = designFixture({
      comments: [
        commentFixture({ resolvedInVersion: 2 }),
        commentFixture({ id: "c-2", number: 2, resolvedInVersion: 3 }),
        commentFixture({ id: "c-3", number: 3, state: "open", resolvedInVersion: null }),
      ],
      versions: base.versions,
    })
    const view = await renderInRouter(<DesignReviewCard design={design} />)
    expect(view.getByRole("article").textContent).toContain(
      "1 comment addressed, 0 waiting for you.",
    )
  })

  it("renders a hostile name as text, never as markup", async () => {
    const view = await renderInRouter(
      <DesignReviewCard design={designFixture({ name: HOSTILE })} />,
    )
    const card = view.getByRole("article")
    expect(within(card).getByRole("heading").textContent).toBe(`${HOSTILE}, v3 is ready`)
    expect(card.querySelector("img, script, a[href^='javascript']")).toBeNull()
    expect(card.querySelectorAll("a")).toHaveLength(1)
    expect(card.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
