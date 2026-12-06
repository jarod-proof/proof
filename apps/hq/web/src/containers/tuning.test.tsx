// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createFakeHq, type FakeHq, urlOf } from "../test/fake-hq"
import { emptyTuningFixture, tuningWorldFixture } from "../test/fixtures"
import { renderApp } from "../test/render"

// Replay and the policy check are POSTs that write nothing.
const READS = ["/v1/tuning/replay", "/v1/autonomy/policy/validation"]
const writes = (hq: FakeHq) => hq.sent.filter((s) => s.method !== "GET" && !READS.includes(s.path))
const reads = (hq: FakeHq, path: string) =>
  hq.sent.filter((s) => s.method === "GET" && s.path === path)

async function tuning(hq: FakeHq = createFakeHq(tuningWorldFixture())) {
  const app = await renderApp({ path: "/app/tuning", hq })
  await app.findByRole("heading", { level: 1, name: "Tuning" })
  await app.findByRole("heading", { level: 2, name: "Running experiments" })
  return app
}

const proposalCard = (app: Awaited<ReturnType<typeof tuning>>, title: string) =>
  app.getByText(title).closest("li") as HTMLElement

/** Every GET of get_tuning (or only the first, with `once`) answers this instead. */
function answer(hq: FakeHq, response: () => Response, once = false): void {
  const real = hq.fetch
  let used = false
  hq.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const isRead = (init?.method ?? "GET").toUpperCase() === "GET" && urlOf(input) === "/v1/tuning"
    if (isRead && !(once && used)) {
      used = true
      return Promise.resolve(response())
    }
    return real(input, init)
  }) as typeof fetch
}

const jsonReply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

