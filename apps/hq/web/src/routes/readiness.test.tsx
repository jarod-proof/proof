// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createFakeHq } from "../test/fake-hq"
import { renderApp } from "../test/render"

describe("the readiness route", () => {
  it("/app/readiness is the Readiness screen, not a placeholder, and the nav marks it", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: "/app/readiness", hq })
    expect(await app.findByRole("heading", { level: 1, name: "Readiness" })).toBeTruthy()
    expect(await app.findByRole("heading", { name: "Can reproduce" })).toBeTruthy()
    expect(app.queryByText("Coming next")).toBeNull()
    const nav = await app.findByRole("navigation", { name: "Primary" })
    const link = within(nav).getByRole("link", { name: /Readiness/ })
    expect(link.getAttribute("aria-current")).toBe("page")
    expect(link.getAttribute("href")).toBe("/app/readiness")
    expect(app.queryByText("Page not found")).toBeNull()
    // it reads readiness, and writes nothing
    expect(hq.sent.some((s) => s.path.startsWith("/v1/readiness"))).toBe(true)
    expect(hq.sent.every((s) => s.method === "GET")).toBe(true)
    await expectNoA11yViolations(app.container.innerHTML)
  })
})
