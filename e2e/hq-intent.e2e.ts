import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import { HQ_FOUNDER_EMAIL, HQ_FOUNDER_PASSWORD } from "./support/hq-stack"

// Intent in the hq app (apps/hq/web, served at /app by the `hq` target): a founder creates a goal and
// a spec on /app/intent, creates the spec's items, finds them on /app/work, and a second create adds
// none. The goal, the spec and their items are made through the screens (the browser) and read back
// through hq's public /v1 operations with the founder's own session; the second create is the
// same operation the button calls, sent again. No model, no sleep, no agent: the items are ordinary
// manual items that wait in Triage. The other targets serve the product, so the test does nothing
// there.
//
// Each run names its goal, spec, steps and repo with a tag of its own (`e2e/intent-<time>`), so
// earlier runs never change what it sees. It leaves hq as it found it, as far as hq allows: its
// items are stopped; the goal and the spec stay (hq has no delete), named `e2e ... <tag>`. This file
// is not in `e2e:hq`: run it by name, `pnpm exec e2e run e2e/hq-intent.e2e.ts --target hq`.

type StepItem = { itemId: string; displayId: string; stepKey: string }
type ItemsFromSpec = { created: StepItem[]; existing: StepItem[] }

test("a founder creates a goal and a spec, creates the items, finds them on /app/work, and the second create adds none", async ({
  app,
  browser,
  screen,
}) => {
  if (!app.baseUrl) throw new Error("the app has no base URL")
  const baseUrl = app.baseUrl
  const product = await fetch(new URL("/v1/whoami", baseUrl))
  if (product.status === 401) return

  const signIn = await fetch(new URL("/api/auth/sign-in/email", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ email: HQ_FOUNDER_EMAIL, password: HQ_FOUNDER_PASSWORD }),
  })
  expect(signIn.status).toBe(200)
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")
  const api = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      headers: {
        cookie,
        ...(method === "POST" ? { origin: baseUrl, "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    })
    const text = await response.text()
    if (!response.ok)
      throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`)
    return JSON.parse(text) as T
  }

  const tag = Date.now().toString(36)
  const repo = `e2e/intent-${tag}`
  const goalName = `e2e goal ${tag}`
  const specTitle = `e2e spec ${tag}`
  const specSlug = `e2e-spec-${tag}`
  const steps = [`e2e first step ${tag}`, `e2e second step ${tag}`]

  let journeyError: { error: unknown } | null = null
  const cleanup: string[] = []
  try {
    // Signed out, the app asks for sign-in; the founder then lands on Intent.
    await app.open("/app/intent")
    await expect(browser).toHaveURL(/\/app\/sign-in\?next=%2Fintent/)
    await screen.getByLabel("Email").fill(HQ_FOUNDER_EMAIL)
    await screen.getByLabel("Password").fill(HQ_FOUNDER_PASSWORD)
    await screen.getByRole("button", "Sign in").tap()
    await expect(screen.getByRole("heading", "Intent")).toBeVisible()

    // A goal: a founder-measured metric.
    await screen.getByRole("button", "New goal").tap()
    await screen.getByLabel("Name").fill(goalName)
    await screen.getByLabel("Metric label").fill(`Tickets closed ${tag}`)
    await screen.getByLabel("Unit").fill("tickets")
    await screen.getByLabel("Baseline").fill("10")
    await screen.getByLabel("Target").fill("20")
    await screen.getByRole("button", "Create goal").tap()
    await expect(screen.getByText(goalName)).toBeVisible()

    // A spec on that goal: one outcome, one check, two steps.
    // The goal this run made: earlier runs left goals of their own on the page.
    await screen.getByRole("article", goalName).getByRole("button", "New spec").tap()
    await screen.getByRole("textbox", "Title").fill(specTitle)
    await screen.getByRole("textbox", "Repo").fill(repo)
    await screen.getByRole("textbox", "Outcome").fill(`A founder sees ${tag} done.`)
    await screen.getByRole("textbox", "Risk note").fill("An e2e spec on the local stack only.")
    await screen
      .getByRole("textbox", "Acceptance checks")
      .fill(`The two steps are done ${tag} | manual`)
    await screen
      .getByRole("textbox", "Steps")
      .fill(steps.map((step) => `${step} | builder`).join("\n"))
    await screen.getByRole("button", "Create spec").tap()
    await expect(screen.getByText(/Drafted by .*, nothing created yet/)).toBeVisible()
    await expect(browser).toHaveURL(new RegExp(`/app/intent/${specSlug}$`))

    // The items: asked twice in place, then created in Triage as manual items.
    await screen.getByRole("button", "Create 2 items").tap()
    await screen.getByRole("button", "Yes, create 2 items").tap()
    await expect(screen.getByRole("button", "All items created")).toBeDisabled()

    // They are on the Work board, in Triage, under their step text.
    await screen.getByRole("link", "Work").first().tap()
    await expect(screen.getByRole("heading", "Work")).toBeVisible()
    for (const step of steps) await expect(screen.getByText(step)).toBeVisible()

    // The second create is the same operation: it adds none and names the two it made.
    const spec = await api<{ id: string; goal: { name: string } }>("GET", `/v1/specs/${specSlug}`)
    expect(spec.goal.name).toBe(goalName)
    const again = await api<ItemsFromSpec>("POST", `/v1/specs/${spec.id}/items`)
    expect(again.created).toEqual([])
    expect(again.existing).toHaveLength(2)
    const mine = await api<{ items: { title: string; repo: string; state: string }[] }>(
      "GET",
      `/v1/work-items?repo=${encodeURIComponent(repo)}&limit=50`,
    )
    expect(mine.items.map((i) => i.title).sort()).toEqual([...steps].sort())
    expect(mine.items.every((i) => i.state === "triage")).toBe(true)
  } catch (error) {
    journeyError = { error }
  }

  // Put hq back as far as it allows: this run's items stopped (the goal and the spec stay).
  try {
    const found = await api<{ items: { id: string; repo: string; state: string }[] }>(
      "GET",
      `/v1/work-items?repo=${encodeURIComponent(repo)}&limit=50`,
    )
    const mine = found.items.filter((i) => i.repo === repo)
    for (const item of mine) {
      if (item.state === "done" || item.state === "stopped") continue
      await api("POST", `/v1/work-items/${item.id}/stop`)
    }
    // The journey made two; finding none would let the run pass with its items left running.
    // Counted after the stops, so a wrong count never leaves the items it did find running.
    if (!journeyError && mine.length !== 2) {
      throw new Error(`cleanup found ${mine.length} of this run's 2 items`)
    }
  } catch (error) {
    cleanup.push(`stopping this run's items: ${error instanceof Error ? error.message : error}`)
  }

  if (journeyError) {
    if (cleanup.length === 0) throw journeyError.error
    throw new AggregateError(
      [journeyError.error],
      `${journeyError.error instanceof Error ? journeyError.error.message : journeyError.error} (and the cleanup failed too: ${cleanup.join("; ")})`,
      { cause: journeyError.error },
    )
  }
  if (cleanup.length > 0) throw new Error(cleanup.join("; "))
})
