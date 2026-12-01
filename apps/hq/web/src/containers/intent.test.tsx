// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, waitFor, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createFakeHq, type FakeHq } from "../test/fake-hq"
import { goalFixture, goalsFixture, INTENT_IDS, specFixture, specsFixture } from "../test/fixtures"
import {
  goalWithTwoSpecs,
  HOSTILE,
  hostileFixtures,
  secondSpecFixture,
} from "../test/intent-fixtures"
import { renderApp } from "../test/render"

type App = Awaited<ReturnType<typeof renderApp>>

const SPEC_PATH = "/app/intent/onboarding-checklist"
const posts = (hq: FakeHq) => hq.sent.filter((s) => s.method !== "GET")
const reads = (hq: FakeHq, path: string) =>
  hq.sent.filter((s) => s.method === "GET" && s.path === path)

const specPane = async (app: App) => app.findByRole("region", { name: /^Spec: / })
const goalCard = async (app: App, name: string) =>
  within(await app.findByRole("region", { name: "Goals" })).getByRole("article", { name })
const ready = (app: App) => app.findByRole("heading", { level: 1, name: "Intent" })

/** Hold every GET of `prefix` until `release()`. */
function holdGets(hq: FakeHq, prefix: string): () => void {
  const real = hq.fetch
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if ((init?.method ?? "GET").toUpperCase() === "GET" && url.startsWith(prefix)) await gate
    return real(input, init)
  }) as typeof fetch
  return release
}

const serverError = {
  status: 500,
  body: { error: { code: "INTERNAL", message: "Internal error" } },
}

