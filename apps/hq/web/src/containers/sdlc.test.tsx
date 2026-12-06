// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createFakeHq, type FakeHq, urlOf } from "../test/fake-hq"
import { emptySdlcFixture, sdlcFixture, sdlcWithTiles } from "../test/fixtures"
import { renderApp } from "../test/render"

const SDLC = "/v1/sdlc"
const reads = (hq: FakeHq) => hq.sent.filter((s) => s.path === SDLC)

/** A hq whose first get_sdlc read is refused with a 429, everything else as the fake answers. */
function failingOnce(hq: FakeHq): FakeHq {
  let failing = true
  return {
    ...hq,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      if (failing && urlOf(input).startsWith(SDLC)) {
        failing = false
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "slow down" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "7" },
          }),
        )
      }
      return hq.fetch(input, init)
    }) as typeof fetch,
  }
}

async function sdlc(path = "/app/sdlc", hq: FakeHq = createFakeHq()) {
  const app = await renderApp({ path, hq })
  await app.findByRole("heading", { level: 1, name: "SDLC" })
  // The header shows while the read is on its way: wait for the tiles.
  await app.findByText("Change failure rate")
  return app
}

describe("the SDLC screen", () => {
  it("reads get_sdlc for 7d by default and shows the seven day view", async () => {
    const hq = createFakeHq()
    const app = await sdlc("/app/sdlc", hq)
    expect(reads(hq).map((s) => s.search)).toEqual(["?range=7d"])
    expect(app.getByText("Last 7 days")).toBeTruthy()
    const nav = app.getByRole("navigation", { name: "Range" })
    expect(
      within(nav)
        .getAllByRole("link")
        .map((l) => l.getAttribute("aria-current")),
    ).toEqual([null, "page", null])
  })

  it("the sidebar has an SDLC entry that opens the screen and is current there", async () => {
    const app = await sdlc()
    const link = within(app.getByRole("navigation", { name: "Primary" })).getByRole("link", {
      name: "SDLC",
    })
    expect(link.getAttribute("href")).toBe("/app/sdlc")
    expect(link.getAttribute("aria-current")).toBe("page")
  })

  it("the range query string picks the range and an unknown one falls back to 7d", async () => {
    const hq = createFakeHq()
    const app = await sdlc("/app/sdlc?range=24h", hq)
    expect(app.getByText("Last 24 hours")).toBeTruthy()
    expect(reads(hq).map((s) => s.search)).toEqual(["?range=24h"])
    const other = createFakeHq()
    const second = await sdlc("/app/sdlc?range=1y", other)
    expect(second.getByText("Last 7 days")).toBeTruthy()
    expect(reads(other).map((s) => s.search)).toEqual(["?range=7d"])
  })

  it("choosing 30 d changes the URL and refetches", async () => {
    const hq = createFakeHq()
    const app = await sdlc("/app/sdlc", hq)
    const nav = app.getByRole("navigation", { name: "Range" })
    await app.user.click(within(nav).getByRole("link", { name: "30 d" }))
    expect(await app.findByText("Last 30 days")).toBeTruthy()
    expect(app.router.state.location.search).toEqual({ range: "30d" })
    expect(app.router.state.location.pathname).toBe("/sdlc")
    expect(reads(hq).map((s) => s.search)).toEqual(["?range=7d", "?range=30d"])
    const links = within(app.getByRole("navigation", { name: "Range" })).getAllByRole("link")
    expect(links.map((l) => l.getAttribute("aria-current"))).toEqual([null, null, "page"])
    expect(hq.sent.filter((s) => s.method !== "GET")).toEqual([])
  })

  it("shows what the fake says, per range", async () => {
    const hq = createFakeHq()
    hq.state.sdlc["30d"] = sdlcWithTiles(sdlcFixture("30d"), {
      itemsResolved: { state: "value", value: 31, n: 31, lowSample: false },
    })
    const app = await sdlc("/app/sdlc?range=30d", hq)
    expect(app.getByText("31")).toBeTruthy()
  })

  it("an empty range says No data in range on the tiles, with no write sent", async () => {
    const hq = createFakeHq()
    hq.state.sdlc["7d"] = emptySdlcFixture("7d")
    const app = await sdlc("/app/sdlc", hq)
    expect(app.getAllByText("No data in range").length).toBeGreaterThanOrEqual(10)
    expect(hq.sent.filter((s) => s.method !== "GET")).toEqual([])
  })

  it("while the read is pending it says Loading and the range can still be chosen", async () => {
    const hq = createFakeHq()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow: FakeHq = {
      ...hq,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (urlOf(input).startsWith(SDLC)) await gate
        return hq.fetch(input, init)
      }) as typeof fetch,
    }
    const app = await renderApp({ path: "/app/sdlc", hq: slow })
    expect(await app.findByText("Loading the SDLC metrics")).toBeTruthy()
    expect(app.getByRole("heading", { level: 1, name: "SDLC" })).toBeTruthy()
    const links = within(app.getByRole("navigation", { name: "Range" })).getAllByRole("link")
    expect(links.map((l) => l.textContent)).toEqual(["24 h", "7 d", "30 d"])
    expect(app.queryByText("Change failure rate")).toBeNull()
    release()
    expect(await app.findByText("Change failure rate")).toBeTruthy()
    expect(app.queryByText("Loading the SDLC metrics")).toBeNull()
  })

  it("loading, then an error with Retry that reads again", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: "/app/sdlc", hq: failingOnce(hq) })
    expect(await app.findByRole("alert")).toBeTruthy()
    expect(app.getByText("Too many attempts")).toBeTruthy()
    // The range can still be chosen while the read failed.
    expect(app.getByRole("navigation", { name: "Range" })).toBeTruthy()
    await app.user.click(app.getByRole("button", { name: "Retry" }))
    expect(await app.findByText("Change failure rate")).toBeTruthy()
    expect(reads(hq)).toHaveLength(1)
  })

  it("a non-founder gets the gate's explanation and no sdlc read", async () => {
    const hq = createFakeHq({ caller: "non-founder" })
    const app = await renderApp({ path: "/app/sdlc", hq })
    expect(await app.findByText(/Founders only/)).toBeTruthy()
    expect(reads(hq)).toEqual([])
  })

  it("a refused hq shows the refusal panel, not the screen", async () => {
    const app = await renderApp({ path: "/app/sdlc", hq: createFakeHq({ caller: "refused" }) })
    expect(await app.findByText("hq refused to start")).toBeTruthy()
    expect(app.queryByRole("heading", { level: 1, name: "SDLC" })).toBeNull()
  })

  it("has no a11y violations inside the shell", async () => {
    const app = await sdlc()
    await expectNoA11yViolations(app.container.innerHTML)
  })
})
