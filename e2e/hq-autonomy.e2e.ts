import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import { pauseVerdict, SEED_PAUSE_NOTE } from "../apps/hq/scripts/e2e-pause.mjs"
import { HQ_FOUNDER_EMAIL, HQ_FOUNDER_PASSWORD } from "./support/hq-stack"

const run = promisify(execFile)

// Autonomy and readiness in the hq app (apps/hq/web, served at /app by the `hq` target): a founder
// sees the Readiness screen with seeded results, attests one check (once), asks for a probe, asks
// for a setup and reads its brief with the line that nothing has started, opens an item and reads
// the merge gate note, and saves a policy edit on /app/runner. Seeded through hq's public /v1
// operations with the founder's own session (apps/hq/scripts/seed-autonomy.mjs, loopback only): one
// work item of this run's own repo that reached review (two attempts and a pull request), then the
// policy, the pause and the readiness results. No model, no sleep. The other targets serve the
// product, so the test does nothing there.
//
// It does not use seed-work.mjs: that makes 17 attempts a run, and hq counts attempts per UTC day
// (40 by default), so three runs and hq-work.e2e.ts after them would be refused at the daily count.
//
// Each run uses a repo of its own (`e2e/ready-<time>`), so earlier runs never change what it sees,
// and hq keeps at most five repos with readiness results: after five runs, `pnpm wt reset-db`.
// The journey leaves hq as it found it: its items are stopped, agents are running (it pauses and
// resumes them once with a note of its own, and the cleanup lifts only a pause carrying that note or
// the seed's, never a founder's: that one is left in place and fails the run), and the policy it
// found is saved again when the run moved it. This file is not in `e2e:hq`: run it by name,
// `pnpm exec e2e run e2e/hq-autonomy.e2e.ts --target hq`.

const SHA = "e2e0a12".padEnd(40, "0")
const PR_NUMBER = 101

