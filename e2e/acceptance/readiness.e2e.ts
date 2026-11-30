import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  auditOf,
  beginAutonomy,
  claimRun,
  endAutonomy,
  errorCode,
  fakeAgent,
  founderClient,
  openAppAsFounder,
  READINESS_ATTEST_ORDER,
  READINESS_REPO,
  READINESS_REPO_CAP,
  READINESS_RESULTS,
  readinessOf,
  runTag,
  workItemOf,
} from "./support"

const DAY_MS = 86_400_000

// Phase 5 acceptance on a deployed org: readiness. The agent's key records what a probe finds for
// ONE fixed repository (`READINESS_REPO`: hq keeps results for five repos for good, so a repo per
// run would use them up; results are append-only and the newest win, so every run records its own
// and asserts what hq reports after it). A founder then opens /app/readiness: the four groups and
// their ten checks, the passing tile, and the unlock rows with every auto-merge row blocked by the
// founders' decision; attests one check that is not passing (a founder's word turns it into a pass
// until its date, the page and hq say so, one audit row); and asks for a setup, which on org B (hq
// dispatches from labels) makes the item `Readiness setup: ...`, shows the brief and that nothing
// has started, and creates no attempt. A second request for another gap, made from a page that had
// loaded before an open request existed, shows hq's conflict. The agent's key gets 403 on the
// attestation, the probe request and the setup.
//
// A real probe schedule (every 30 minutes) records results for the org's own factory repository
// only, never for this one, so nothing changes under the journey; every assertion is about an end
// state anyway. It starts no attempt: the setup items are the founder's tracker in label mode (the
// claim-mode branch is not reachable on org B and is covered by hq's own tests, so the journey
// fails, saying so, if hq dispatches). Its work items (the signal that makes hq know the repo and
// the setup items) are stopped at the end, through the founder; a setup left open by an earlier
// run that did not finish is stopped first, since hq allows one open setup per gap. The attestation
// stays for its 30 days: a later run attests the next check (`READINESS_ATTEST_ORDER`, four in all;
// the two undo checks are never attested by a script: that attestation is the human gate of every
// auto-merge unlock, and the note says plainly that the journey made it, not a hand check).
test("the fake agent records probe results, the founder sees the groups and unlocks, attests a check and requests a setup", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("readiness")
  assertAppIsHq(app)
  const founder = await founderClient()
  const key = agentClient()
  const agent = fakeAgent(key)
  const tag = runTag()
  const note = `recorded by the acceptance journey ${tag}; not a hand check`
  const made: string[] = []

  let run: Awaited<ReturnType<typeof beginAutonomy>> | null = null
  let journeyError: { error: unknown } | null = null
  try {
    run = await beginAutonomy(founder, tag)
    const board = await founder.get("/v1/work/board")
    expect(board.json.dispatch, "org B's hq dispatches from labels").toBe("label")

    // hq keeps results for five repos at most: this journey's repo is one of them, or it needs room.
    const holding = (await readinessOf(founder)).filter((repo) => repo.probedAt !== null)
    if (
      !holding.some((repo) => repo.repo === READINESS_REPO) &&
      holding.length >= READINESS_REPO_CAP
    ) {
      throw new Error(
        `hq already keeps readiness results for ${holding.length} repos (${holding.map((r) => r.repo).join(", ")}), ` +
          `the most it holds, and none is ${READINESS_REPO}: the journey cannot record its own, and the cap is not its to change`,
      )
    }

    // hq knows a repo once a work item names it: the agent's signal on this one. A leftover open
    // setup of an earlier run that did not finish is stopped, since hq allows one per gap.
    const work = await agent.signal({
      repo: READINESS_REPO,
      issue: Math.floor(Date.now() / 1000),
      title: `Acceptance readiness ${tag}`,
    })
    for (const setup of (await readinessOf(founder, READINESS_REPO))[0]?.setups ?? []) {
      if (setup.open === null) continue
      const stopped = await founder.post(`/v1/work-items/${setup.open.itemId}/stop`, {})
      expect(stopped.status, `stopping the leftover setup ${setup.open.displayId}`).toBe(200)
    }

    // The agent's side: one probe run's results, as the shipped agent records them.
    const recorded = await key.post("/v1/readiness/results", {
      repo: READINESS_REPO,
      results: READINESS_RESULTS,
    })
    expect(recorded.status, JSON.stringify(recorded.json)).toBe(200)
    expect(recorded.json.recorded).toBe(READINESS_RESULTS.length)

    // hq's reading: the newest results win. A pass or a missing a probe just recorded is what the
    // check is; anything else is what was recorded, or a pass a founder attested in an earlier run.
    const before = (await readinessOf(founder, READINESS_REPO))[0]
    if (before === undefined) throw new Error(`hq does not know ${READINESS_REPO} after a signal`)
    const checks = before.groups.flatMap((group) => group.checks)
    expect(before.groups).toHaveLength(4)
    expect(checks).toHaveLength(10)
    for (const result of READINESS_RESULTS) {
      const check = checks.find((c) => c.id === result.checkId)
      if (check === undefined) throw new Error(`hq has no check ${result.checkId}`)
      if (result.status === "pass" || result.status === "missing") {
        expect(check, result.checkId).toMatchObject({ status: result.status, source: "probe" })
      } else if (check.source === "attested") {
        expect(check, result.checkId).toMatchObject({ status: "pass", attestable: true })
      } else {
        expect(check, result.checkId).toMatchObject({ status: result.status, source: "probe" })
      }
    }
    expect(before.passing).toBe(checks.filter((c) => c.status === "pass").length)
    expect(before.passing).toBeGreaterThanOrEqual(2)
    // Readiness is evidence: every auto-merge row is blocked by the founders' decision.
    const autoMerge = before.unlocks.filter((row) => row.level.startsWith("auto_merge"))
    expect(autoMerge.length).toBeGreaterThan(0)
    expect(autoMerge.every((row) => row.blockedByDecision)).toBe(true)

    // The check a founder attests: the first of the order that is not passing yet.
    const target = READINESS_ATTEST_ORDER.map((id) => checks.find((c) => c.id === id)).find(
      (c) => c !== undefined && c.attestable && c.status !== "pass",
    )
    if (target === undefined) {
      throw new Error(
        `every check this journey attests (${READINESS_ATTEST_ORDER.join(", ")}) holds a founder's ` +
          "attestation that has not run out (they last 30 days, so four runs fit in them; a script never attests " +
          "the two undo checks): run it again when one has",
      )
    }
    const gap = before.setups.find((setup) => setup.checkId === "e2e_on_production")
    const journey = before.setups.find((setup) => setup.journeyId !== null)
    if (gap === undefined || journey === undefined) {
      throw new Error(`hq offers no setup for the production e2e gap and an uncovered journey`)
    }

    // The screen: the groups, the checks, the tiles and the unlocks as hq reports them. A check's
    // row holds its name and its static line (the unlock rows name checks too, without the line).
    const rowOf = (check: { name: string; detail: string }) =>
      screen.getByRole("listitem").filter({ hasText: check.name }).filter({ hasText: check.detail })
    await openAppAsFounder(app, browser, screen, "/readiness")
    await expect(screen.getByRole("heading", "Readiness")).toBeVisible()
    if ((await readinessOf(founder)).length > 1) {
      await screen.getByRole("button", new RegExp(`^${READINESS_REPO} · `)).tap()
    }
    for (const group of before.groups) {
      await expect(screen.getByRole("heading", group.name)).toBeVisible()
      for (const check of group.checks) {
        await expect(rowOf(check)).toBeVisible()
      }
    }
    await expect(screen.getByText(`${before.passing} of 10`, { exact: true })).toBeVisible()
    await expect(screen.getByText("Autonomy unlocked")).toBeVisible()
    await expect(screen.getByText("Blocked by founder decision")).toHaveCount(autoMerge.length)
    await expect(screen.getByText("Auto-merged", { exact: false })).toHaveCount(0)

    // The founder's attestation: a note, one confirmation, and the check passes until its date.
    const seqBefore = Math.max(
      0,
      ...(await auditOf(founder, "readiness_attested")).map((r) => r.seq),
    )
    const row = rowOf(target)
    await row.getByRole("button", "Attest").tap()
    await row.getByLabel("Note: what you checked").fill(note)
    await row.getByRole("button", "Attest now").tap()
    await expect(row).toContainText("Founder attested until")
    await expect(row.getByRole("button", "Attest")).toHaveCount(0)
    const attested = (await readinessOf(founder, READINESS_REPO))[0]
    const now = attested?.groups.flatMap((group) => group.checks).find((c) => c.id === target.id)
    expect(now).toMatchObject({ status: "pass", source: "attested" })
    const until = Date.parse(now?.expiresAt ?? "") - Date.now()
    expect(until).toBeGreaterThan(29 * DAY_MS)
    expect(until).toBeLessThan(31 * DAY_MS)
    expect(attested?.passing).toBe(before.passing + 1)
    await expect(screen.getByText(`${before.passing + 1} of 10`, { exact: true })).toBeVisible()
    const attestations = (await auditOf(founder, "readiness_attested")).filter(
      (event) =>
        event.seq > seqBefore &&
        event.subject === READINESS_REPO &&
        event.detail?.checkId === target.id,
    )
    expect(attestations).toHaveLength(1)
    expect(attestations[0]).toMatchObject({ actorType: "founder", actorId: founder.userId })

    // The founder's setup request: an item, its brief, the line that nothing has started, no attempt.
    const setupRow = screen.getByRole("listitem").filter({ hasText: gap.title })
    await setupRow.getByRole("button", "Request setup").tap()
    await expect(setupRow.getByRole("link", /^FAC-\d+$/)).toBeVisible()
    await expect(setupRow).toContainText("Nothing has started.")
    await expect(setupRow).toContainText("agent:build")
    await expect(setupRow).toContainText("Open a pull request only")
    await expect(setupRow.getByRole("button", "Request setup")).toHaveCount(0)
    const opened = (await readinessOf(founder, READINESS_REPO))[0]?.setups.find(
      (setup) => setup.checkId === gap.checkId && setup.journeyId === null,
    )?.open
    if (!opened) throw new Error("hq lists no open setup after the request")
    made.push(opened.itemId)
    const setupItem = await workItemOf(founder, opened.itemId)
    expect(setupItem.title).toMatch(/^Readiness setup: /)
    expect(setupItem.state).toBe("triage")
    expect(setupItem.attemptList).toHaveLength(0)
    expect(setupItem.attempts.used).toBe(0)

    // The second request for a gap that has an open one: this page loaded before it was made, so
    // it still offers the button, and hq answers with the conflict, shown in the row.
    const taken = await founder.post("/v1/readiness/setups", {
      repo: READINESS_REPO,
      checkId: journey.checkId,
      journeyId: journey.journeyId,
    })
    expect(taken.status, JSON.stringify(taken.json)).toBe(200)
    expect(taken.json).toMatchObject({ started: false, dispatch: "label" })
    made.push(taken.json.itemId as string)
    const staleRow = screen.getByRole("listitem").filter({ hasText: journey.title })
    await staleRow.getByRole("button", "Request setup").tap()
    await expect(staleRow.getByRole("alert")).toContainText("A setup for this is already open")
    expect((await workItemOf(founder, taken.json.itemId as string)).attemptList).toHaveLength(0)

    // The agent's key records evidence and can decide nothing about it.
    for (const [what, path, body] of [
      ["attest_readiness_check", "/v1/readiness/attestations", { checkId: target.id, note }],
      ["request_readiness_probe", "/v1/readiness/probe-requests", {}],
      ["request_readiness_setup", "/v1/readiness/setups", { checkId: gap.checkId }],
    ] as const) {
      const forbidden = await key.post(path, { repo: READINESS_REPO, ...body })
      expect(forbidden.status, what).toBe(403)
      expect(errorCode(forbidden), what).toBe("FORBIDDEN")
    }
    expect((await readinessOf(founder, READINESS_REPO))[0]?.probeRequestedAt).toBe(
      before.probeRequestedAt,
    )
    expect(work.itemId).not.toBe("")
  } catch (error) {
    journeyError = { error }
  }
  if (run === null) throw (journeyError as { error: unknown }).error
  await endAutonomy(founder, run, [...agent.touched, ...made], journeyError)
})
