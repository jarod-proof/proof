// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { act, fireEvent, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createFakeHq } from "../test/fake-hq"
import { autonomyPolicyFixture } from "../test/fixtures"
import { renderApp } from "../test/render"

type App = Awaited<ReturnType<typeof renderApp>>

const PAUSE = "/v1/autonomy/pause"
const RESUME = "/v1/autonomy/resume"
const posts = (hq: ReturnType<typeof createFakeHq>) => hq.sent.filter((s) => s.method === "POST")
const sentTo = (hq: ReturnType<typeof createFakeHq>, path: string) =>
  hq.sent.filter((s) => s.path === path)

/** The Work screen hosts the control: ready when the header shows the pill and a button. */
async function work(hq = createFakeHq()): Promise<App> {
  const app = await renderApp({ path: "/app/work", hq })
  await app.findByRole("heading", { level: 1, name: "Work" })
  await app.findByRole("button", { name: /Pause all agents|Resume agents/ })
  return app
}

describe("the pause switch on the Work header", () => {
  it("Pause asks for confirmation and sends exactly one POST /v1/autonomy/pause", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    expect(sentTo(hq, PAUSE)).toHaveLength(0)
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    await app.findByRole("button", { name: "Resume agents" })
    expect(sentTo(hq, PAUSE)).toHaveLength(1)
    expect(sentTo(hq, PAUSE)[0]).toMatchObject({ method: "POST", credentials: "same-origin" })
    expect(posts(hq)).toHaveLength(1)
    expect(hq.state.autonomy.pause.paused).toBe(true)
  })

  it("two quick clicks send one request", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    const confirm = app.getByRole("button", { name: "Pause now" })
    // Both clicks land before React has re-rendered (and disabled the button): only the
    // synchronous one-write lock stands between them and two POSTs.
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    await app.findByRole("button", { name: "Resume agents" })
    expect(sentTo(hq, PAUSE)).toHaveLength(1)
  })

  it("paused shows Resume agents, the Paused pill, 'Paused ... by a founder' and the sidebar line", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    expect(app.queryByText("Agents paused")).toBeNull()
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    await app.user.type(app.getByLabelText("Note (optional)"), "Stand down")
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    await app.findByRole("button", { name: "Resume agents" })
    expect(sentTo(hq, PAUSE)[0]?.body).toEqual({ note: "Stand down" })
    expect(app.getByText(/^Paused .* by a founder$/)).toBeTruthy()
    expect(app.getByText("Stand down")).toBeTruthy()
    expect(app.getByText("Paused", { selector: "span, output" })).toBeTruthy()
    expect(app.queryByText("Autopilot off")).toBeNull()
    expect(await app.findByText("Agents paused")).toBeTruthy()
    expect(app.queryByRole("button", { name: "Pause all agents" })).toBeNull()
  })

  it("Resume sends one POST /v1/autonomy/resume and the control returns to running", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    await app.user.click(await app.findByRole("button", { name: "Resume agents" }))
    await app.findByRole("button", { name: "Pause all agents" })
    expect(sentTo(hq, RESUME)).toHaveLength(1)
    expect(sentTo(hq, PAUSE)).toHaveLength(1)
    expect(hq.state.autonomy.pause.paused).toBe(false)
    expect(app.queryByText("Agents paused")).toBeNull()
    expect(app.getByText("Autopilot off")).toBeTruthy()
  })

  it("a 403 shows the server's message and leaves the state", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    hq.state.nextError = {
      status: 403,
      body: { error: { code: "FORBIDDEN", message: "Only a signed-in founder can pause agents." } },
    }
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    expect((await app.findByRole("alert")).textContent).toBe(
      "Only a signed-in founder can pause agents.",
    )
    // the state is as it was: still running, the question still open, nothing resent
    expect(app.queryByRole("button", { name: "Resume agents" })).toBeNull()
    expect(app.getByRole("button", { name: "Pause now" })).toBeTruthy()
    expect(hq.state.autonomy.pause.paused).toBe(false)
    expect(sentTo(hq, PAUSE)).toHaveLength(1)
  })

  it("a failed pause is never retried: a 500 leaves one POST and the control as it was", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    hq.state.nextError = { status: 500, body: { error: { code: "INTERNAL", message: "boom" } } }
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    await within(app.container).findByRole("alert")
    expect(sentTo(hq, PAUSE)).toHaveLength(1)
    expect(app.queryByRole("button", { name: "Resume agents" })).toBeNull()
    expect(app.getByRole("button", { name: "Pause now" })).toBeTruthy()
  })

  // (nor on visibility or online events)
  it("no write on load, focus or retry", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    fireEvent.focus(window)
    fireEvent(document, new Event("visibilitychange"))
    fireEvent(window, new Event("online"))
    await app.queryClient.invalidateQueries({ queryKey: ["autonomy"] })
    await app.queryClient.invalidateQueries({ queryKey: ["factory-status"] })
    expect(posts(hq)).toEqual([])
    expect(hq.sent.every((s) => s.method === "GET")).toBe(true)
    expect(sentTo(hq, "/v1/autonomy/policy").length).toBeGreaterThanOrEqual(1)
  })

  it("the pill and the control follow get_autonomy_policy: an answer that says paused shows Resume", async () => {
    const hq = createFakeHq({
      autonomy: autonomyPolicyFixture({
        pause: {
          paused: true,
          since: "2026-11-17T11:00:00.000Z",
          by: "user-1",
          note: null,
        },
      }),
    })
    const app = await work(hq)
    expect(app.getByRole("button", { name: "Resume agents" })).toBeTruthy()
    expect(app.getByText("Paused 1h ago by a founder")).toBeTruthy()
  })

  it("when hq cannot read the policy the board still loads, the pill never says on, and the kill switch still works from the status", async () => {
    const hq = createFakeHq()
    const real = hq.fetch
    hq.fetch = (async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost:3100",
      )
      if (url.pathname === "/v1/autonomy/policy") {
        return new Response(
          JSON.stringify({ error: { code: "INTERNAL", message: "stored policy unreadable" } }),
          { status: 500, headers: { "content-type": "application/json" } },
        )
      }
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/work", hq })
    await app.findByRole("heading", { level: 1, name: "Work" })
    await app.findByText("Autopilot not reported")
    expect(app.container.textContent).not.toMatch(/Autopilot on/i)
    // the status carries the pause, so the switch is there without a readable policy
    await app.user.click(await app.findByRole("button", { name: "Pause all agents" }))
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    await app.findByRole("button", { name: "Resume agents" })
    expect(sentTo(hq, PAUSE)).toHaveLength(1)
    expect(hq.state.autonomy.pause.paused).toBe(true)
  })

  it("while hq has not said whether agents are paused there is no button to press", async () => {
    const hq = createFakeHq()
    const real = hq.fetch
    hq.fetch = (async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost:3100",
      )
      if (url.pathname === "/v1/autonomy/policy" || url.pathname === "/v1/factory/status") {
        return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "down" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      }
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/work", hq })
    await app.findByRole("heading", { level: 1, name: "Work" })
    await app.findByText("Autopilot not reported")
    expect(app.queryByRole("button", { name: /Pause all agents|Resume agents/ })).toBeNull()
    expect(posts(hq)).toEqual([])
  })

  it("renders no inline style and no accessibility violations, running and paused", async () => {
    const hq = createFakeHq()
    const app = await work(hq)
    expect(document.querySelector("[style]")).toBeNull()
    const running = app.container.innerHTML
    await app.user.click(app.getByRole("button", { name: "Pause all agents" }))
    await app.user.click(app.getByRole("button", { name: "Pause now" }))
    await app.findByRole("button", { name: "Resume agents" })
    expect(document.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(running)
    await expectNoA11yViolations(app.container.innerHTML)
  })
})