describe("the Tuning container", () => {
  it("reads get_tuning and the policy once and writes nothing on load", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    expect(reads(hq, "/v1/tuning")).toHaveLength(1)
    expect(writes(hq)).toEqual([])
    expect(app.getByText("9 of 15 items")).toBeTruthy()
    expect(app.getByRole("link", { name: "Tuning" }).getAttribute("aria-current")).toBe("page")
  })

  it("shows a loading block while the read is on its way, then the screen", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const real = hq.fetch
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (urlOf(input) === "/v1/tuning") await gate
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/tuning", hq })
    expect(await app.findByText("Loading the tuning screen")).toBeTruthy()
    expect(app.getByRole("heading", { level: 1, name: "Tuning" })).toBeTruthy()
    release()
    await app.findByRole("heading", { level: 2, name: "Running experiments" })
  })

  it("an empty hq says 'No experiments yet'", async () => {
    const app = await tuning(createFakeHq({ tuning: emptyTuningFixture() }))
    expect(app.getByText("No experiments yet")).toBeTruthy()
  })

  it("a failed read shows an error block with Retry, and the header stays", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    answer(
      hq,
      () =>
        jsonReply(
          429,
          { error: { code: "RATE_LIMITED", message: "slow down" } },
          { "retry-after": "7" },
        ),
      true,
    )
    const app = await renderApp({ path: "/app/tuning", hq })
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toContain("Too many attempts")
    expect(app.getByRole("heading", { level: 1, name: "Tuning" })).toBeTruthy()
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }))
    await app.findByRole("heading", { level: 2, name: "Running experiments" })
  })

  it("hq's 503 refusal goes through the gate: its panel, no tuning read, no controls", async () => {
    const hq = createFakeHq({ caller: "refused" })
    const app = await renderApp({ path: "/app/tuning", hq })
    expect(await app.findByText("hq refused to start")).toBeTruthy()
    expect(app.queryByRole("button", { name: "New experiment" })).toBeNull()
    expect(reads(hq, "/v1/tuning")).toEqual([])
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("a non-founder gets the gate's explanation, no tuning read and no controls", async () => {
    const hq = createFakeHq({ caller: "non-founder" })
    const app = await renderApp({ path: "/app/tuning", hq })
    expect(await app.findByText(/Founders only/)).toBeTruthy()
    expect(app.queryByRole("button", { name: "Decline" })).toBeNull()
    expect(app.queryByRole("button", { name: "New experiment" })).toBeNull()
    expect(reads(hq, "/v1/tuning")).toEqual([])
    expect(writes(hq)).toEqual([])
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("only the latest write's error is shown: a failed Decline, then a CONFLICT on Create", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    const title = "Allow 2 attempts per item instead of 3"
    hq.state.nextError = {
      status: 409,
      body: { error: { code: "CONFLICT", message: "The proposal was declined elsewhere" } },
    }
    await app.user.click(within(proposalCard(app, title)).getByRole("button", { name: "Decline" }))
    expect((await app.findByRole("alert")).textContent).toContain("declined elsewhere")
    await app.user.click(app.getByRole("button", { name: "New experiment" }))
    await app.user.type(app.getByLabelText("Title"), "Fewer a day again")
    await app.user.type(app.getByLabelText("Hypothesis"), "Ten a day")
    await app.user.selectOptions(app.getByLabelText("Setting"), "attempts.perDay")
    await app.user.clear(app.getByLabelText("New value"))
    await app.user.type(app.getByLabelText("New value"), "10")
    await app.user.click(app.getByLabelText("Change failure rate"))
    await app.user.click(app.getByRole("button", { name: "Create experiment" }))
    await app.findByText(/attempts\.perDay.*(held|already|running)/i)
    expect(document.body.textContent).not.toContain("declined elsewhere")
  })

  it("a refusal 'already decided' does not sit beside the success of the next write", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    const title = "Allow 2 attempts per item instead of 3"
    hq.state.nextError = {
      status: 409,
      body: { error: { code: "CONFLICT", message: "Already decided" } },
    }
    await app.user.click(within(proposalCard(app, title)).getByRole("button", { name: "Decline" }))
    expect((await app.findByRole("alert")).textContent).toContain("Already decided")
    await app.user.click(app.getByRole("button", { name: "Revert" }))
    await app.findByText(/Experiment #1 reverted/)
    expect(app.queryByText(/Already decided/)).toBeNull()
  })

  it("a failed policy read says so with a Retry, and the screen stays", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const real = hq.fetch
    let fails = true
    hq.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      fails && urlOf(input) === "/v1/autonomy/policy"
        ? Promise.resolve(jsonReply(400, { error: { code: "BAD_REQUEST", message: "no policy" } }))
        : real(input, init)) as typeof fetch
    const app = await tuning(hq)
    await app.user.click(app.getByRole("button", { name: "New experiment" }))
    const form = await app.findByText("Request not accepted")
    expect(app.queryByText("Loading the policy")).toBeNull()
    fails = false
    await app.user.click(
      within(form.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "Retry" }),
    )
    await app.findByRole("form", { name: "New experiment" })
  })

  it("has no a11y violations while loading and on a failed read", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    answer(hq, () => jsonReply(400, { error: { code: "BAD_REQUEST", message: "nope" } }))
    const app = await renderApp({ path: "/app/tuning", hq })
    await app.findByRole("alert")
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("a founder who lost the role mid-session gets hq's refusal and the card stays", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    const title = "Allow 2 attempts per item instead of 3"
    hq.state.caller = "non-founder"
    await app.user.click(within(proposalCard(app, title)).getByRole("button", { name: "Decline" }))
    expect((await app.findByRole("alert")).textContent).toContain(
      "This brain is for the organization's founders",
    )
    expect(app.getByText(title)).toBeTruthy()
    expect(writes(hq)).toHaveLength(1)
  })

  it("Decline is one POST and the card leaves on success, returns on error (success)", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    const title = "Allow 2 attempts per item instead of 3"
    await app.user.click(within(proposalCard(app, title)).getByRole("button", { name: "Decline" }))
    await app.findByText("Declined.")
    expect(app.queryByText(title)).toBeNull()
    expect(writes(hq).map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "POST",
        "/v1/tuning/proposals/proposal-exp-1/decision",
        { proposalId: "proposal-exp-1", decision: "decline" },
      ],
    ])
    // every Tuning read comes again after a write
    expect(reads(hq, "/v1/tuning").length).toBeGreaterThan(1)
    expect(reads(hq, "/v1/factory/status").length).toBeGreaterThan(0)
  })

  it("Decline is one POST and the card leaves on success, returns on error (error)", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    const title = "Allow 2 attempts per item instead of 3"
    hq.state.nextError = {
      status: 500,
      body: { error: { code: "INTERNAL", message: "Internal error" } },
    }
    await app.user.click(within(proposalCard(app, title)).getByRole("button", { name: "Decline" }))
    expect((await app.findByRole("alert")).textContent).toContain("hq had a problem")
    expect(app.getByText(title)).toBeTruthy()
    expect(writes(hq)).toHaveLength(1)
  })

  it("replays a proposal (a read), then Start experiment is one POST and the experiment runs", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    const title = "Allow 2 attempts per item instead of 3"
    const card = () => proposalCard(app, title)
    await app.user.click(within(card()).getByRole("button", { name: "Replay on past incidents" }))
    await within(card()).findByRole("region", { name: "Replay on past incidents" })
    expect(writes(hq)).toEqual([])
    await app.user.click(within(card()).getByRole("button", { name: "Start experiment" }))
    await app.findByText("Experiment started.")
    expect(app.queryByText(title, { selector: "h3" })).not.toBeNull()
    expect(writes(hq)).toHaveLength(1)
    expect(writes(hq)[0]?.path).toBe("/v1/tuning/proposals/proposal-exp-1/decision")
    const running = app.getByRole("region", { name: "Running experiments" })
    expect(within(running).getAllByRole("article")).toHaveLength(2)
    expect(hq.state.autonomy.policy.attempts.perItem).toBe(2)
  })

  it("creates a narrowing experiment from the form: one POST, validated first, the card appears", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    await app.user.click(app.getByRole("button", { name: "New experiment" }))
    await app.user.type(app.getByLabelText("Title"), "Fewer attempts per item")
    await app.user.type(app.getByLabelText("Hypothesis"), "Two attempts lose nothing")
    await app.user.selectOptions(app.getByLabelText("Setting"), "attempts.perItem")
    await app.user.clear(app.getByLabelText("New value"))
    await app.user.type(app.getByLabelText("New value"), "2")
    await app.user.click(app.getByLabelText("Change failure rate"))
    await app.user.click(app.getByRole("button", { name: "Create experiment" }))
    await app.findByText(/Experiment #2 started/)
    expect(writes(hq).map((s) => s.path)).toEqual(["/v1/experiments"])
    expect(hq.sent.some((s) => s.path === "/v1/autonomy/policy/validation")).toBe(true)
    expect(app.getByText("Fewer attempts per item")).toBeTruthy()
    expect(hq.state.autonomy.policy.attempts.perItem).toBe(2)
  })

  it("Create experiment on a CONFLICT shows the server's message", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    await app.user.click(app.getByRole("button", { name: "New experiment" }))
    await app.user.type(app.getByLabelText("Title"), "Fewer a day again")
    await app.user.type(app.getByLabelText("Hypothesis"), "Ten a day")
    await app.user.selectOptions(app.getByLabelText("Setting"), "attempts.perDay")
    await app.user.clear(app.getByLabelText("New value"))
    await app.user.type(app.getByLabelText("New value"), "10")
    await app.user.click(app.getByLabelText("Change failure rate"))
    await app.user.click(app.getByRole("button", { name: "Create experiment" }))
    const message = await app.findByText(/attempts\.perDay/, {
      selector: "[role=alert] *, [role=alert]",
    })
    expect(message.textContent).toMatch(/held|already|running/i)
    expect(hq.state.tuning.experiments).toHaveLength(1)
  })

  it("Revert on a running experiment is one POST, and the policy value is back", async () => {
    const hq = createFakeHq(tuningWorldFixture())
    const app = await tuning(hq)
    await app.user.click(app.getByRole("button", { name: "Revert" }))
    await app.findByText(/Experiment #1 reverted/)
    expect(writes(hq).map((s) => s.path)).toEqual(["/v1/experiments/exp-1/decision"])
    expect(hq.state.autonomy.policy.attempts.perDay).toBe(40)
  })

  it("has no a11y violations", async () => {
    const app = await tuning()
    await expectNoA11yViolations(app.container.innerHTML)
  })
})