describe("the Intent screen", () => {
  it("shows the header, the mock's three goals with 25, 28 and 22 percent and 'now 41%'", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    expect(await ready(app)).toBeTruthy()
    expect(
      app.getByText("what you want built, in your words, and how it will be checked"),
    ).toBeTruthy()
    expect(app.getByRole("button", { name: "New goal" })).toBeTruthy()

    const goals = within(await app.findByRole("region", { name: "Goals" }))
    expect(goals.getAllByRole("article")).toHaveLength(3)
    expect(goals.getAllByRole("progressbar").map((p) => Number(p.getAttribute("value")))).toEqual([
      25, 28, 22,
    ])
    expect(goals.getByText("Activation within 7 days, 38% to 50%")).toBeTruthy()
    expect(goals.getByText("Checkout completion, 93.5% to 96%")).toBeTruthy()
    expect(goals.getByText("now 41%")).toBeTruthy()
    expect(goals.getByText("now 94.2%")).toBeTruthy()
    // A named departure from the mock: hq refuses a blank unit, so a unit other than % has a space.
    expect(goals.getByText("Billing tickets per week, 14 tickets to 5 tickets")).toBeTruthy()
    expect(goals.getByText("now 12 tickets")).toBeTruthy()
    expect(app.container.textContent).not.toMatch(/14tickets|12tickets|5tickets/)
    expect(goals.getAllByText("1 spec · 0 items")).toHaveLength(2)
    expect(goals.getByText("0 specs · 0 items")).toBeTruthy()
  })

  it("marks the goal of the open spec: bg-accent border-input, the others bg-muted border-border", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    const active = await goalCard(app, "Onboarding activation")
    expect(active.className).toContain("bg-accent")
    expect(active.className).toContain("border-input")
    for (const name of ["Fewer checkout drop-offs", "Self-serve billing"]) {
      const other = await goalCard(app, name)
      expect(other.className).toContain("bg-muted")
      expect(other.className).toContain("border-border")
      expect(other.className).not.toContain("bg-accent")
    }
  })

  it("the spec pane shows the outcome, four checks with their method labels, the risk tier text with the merge-gate note, out of scope and five steps", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    const pane = within(await specPane(app))
    expect(pane.getByRole("heading", { level: 2, name: "Spec: Onboarding checklist" })).toBeTruthy()
    expect(pane.getByText("Goal: Onboarding activation")).toBeTruthy()
    expect(pane.getByText("Drafted by you")).toBeTruthy()
    expect(
      pane.getByText(
        "A new workspace sees a short checklist on first load and finishes setup without help.",
      ),
    ).toBeTruthy()

    const checks = within(pane.getByRole("list", { name: "Acceptance checks" })).getAllByRole(
      "listitem",
    )
    expect(checks).toHaveLength(4)
    expect(checks.map((c) => c.textContent)).toEqual([
      "A new workspace sees the checklist on first loade2e",
      "Completing a step updates the progress bar without a reloade2e",
      "The checklist can be dismissed and does not come backe2e",
      "Activation within 7 days reaches 50%verifier · goal metric · 14 days",
    ])

    const risk = pane.getByRole("heading", { name: "Risk tier" }).parentElement as HTMLElement
    expect(risk.textContent).toContain("Tier 2 · Core journeys")
    expect(risk.textContent).toContain("Core journey. Merge stays a founder approval.")
    expect(risk.textContent).toContain(
      "The merge gate follows the paths a pull request changes; see Runner and policy.",
    )
    expect(within(risk).getByRole("link", { name: "Runner and policy" }).getAttribute("href")).toBe(
      "/app/runner",
    )
    const scope = pane.getByRole("heading", { name: "Out of scope" }).parentElement as HTMLElement
    expect(scope.textContent).toContain("Email nudges")
    expect(scope.textContent).toContain("Admin-configurable steps")

    expect(pane.getByRole("heading", { name: "Proposed breakdown" })).toBeTruthy()
    expect(pane.getByText("Drafted by you, nothing created yet")).toBeTruthy()
    const steps = within(pane.getByRole("list", { name: "Proposed breakdown" })).getAllByRole(
      "listitem",
    )
    expect(steps.map((s) => s.textContent)).toEqual([
      "1Finish the checklist design (v4)design agent",
      "2Build the checklist componentbuilder · about 2 attempts",
      "3Add e2e tests for the three acceptance checksbuilder",
      "4Add an activation eventbuilder",
      "5Check activation after 14 daysverifier",
    ])
    expect(pane.getByRole("button", { name: "Create 5 items" })).toBeTruthy()
    expect(pane.getByRole("button", { name: "Ask the agent to refine" })).toBeTruthy()
  })

  it("says 'refined by an agent' when hq computed it", async () => {
    const hq = createFakeHq({
      specs: [specFixture({ refinedByAgent: true, version: 2 }), ...specsFixture().slice(1)],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    expect(pane.getByText("Drafted by you, refined by an agent")).toBeTruthy()
    expect(pane.getByText("Drafted by you, refined by an agent, nothing created yet")).toBeTruthy()
  })

  it("checks show no pass or fail", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    const checks = within(await specPane(app)).getByRole("list", { name: "Acceptance checks" })
    expect(checks.textContent).not.toMatch(/pass|fail|green|red|verified|done/i)
    expect(within(checks).queryByRole("status")).toBeNull()
    expect(within(checks).queryByRole("img")).toBeNull()
    expect(within(checks).queryByRole("checkbox")).toBeNull()
  })

  it("Create 5 items asks for confirmation, sends exactly one POST /v1/specs/<id>/items, then reads 5 of 5 items created, links to /app/work/FAC-n and the button reads All items created", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    const statusReadsBefore = reads(hq, "/v1/factory/status").length
    await app.user.click(pane.getByRole("button", { name: "Create 5 items" }))
    // Asked, not sent: and what the click does is said in words.
    expect(posts(hq)).toEqual([])
    const asking = pane.getByRole("group", { name: "Create 5 items" })
    expect(asking.textContent).toMatch(/starts nothing/)
    expect(asking.textContent).toMatch(/Triage/)
    expect(asking.textContent).not.toMatch(/nothing can start/i)
    await app.user.click(pane.getByRole("button", { name: "Yes, create 5 items" }))

    await waitFor(() => expect(pane.getByText("5 of 5 items created")).toBeTruthy())
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.method).toBe("POST")
    expect(posts(hq)[0]?.path).toBe(`/v1/specs/${INTENT_IDS.specChecklist}/items`)
    const links = pane
      .getAllByRole("link")
      .filter((a) => /^\/app\/work\/FAC-\d+$/.test(a.getAttribute("href") ?? ""))
    expect(links).toHaveLength(5)
    const done = pane.getByRole("button", { name: "All items created" }) as HTMLButtonElement
    expect(done.disabled).toBe(true)
    expect(pane.queryByRole("button", { name: /^Create \d+ items?$/ })).toBeNull()
    // The goal card counts them, and the work board and the status were read again.
    await waitFor(async () =>
      expect(
        within(await goalCard(app, "Onboarding activation")).getByText("1 spec · 5 items"),
      ).toBeTruthy(),
    )
    await waitFor(() =>
      expect(reads(hq, "/v1/factory/status").length).toBeGreaterThan(statusReadsBefore),
    )
  })

  it("with four of five steps linked it reads '4 of 5 items created' and 'Create 1 item'", async () => {
    const base = specFixture()
    const steps = base.steps.map((step, i) =>
      i < 4
        ? {
            ...step,
            item: { id: `item-${i}`, displayId: `FAC-${i + 1}`, state: "triage" as const },
          }
        : step,
    )
    const hq = createFakeHq({
      specs: [{ ...base, steps, itemsCreated: 4 }, ...specsFixture().slice(1)],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    expect(pane.getByText("4 of 5 items created")).toBeTruthy()
    expect(pane.getByRole("button", { name: "Create 1 item" })).toBeTruthy()
    expect(pane.getByRole("link", { name: "FAC-1" }).getAttribute("href")).toBe("/app/work/FAC-1")
  })

  it("two quick clicks send one request", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    await app.user.click(pane.getByRole("button", { name: "Create 5 items" }))
    const confirm = pane.getByRole("button", { name: "Yes, create 5 items" })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => expect(pane.getByText("5 of 5 items created")).toBeTruthy())
    expect(posts(hq)).toHaveLength(1)
  })

  it("a retry after the first call failed with a 500 does not retry by itself", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    await app.user.click(pane.getByRole("button", { name: "Create 5 items" }))
    hq.state.nextError = serverError
    await app.user.click(pane.getByRole("button", { name: "Yes, create 5 items" }))
    const alert = await pane.findByRole("alert")
    expect(alert.textContent).toContain("hq had a problem")
    // Nothing retries by itself: invalidating every query again still sends no second POST.
    await app.queryClient.invalidateQueries()
    expect(posts(hq)).toHaveLength(1)
    // By hand, it can be asked again, and then it goes through.
    await app.user.click(pane.getByRole("button", { name: "Yes, create 5 items" }))
    await waitFor(() => expect(pane.getByText("5 of 5 items created")).toBeTruthy())
    expect(posts(hq)).toHaveLength(2)
  })

  it("Ask the agent to refine asks first, sends one POST with the instructions and shows Waiting for the agent; a second request while one is requested is disabled", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    await app.user.click(pane.getByRole("button", { name: "Ask the agent to refine" }))
    expect(posts(hq)).toEqual([])
    await app.user.type(
      pane.getByRole("textbox", { name: "What should the agent change?" }),
      "Split the build step in two",
    )
    expect(posts(hq)).toEqual([])
    await app.user.click(pane.getByRole("button", { name: "Send request" }))

    await waitFor(() => expect(pane.getByText(/Waiting for the agent\./)).toBeTruthy())
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.path).toBe(`/v1/specs/${INTENT_IDS.specChecklist}/refinements`)
    expect(posts(hq)[0]?.body).toEqual({ instructions: "Split the build step in two" })
    // Ask mode (the default world): nothing picks it up until a founder starts the agent.
    expect(pane.getByText(/Waiting for the agent\./).textContent).toMatch(/start/i)
    expect(pane.getByText(/Waiting for the agent\./).textContent).toMatch(/2026-11-17/)
    const again = pane.getByRole("button", { name: "Ask the agent to refine" }) as HTMLButtonElement
    expect(again.disabled).toBe(true)
    expect(posts(hq)).toHaveLength(1)
  })

  it("a request waits with the dispatch wording when the status says pickup is dispatch", async () => {
    const hq = createFakeHq()
    hq.state.factoryStatus = {
      ...hq.state.factoryStatus,
      intent: { ...hq.state.factoryStatus.intent, pickup: "dispatch" },
    } as typeof hq.state.factoryStatus
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    await app.user.click(pane.getByRole("button", { name: "Ask the agent to refine" }))
    await app.user.click(pane.getByRole("button", { name: "Send request" }))
    const waiting = await pane.findByText(/Waiting for the agent\./)
    expect(waiting.textContent).toContain("The agent picks it up on its next run.")
    expect(waiting.textContent).not.toMatch(/until you start/i)
  })

  it("a refinement with no instructions sends none", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    await app.user.click(pane.getByRole("button", { name: "Ask the agent to refine" }))
    await app.user.click(pane.getByRole("button", { name: "Send request" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]?.body).toEqual({})
  })

  it("with a drafted proposal the pane links to Approvals", async () => {
    const hq = createFakeHq({
      specs: [
        specFixture({
          refinement: {
            id: "r-1",
            status: "drafted",
            requestedAt: "2026-11-17T09:00:00.000Z",
            proposalId: "p-1",
          },
        }),
        ...specsFixture().slice(1),
      ],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    const link = within(await specPane(app)).getByRole("link", {
      name: "Drafted: review it in Approvals",
    })
    expect(link.getAttribute("href")).toBe("/app/approvals")
  })

  it("lists the items of a step a later version removed", async () => {
    const hq = createFakeHq({
      specs: [
        specFixture({ removedLinks: [{ stepKey: "old", displayId: "FAC-9" }] }),
        ...specsFixture().slice(1),
      ],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    expect((await specPane(app)).textContent).toContain("No longer in the spec: FAC-9")
  })

  it("New goal creates once; posthog is not offered; a 403 shows the server's message", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    await app.user.click(await app.findByRole("button", { name: "New goal" }))
    expect(posts(hq)).toEqual([])
    const form = within(app.getByRole("form", { name: "New goal" }))
    const source = form.getByRole("combobox", { name: "Source" }) as HTMLSelectElement
    expect([...source.options].map((o) => o.textContent)).toEqual([
      "You enter it",
      "Linked items done",
    ])
    expect(app.container.textContent).not.toMatch(/posthog/i)

    await app.user.type(form.getByLabelText("Name"), "Fewer support emails")
    await app.user.type(form.getByLabelText("Metric label"), "Support emails per week")
    await app.user.type(form.getByLabelText("Unit"), "emails")
    await app.user.type(form.getByLabelText("Baseline"), "40")
    await app.user.type(form.getByLabelText("Target"), "20")

    hq.state.nextError = {
      status: 403,
      body: { error: { code: "FORBIDDEN", message: "Only a founder can create a goal" } },
    }
    await app.user.click(form.getByRole("button", { name: "Create goal" }))
    expect((await form.findByRole("alert")).textContent).toBe("Only a founder can create a goal")
    expect(posts(hq)).toHaveLength(1)

    fireEvent.click(form.getByRole("button", { name: "Create goal" }))
    fireEvent.click(form.getByRole("button", { name: "Create goal" }))
    await waitFor(async () => expect(await goalCard(app, "Fewer support emails")).toBeTruthy())
    expect(posts(hq)).toHaveLength(2)
    expect(posts(hq)[1]?.path).toBe("/v1/goals")
    expect(posts(hq)[1]?.body).toEqual({
      name: "Fewer support emails",
      metric: {
        source: "founder",
        label: "Support emails per week",
        unit: "emails",
        baseline: 40,
        target: 20,
      },
    })
    expect(app.queryByRole("form", { name: "New goal" })).toBeNull()
    const card = within(await goalCard(app, "Fewer support emails"))
    expect(card.getByText("Support emails per week, 40 emails to 20 emails")).toBeTruthy()
    expect(card.getByText("Not reported")).toBeTruthy()
  })

  it("a goal measured by linked items sends no unit, baseline or target and offers no value input", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    await app.user.click(await app.findByRole("button", { name: "New goal" }))
    const form = within(app.getByRole("form", { name: "New goal" }))
    await app.user.type(form.getByLabelText("Name"), "Ship the checklist")
    await app.user.type(form.getByLabelText("Metric label"), "Checklist items done")
    await app.user.selectOptions(form.getByLabelText("Source"), "Linked items done")
    expect(form.queryByLabelText("Unit")).toBeNull()
    expect(form.queryByLabelText("Baseline")).toBeNull()
    await app.user.click(form.getByRole("button", { name: "Create goal" }))
    const card = within(await goalCard(app, "Ship the checklist"))
    expect(posts(hq)[0]?.body).toEqual({
      name: "Ship the checklist",
      metric: { source: "items_done", label: "Checklist items done" },
    })
    expect(card.queryByLabelText("Enter value")).toBeNull()
  })

  it("the New goal form refuses a blank unit and equal baseline and target before sending", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    await app.user.click(await app.findByRole("button", { name: "New goal" }))
    const form = within(app.getByRole("form", { name: "New goal" }))
    await app.user.type(form.getByLabelText("Name"), "A goal")
    await app.user.type(form.getByLabelText("Metric label"), "A metric")
    await app.user.type(form.getByLabelText("Baseline"), "5")
    await app.user.type(form.getByLabelText("Target"), "5")
    await app.user.click(form.getByRole("button", { name: "Create goal" }))
    expect((await form.findByRole("alert")).textContent).toMatch(/unit/i)
    await app.user.type(form.getByLabelText("Unit"), "x")
    await app.user.click(form.getByRole("button", { name: "Create goal" }))
    expect((await form.findByRole("alert")).textContent).toMatch(/differ/i)
    expect(posts(hq)).toEqual([])
  })

  it("Enter value sends one value for a founder goal", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const card = within(await goalCard(app, "Self-serve billing"))
    await app.user.type(card.getByLabelText("Enter value"), "10")
    await app.user.click(card.getByRole("button", { name: "Save value" }))
    await waitFor(() => expect(card.getByText("now 10 tickets")).toBeTruthy())
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.path).toBe(`/v1/goals/${INTENT_IDS.goalBilling}/values`)
    expect(posts(hq)[0]?.body).toEqual({ value: 10 })
  })

  it("a goal with two specs links both, New spec on a goal's card creates a spec once", async () => {
    const hq = createFakeHq({
      goals: [goalWithTwoSpecs(), ...goalsFixture().slice(1)],
      specs: [...specsFixture(), secondSpecFixture()],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    const card = within(await goalCard(app, "Onboarding activation"))
    expect(card.getByRole("link", { name: "Onboarding checklist" }).getAttribute("href")).toBe(
      "/app/intent/onboarding-checklist",
    )
    expect(card.getByRole("link", { name: "Setup nudge" }).getAttribute("href")).toBe(
      "/app/intent/setup-nudge",
    )
    expect(card.getByText("2 specs · 0 items")).toBeTruthy()

    await app.user.click(card.getByRole("button", { name: "New spec" }))
    expect(posts(hq)).toEqual([])
    const form = within(app.getByRole("form", { name: "New spec" }))
    await app.user.type(form.getByLabelText("Title"), "Saved filters")
    expect((form.getByLabelText("Repo") as HTMLInputElement).value).toBe("acme/web")
    await app.user.type(form.getByLabelText("Outcome"), "People keep their filters between visits.")
    const tier = form.getByLabelText("Risk tier") as HTMLSelectElement
    expect([...tier.options].map((o) => o.textContent)).toEqual([
      "Tier 1 · Irreversible",
      "Tier 2 · Core journeys",
      "Tier 3 · Everything else",
    ])
    await app.user.selectOptions(tier, "Tier 3 · Everything else")
    await app.user.type(form.getByLabelText("Risk note"), "Small UI change.")
    fireEvent.change(form.getByLabelText("Acceptance checks"), {
      target: { value: "Filters survive a reload | e2e" },
    })
    fireEvent.change(form.getByLabelText("Out of scope"), { target: { value: "Sharing filters" } })
    fireEvent.change(form.getByLabelText("Steps"), {
      target: {
        value: "Build saved filters | builder\nAdd the e2e test | builder | about 1 attempt",
      },
    })
    fireEvent.click(form.getByRole("button", { name: "Create spec" }))
    fireEvent.click(form.getByRole("button", { name: "Create spec" }))
    await waitFor(() => expect(card.getByRole("link", { name: "Saved filters" })).toBeTruthy())
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.path).toBe("/v1/specs")
    expect(posts(hq)[0]?.body).toEqual({
      goalId: INTENT_IDS.goalActivation,
      slug: "saved-filters",
      title: "Saved filters",
      repo: "acme/web",
      fields: {
        outcome: "People keep their filters between visits.",
        outOfScope: ["Sharing filters"],
        riskTier: 3,
        riskNote: "Small UI change.",
        checks: [
          { key: "filters-survive-a-reload", text: "Filters survive a reload", method: "e2e" },
        ],
        steps: [
          { key: "build-saved-filters", text: "Build saved filters", role: "builder" },
          {
            key: "add-the-e2e-test",
            text: "Add the e2e test",
            role: "builder",
            detail: "about 1 attempt",
          },
        ],
      },
    })
    expect(app.queryByRole("form", { name: "New spec" })).toBeNull()
  })

  it("the New spec form needs a risk note, a method on every check and a known role on every step", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    const card = within(await goalCard(app, "Onboarding activation"))
    await app.user.click(card.getByRole("button", { name: "New spec" }))
    const form = within(app.getByRole("form", { name: "New spec" }))
    await app.user.type(form.getByLabelText("Title"), "Another")
    await app.user.type(form.getByLabelText("Outcome"), "Something.")
    fireEvent.change(form.getByLabelText("Acceptance checks"), {
      target: { value: "A check | e2e" },
    })
    fireEvent.change(form.getByLabelText("Steps"), { target: { value: "A step | builder" } })
    await app.user.click(form.getByRole("button", { name: "Create spec" }))
    expect((await form.findByRole("alert")).textContent).toMatch(/risk note/i)
    await app.user.type(form.getByLabelText("Risk note"), "Careful.")
    fireEvent.change(form.getByLabelText("Acceptance checks"), { target: { value: "A check" } })
    await app.user.click(form.getByRole("button", { name: "Create spec" }))
    expect((await form.findByRole("alert")).textContent).toMatch(/method/i)
    fireEvent.change(form.getByLabelText("Acceptance checks"), {
      target: { value: "A check | e2e" },
    })
    fireEvent.change(form.getByLabelText("Steps"), { target: { value: "A step | wizard" } })
    await app.user.click(form.getByRole("button", { name: "Create spec" }))
    expect((await form.findByRole("alert")).textContent).toMatch(/role/i)
    expect(posts(hq)).toEqual([])
  })

  it("/app/intent with no slug shows the first active goal's newest spec, or 'Select a spec, or add one to a goal.'", async () => {
    const two = createFakeHq({
      goals: [goalWithTwoSpecs(), ...goalsFixture().slice(1)],
      specs: [...specsFixture(), secondSpecFixture()],
      designs: [],
      designFiles: {},
      designRevisions: {},
    })
    const app = await renderApp({ path: "/app/intent", hq: two })
    expect(
      await within(await specPane(app)).findByRole("heading", { name: "Spec: Setup nudge" }),
    ).toBeTruthy()
    app.unmount()

    const none = createFakeHq({
      goals: [
        goalFixture({ specs: [] }),
        ...goalsFixture()
          .slice(1)
          .map((g) => ({ ...g, specs: [] })),
      ],
      specs: [],
      designs: [],
      designFiles: {},
      designRevisions: {},
    })
    const empty = await renderApp({ path: "/app/intent", hq: none })
    expect(await empty.findByText("Select a spec, or add one to a goal.")).toBeTruthy()
    expect(empty.queryByRole("region", { name: /^Spec: / })).toBeNull()
  })

  it("'Policy arrives in Phase 5' appears nowhere", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    await specPane(app)
    expect(app.container.textContent).not.toMatch(/Policy arrives in Phase 5/)
    expect(app.container.textContent).not.toMatch(/Phase \d/)
  })

  it("a goal name, spec title, step text, check, outcome and note of markup and a markdown link render as plain text", async () => {
    const { goal, spec } = hostileFixtures()
    const hq = createFakeHq({
      goals: [goal],
      specs: [spec],
      designs: [],
      designFiles: {},
      designRevisions: {},
    })
    const app = await renderApp({ path: "/app/intent/hostile", hq })
    const pane = await specPane(app)
    expect(app.container.querySelector("img")).toBeNull()
    expect(app.container.querySelector("script")).toBeNull()
    expect(app.container.querySelector("strong, b")).toBeNull()
    expect(app.container.querySelector("a[href*='evil.example']")).toBeNull()
    for (const text of [HOSTILE.img, HOSTILE.script, HOSTILE.link, HOSTILE.bold]) {
      expect(pane.textContent).toContain(text)
    }
    expect(app.container.textContent).toContain(`${HOSTILE.img} goal`)
    expect(within(pane).getByText(`${HOSTILE.img} ${HOSTILE.link}`)).toBeTruthy()
  })

  it("shows a spec whole: a long outcome, many checks and steps are never cut", async () => {
    const outcome = `${"Every word of this outcome is on the page. ".repeat(46)}END`
    const base = specFixture()
    const fields = { ...base.fields!, outcome }
    const hq = createFakeHq({
      specs: [{ ...base, fields }, ...specsFixture().slice(1)],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = await specPane(app)
    expect(pane.textContent).toContain(outcome)
    expect(pane.textContent).toContain("END")
    expect(within(pane).queryByRole("button", { name: /show all|more/i })).toBeNull()
    expect(pane.innerHTML).not.toMatch(/line-clamp|truncate|overflow-hidden/)
  })

  it("an unreadable spec shows This spec cannot be read and no Create button", async () => {
    const base = specFixture()
    const hq = createFakeHq({
      specs: [
        {
          ...base,
          readable: false,
          fields: null,
          steps: [],
          removedLinks: [],
          itemsCreated: 0,
          itemsPlanned: 0,
        },
        ...specsFixture().slice(1),
      ],
    })
    const app = await renderApp({ path: SPEC_PATH, hq })
    const pane = within(await specPane(app))
    expect(pane.getByText("This spec cannot be read")).toBeTruthy()
    expect(pane.queryByRole("button")).toBeNull()
    expect(pane.queryByText(/Create \d+ items?/)).toBeNull()
  })

  it("empty: 'No goals yet' with New goal", async () => {
    const hq = createFakeHq({
      goals: [],
      specs: [],
      designs: [],
      designFiles: {},
      designRevisions: {},
    })
    const app = await renderApp({ path: "/app/intent", hq })
    expect(await app.findByText("No goals yet")).toBeTruthy()
    expect(app.getByRole("button", { name: "New goal" })).toBeTruthy()
    expect(app.queryByText("Select a spec, or add one to a goal.")).toBeNull()
  })

  it("shows loading while the goals are on their way", async () => {
    const hq = createFakeHq()
    const release = holdGets(hq, "/v1/goals")
    const app = await renderApp({ path: SPEC_PATH, hq })
    expect(await app.findByText("Loading the goals")).toBeTruthy()
    release()
    expect(await ready(app)).toBeTruthy()
    expect(await specPane(app)).toBeTruthy()
  })

  it("shows an error with Retry that asks again and sends nothing", async () => {
    const hq = createFakeHq()
    const real = hq.fetch
    let refuse = true
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (refuse && url.startsWith("/v1/goals")) {
        return new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "slow" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "3" },
        })
      }
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: SPEC_PATH, hq })
    expect(await app.findByText("Too many attempts")).toBeTruthy()
    refuse = false
    await app.user.click(app.getByRole("button", { name: "Retry" }))
    expect(await ready(app)).toBeTruthy()
    expect(posts(hq)).toEqual([])
  })

  it("the refusal panel and a non-founder come from the gate", async () => {
    const refused = await renderApp({ path: SPEC_PATH, hq: createFakeHq({ caller: "refused" }) })
    expect(await refused.findByText("hq refused to start")).toBeTruthy()
    expect(refused.queryByRole("heading", { level: 1, name: "Intent" })).toBeNull()
    refused.unmount()
    const other = await renderApp({ path: SPEC_PATH, hq: createFakeHq({ caller: "non-founder" }) })
    expect(await other.findByText(/not a founder/i)).toBeTruthy()
    expect(other.queryByRole("heading", { level: 1, name: "Intent" })).toBeNull()
  })

  it("a slug that does not exist shows a not-found state with a link to /app/intent", async () => {
    const app = await renderApp({ path: "/app/intent/nope" })
    expect(await ready(app)).toBeTruthy()
    const missing = await app.findByRole("region", { name: "Spec not found" })
    expect(within(missing).getByRole("link", { name: "Back to Intent" }).getAttribute("href")).toBe(
      "/app/intent",
    )
    expect(app.queryByRole("region", { name: /^Spec: / })).toBeNull()
  })

  it("sends no write on load, on focus or on retry", async () => {
    const hq = createFakeHq()
    const app = await renderApp({ path: SPEC_PATH, hq })
    await specPane(app)
    fireEvent.focus(window)
    fireEvent(window, new Event("visibilitychange"))
    await app.queryClient.invalidateQueries()
    expect(posts(hq)).toEqual([])
  })

  it("renders no inline style and no a11y violations", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    await specPane(app)
    expect(app.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("has no a11y violations with the New goal and New spec forms open", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    await app.user.click(await app.findByRole("button", { name: "New goal" }))
    const card = within(await goalCard(app, "Onboarding activation"))
    await app.user.click(card.getByRole("button", { name: "New spec" }))
    await app.user.click(
      within(await specPane(app)).getByRole("button", { name: "Create 5 items" }),
    )
    expect(app.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("every control on the screen is min-h-touch", async () => {
    const app = await renderApp({ path: SPEC_PATH })
    const pane = await specPane(app)
    await app.user.click(app.getByRole("button", { name: "New goal" }))
    await app.user.click(within(pane).getByRole("button", { name: "Ask the agent to refine" }))
    const main = pane.closest("main") as HTMLElement
    const controls = main.querySelectorAll("a, button, input, textarea, select")
    expect(controls.length).toBeGreaterThan(15)
    for (const control of controls) {
      expect(control.className, control.textContent ?? control.tagName).toContain("min-h-touch")
    }
  })
})