/** A JSON value with every object's keys sorted, so two reads of one policy compare equal. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, child]) => [k, sort(child)]),
          )
        : v
  return JSON.stringify(sort(value))
}

type Check = {
  id: string
  name: string
  status: "pass" | "partial" | "missing" | "unknown"
  source: "probe" | "attested" | "none"
  attestable: boolean
}
type Repo = {
  repo: string
  passing: number
  probeRequestedAt: string | null
  groups: { checks: Check[] }[]
  setups: { checkId: string; journeyId: string | null; title: string; open: unknown }[]
}
type PolicyReply = {
  version: number
  policy: unknown
  pause: { paused: boolean; since: string | null; note: string | null }
}

test("a founder reads seeded readiness, attests a check, asks for a probe and a setup, reads the merge gate note, pauses and resumes agents and saves a class at Open PR with its change log row", async ({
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

  const repo = `e2e/ready-${Date.now().toString(36)}`
  const readRepo = async (): Promise<Repo> => {
    const read = await api<{ repos: Repo[] }>(
      "GET",
      `/v1/readiness?repo=${encodeURIComponent(repo)}`,
    )
    const found = read.repos[0]
    if (!found) throw new Error(`hq does not know ${repo}`)
    return found
  }

  // What hq holds before the journey, so the end can put it back. A paused hq is a founder's
  // kill switch and not this test's to lift.
  const before = await api<PolicyReply>("GET", "/v1/autonomy/policy")
  if (before.pause.paused) {
    throw new Error("agents are paused: resume them (Runner and policy) and run this again")
  }
  // hq keeps five repos with readiness results at most (a sixth recording is refused with a bare
  // 400 inside the seed): say so up front instead.
  const holding = await api<{ repos: { probedAt: string | null }[] }>("GET", "/v1/readiness")
  if (holding.repos.filter((r) => r.probedAt !== null).length >= 5) {
    throw new Error(
      "five repos already hold readiness results, the most hq keeps: run `pnpm wt reset-db` and try again",
    )
  }
  const board = await api<{ dispatch: string }>("GET", "/v1/work/board")
  expect(board.dispatch).toBe("label")

  let journeyError: { error: unknown } | null = null
  // A pause is a founder's kill switch: the cleanup lifts only one this run provably made (the
  // browser's, with a note of its own, or the seed's, with the seed's note), and reports any other.
  const startedAt = new Date()
  const pauseNote = `e2e hq-autonomy ${repo}`
  const cleanup: string[] = []
  try {
    // One item of this run's repo in review, with an open pull request: what the gate note is about.
    const issue = await api<{ itemId: string; displayId: string }>("POST", "/v1/signals", {
      source: "github_issue",
      externalId: `github-issue:${repo}#7:opened`,
      dedupeKey: `github-issue:${repo}#7`,
      repo,
      title: "Empty cart crashes the checkout",
      summary: "Empty cart crashes the checkout.",
      url: `https://github.com/${repo}/issues/7`,
      payload: { body: "Empty cart crashes the checkout. Reported by a customer." },
    })
    const investigate = await api<{ id: string }>(
      "POST",
      `/v1/work-items/${issue.itemId}/attempts`,
      {
        kind: "investigate",
        externalRef: "e2e-investigate",
      },
    )
    await api("POST", `/v1/attempts/${investigate.id}/finish`, {
      result: "investigated",
      note: "Reproduced it and found the cause.",
      files: ["src/checkout/cart.ts"],
    })
    await api("POST", `/v1/work-items/${issue.itemId}/contract`, {
      items: [
        { text: "The reported flow works again", verifier: { kind: "reviewer" } },
        { text: "The checks of the pull request pass", verifier: { kind: "ci" } },
      ],
    })
    const fix = await api<{ id: string }>("POST", `/v1/work-items/${issue.itemId}/attempts`, {
      kind: "fix",
      attemptLimit: 3,
      externalRef: "e2e-fix",
    })
    await api("POST", `/v1/attempts/${fix.id}/heartbeat`, {
      branch: "factory/fix-e2e",
      files: ["src/checkout/cart.ts", "src/checkout/cart.test.ts"],
      note: "The change and a test for it are on the branch.",
    })
    await api("POST", "/v1/pull-requests", {
      itemId: issue.itemId,
      branch: "factory/fix-e2e",
      number: PR_NUMBER,
      url: `https://github.com/${repo}/pull/${PR_NUMBER}`,
      base: "main",
      headSha: SHA,
      isDraft: false,
      state: "open",
      additions: 24,
      deletions: 6,
      files: 2,
      checks: [{ name: "build", state: "passed" }],
    })
    await api("POST", `/v1/attempts/${fix.id}/finish`, {
      result: "approved",
      note: "The fix is in the pull request.",
      reviewer: { verdict: "approve", summary: "The guard is right and tested.", headSha: SHA },
    })

    // The policy, the pause and the readiness results, as the screenshots are seeded.
    const dir = await mkdtemp(join(tmpdir(), "hq-autonomy-e2e-"))
    try {
      const cookieFile = join(dir, "cookie")
      await writeFile(cookieFile, cookie, { mode: 0o600 })
      await run(
        process.execPath,
        ["apps/hq/scripts/seed-autonomy.mjs", baseUrl, cookieFile, repo],
        {
          cwd: process.cwd(),
        },
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    const seeded = await readRepo()
    const checks = seeded.groups.flatMap((g) => g.checks)
    expect(seeded.passing).toBeGreaterThan(0)
    // A check a founder can still attest: attestable, not passing, and not one a fresh probe found missing.
    const target = checks.find(
      (c) => c.attestable && (c.status === "unknown" || c.status === "partial"),
    )
    if (!target) throw new Error("the seeded repo has no attestable check left to attest")
    const gaps = seeded.setups
    const production = gaps.find((s) => s.checkId === "e2e_on_production")
    if (!production) throw new Error("the seeded repo offers no production-e2e setup")

    // Signed out, the app asks for sign-in; the founder then lands on the Readiness screen.
    await app.open("/app/readiness")
    await expect(browser).toHaveURL(/\/app\/sign-in\?next=%2Freadiness/)
    await screen.getByLabel("Email").fill(HQ_FOUNDER_EMAIL)
    await screen.getByLabel("Password").fill(HQ_FOUNDER_PASSWORD)
    await screen.getByRole("button", "Sign in").tap()
    await expect(screen.getByRole("heading", "Readiness")).toBeVisible()
    await expect(browser).toHaveURL(/\/app\/readiness$/)
    // With more than one repo hq knows, the screen shows a pill per repo: pick this run's.
    const known = await api<{ repos: Repo[] }>("GET", "/v1/readiness")
    if (known.repos.length > 1) {
      await screen.getByRole("button", new RegExp(`^${repo.replace("/", "\\/")} · `)).tap()
    }

    // The seeded results: four groups, the tiles, the unlocks with every auto-merge row blocked.
    for (const group of ["Can reproduce", "Can detect", "Can verify", "Can undo"]) {
      await expect(screen.getByRole("heading", group)).toBeVisible()
    }
    await expect(screen.getByText(`${seeded.passing} of 10`)).toBeVisible()
    await expect(screen.getByText("Autonomy unlocked")).toBeVisible()
    await expect(screen.getByText("Blocked by founder decision")).toHaveCount(2)
    await expect(screen.getByText(/Auto-merged/)).toBeHidden()
    await expect(screen.getByText(/^Last probed /)).toBeVisible()

    // Attest one check once: a note, one POST. The row then reads attested and has no button.
    const row = screen.getByRole("listitem").filter({ hasText: target.name })
    await row.getByRole("button", "Attest").tap()
    await row.getByLabel("Note: what you checked").fill("e2e: checked by hand")
    await row.getByRole("button", "Attest now").tap()
    await expect(row).toContainText("Founder attested until")
    await expect(row.getByRole("button", "Attest")).toBeHidden()
    const attested = (await readRepo()).groups
      .flatMap((g) => g.checks)
      .find((c) => c.id === target.id)
    expect(attested).toMatchObject({ status: "pass", source: "attested" })
    const attestations = await api<{ events: { subject: string; detail: { checkId: string } }[] }>(
      "GET",
      "/v1/autonomy/audit?kind=readiness_attested&limit=100",
    )
    expect(
      attestations.events.filter((e) => e.subject === repo && e.detail.checkId === target.id),
    ).toHaveLength(1)

    // Ask for a probe: one request, then the screen says it has not run, and cannot ask again.
    await screen.getByRole("button", "Re-run checks").tap()
    await expect(screen.getByText(/Re-run requested .*; not run yet/)).toBeVisible()
    await expect(screen.getByRole("button", "Re-run checks")).toBeDisabled()
    expect((await readRepo()).probeRequestedAt).not.toBeNull()

    // Ask for a setup: an item and a brief, and the line that nothing has started.
    const gap = screen.getByRole("listitem").filter({ hasText: production.title })
    await gap.getByRole("button", "Request setup").tap()
    await expect(gap.getByRole("link", /^FAC-\d+$/)).toBeVisible()
    await expect(gap).toContainText("Nothing has started.")
    await expect(gap).toContainText("agent:build")
    await expect(gap).toContainText("Open a pull request only")
    await expect(gap).not.toContainText("Creating this item starts nothing")
    await expect(gap.getByRole("button", "Request setup")).toBeHidden()
    const after = await readRepo()
    const open = after.setups.find((s) => s.checkId === "e2e_on_production")?.open as {
      itemId: string
    } | null
    if (!open) throw new Error("hq lists no open setup after the request")
    const setupItem = await api<{ state: string; attemptList: unknown[] }>(
      "GET",
      `/v1/work-items/${open.itemId}`,
    )
    expect(setupItem.attemptList).toHaveLength(0)
    expect(setupItem.state).toBe("triage")

    // The item that reached review: the merge gate note says what hq's verdict says.
    const verdict = await api<{ requires: string; tier: string; reasons: string[] }>(
      "GET",
      `/v1/work-items/${issue.itemId}/merge-verdict`,
    )
    expect(verdict.requires).toBe("founder")
    await app.open(`/app/work/${issue.displayId}`)
    const panel = screen.getByRole("region", `PR #${PR_NUMBER}`)
    await expect(panel).toBeVisible()
    await expect(panel).toContainText(`A founder merges this: ${verdict.reasons.join("; ")}`)
    await expect(panel).toContainText("Founder decides.")
    await expect(panel).toContainText("Auto-merge by policy is off: hq merges nothing on its own.")
    await expect(panel).not.toContainText("will merge")

    // The Runner: the kill switch (a founder's own pause and resume, in the browser), then a policy
    // edit: one class at Open PR. Save waits for hq to look at the edit.
    await screen.getByRole("link", "Runner & policy").tap()
    await expect(screen.getByRole("heading", "Runner and policy")).toBeVisible()
    await screen.getByRole("button", "Pause all agents").tap()
    await screen.getByLabel("Note (optional)").fill(pauseNote)
    await screen.getByRole("button", "Pause now").tap()
    await expect(screen.getByRole("button", "Resume agents")).toBeVisible()
    await screen.getByRole("button", "Resume agents").tap()
    await expect(screen.getByRole("button", "Pause all agents")).toBeVisible()

    await screen.getByRole("group", "Level for Sentry error").getByRole("button", "Open PR").tap()
    const save = screen.getByRole("button", "Save changes")
    await expect(save).toBeEnabled()
    await save.tap()
    const saved = await screen.getByText(/^Saved as version \d+\.$/).textContent()
    const version = /(\d+)/.exec(saved ?? "")?.[1]
    if (!version) throw new Error(`no version in "${saved}"`)
    // The change log names that version and the change, before and after.
    const logged = screen
      .getByRole("listitem")
      .filter({ hasText: new RegExp(`Version ${version}(?!\\d)`) })
    await expect(logged).toContainText("autonomy.sentry: observe -> open_pr")
  } catch (error) {
    journeyError = { error }
  }

  // Put hq back: this run's items stopped (a setup item frees its slot), the policy it found.
  try {
    const items = await api<{
      columns: { items: { id: string; repo: string; state: string }[] }[]
    }>("GET", "/v1/work/board")
    const mine = items.columns.flatMap((c) => c.items).filter((i) => i.repo === repo)
    for (const item of mine) {
      if (item.state === "done" || item.state === "stopped") continue
      await api("POST", `/v1/work-items/${item.id}/stop`)
    }
  } catch (error) {
    cleanup.push(`stopping this run's items: ${error instanceof Error ? error.message : error}`)
  }
  try {
    // Resume only a pause this run provably made; anything else is left in place and fails the run.
    const verdict = pauseVerdict((await api<PolicyReply>("GET", "/v1/autonomy/policy")).pause, {
      notes: [SEED_PAUSE_NOTE, pauseNote],
      notBefore: startedAt,
    })
    if (verdict.action === "resume") await api("POST", "/v1/autonomy/resume")
    if (verdict.action === "report") cleanup.push(verdict.message)
    const now = await api<PolicyReply>("GET", "/v1/autonomy/policy")
    if (canonical(now.policy) !== canonical(before.policy)) {
      await api("POST", "/v1/autonomy/policy", {
        baseVersion: now.version,
        policy: before.policy,
        note: "e2e: the policy this run found",
      })
    }
  } catch (error) {
    cleanup.push(`restoring the policy: ${error instanceof Error ? error.message : error}`)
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
