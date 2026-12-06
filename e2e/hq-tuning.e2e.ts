import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import { HQ_FOUNDER_EMAIL, HQ_FOUNDER_PASSWORD } from "./support/hq-stack"

// The Tuning screen in the hq app (apps/hq/web, served at /app by the `hq` target): a founder
// starts a narrowing experiment (a lower attempts-per-day cap, so no confirmation), sees it
// running, reverts it from its card and reads the old policy value back from hq. No model, no
// sleep. The other targets serve the product, so the test does nothing there. This file is not in
// `e2e:hq`: run it by name, `pnpm exec e2e run e2e/hq-tuning.e2e.ts --target hq`.

const PREFIX = "e2e narrowing the daily attempt cap"
const LIVE = ["running", "awaiting_founder", "revert_failed"]

type Tuning = { experiments: { id: string; title: string; status: string }[] }

test("a founder starts a narrowing experiment on /app/tuning, sees it running, reverts it from the card, and the policy value is back", async ({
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
  const read = async <T>(path: string): Promise<T> => {
    const response = await fetch(new URL(path, baseUrl), { headers: { cookie } })
    expect(response.status).toBe(200)
    return (await response.json()) as T
  }
  const perDay = async () =>
    (await read<{ policy: { attempts: { perDay: number } } }>("/v1/autonomy/policy")).policy
      .attempts.perDay
  const revertLive = async (): Promise<string[]> => {
    const problems: string[] = []
    const tuning = await read<Tuning>("/v1/tuning")
    for (const e of tuning.experiments) {
      if (!e.title.startsWith(PREFIX) || !LIVE.includes(e.status)) continue
      const response = await fetch(new URL(`/v1/experiments/${e.id}/decision`, baseUrl), {
        method: "POST",
        headers: { cookie, origin: baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ decision: "revert" }),
      })
      if (!response.ok) problems.push(`reverting ${e.id} answered ${response.status}`)
    }
    return problems
  }

  // Past runs stay in the log (history is never deleted), so this run names its trial.
  const TITLE = `${PREFIX} ${Date.now().toString(36)}`
  // A run that died mid-way leaves its trial live and holding the path: end it first.
  const leftover = await revertLive()
  if (leftover.length > 0) throw new Error(leftover.join("; "))
  const before = await perDay()
  if (before < 2) throw new Error(`attempts.perDay is ${before}: nothing narrower to try`)
  const narrower = before - 1

  let journeyError: { error: unknown } | null = null
  try {
    await app.open("/app/tuning")
    await expect(browser).toHaveURL(/\/app\/sign-in\?next=%2Ftuning/)
    await screen.getByLabel("Email").fill(HQ_FOUNDER_EMAIL)
    await screen.getByLabel("Password").fill(HQ_FOUNDER_PASSWORD)
    await screen.getByRole("button", "Sign in").tap()
    await expect(screen.getByRole("heading", "Tuning")).toBeVisible()

    await screen.getByRole("button", "New experiment").tap()
    const form = screen.getByRole("form", "New experiment")
    await form.getByLabel("Title").fill(TITLE)
    await form.getByLabel("Hypothesis").fill("A tighter daily cap loses no merged work")
    await form.getByLabel("Setting").selectOption("attempts.perDay")
    await form.getByLabel("New value").fill(String(narrower))
    await form.getByLabel("Change failure rate").check()
    await form.getByLabel("Window size").fill("3")
    await form.getByRole("button", "Create experiment").tap()

    const running = screen.getByRole("article", TITLE)
    await expect(running).toBeVisible()
    await expect(running.getByText("Running")).toBeVisible()
    expect(await perDay()).toBe(narrower)

    await running.getByRole("button", "Revert").tap()
    await expect(
      screen.getByRole("article", TITLE).getByText("Reverted by a founder").first(),
    ).toBeVisible()
    expect(await perDay()).toBe(before)
  } catch (error) {
    journeyError = { error }
  }

  let problems: string[] = []
  let cleanupError: unknown = null
  try {
    problems = await revertLive()
  } catch (error) {
    cleanupError = error
  }
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const cleanup = [
    ...(cleanupError ? [`the cleanup threw: ${messageOf(cleanupError)}`] : []),
    ...problems,
  ]
  if (journeyError) {
    if (cleanup.length === 0) throw journeyError.error
    throw new AggregateError(
      [journeyError.error],
      `${messageOf(journeyError.error)} (and the cleanup failed too: ${cleanup.join("; ")})`,
      { cause: journeyError.error },
    )
  }
  if (cleanup.length > 0) throw new Error(cleanup.join("; "))
})
