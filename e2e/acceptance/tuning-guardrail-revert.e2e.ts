import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  autonomyOf,
  claimRun,
  createExperimentOnScreen,
  endTuning,
  errorCode,
  experimentByTitle,
  fakeAgent,
  EXPERIMENT_PREFIXES,
  founderClient,
  LIVE_EXPERIMENT,
  openAppAsFounder,
  policyChangesOf,
  revertLiveExperiments,
  runTag,
  seedMergedItems,
  sweep,
  sdlcOf,
  tileOf,
  tuningOf,
} from "./support"

const PATH = "attempts.perDay"
const PREFIX = "Acceptance guardrail "

// Phase 7 acceptance on a deployed org: an experiment that trips its guardrail reverts on its own.
// A founder starts, in the browser, a narrower attempts per day (half of what is stored) with the
// guardrail "Change failure rate", the primary measure "Human touches per item" (no resolved item
// on the org: no data) and a window of 3 items. `fakeAgent` (the agent's key, no model) then makes
// three items on a synthetic repository, each merged, and the founder asks for a revert of one:
// one change failure over three merges, which is 33.3 against the guardrail's limit (10 unless a
// founder changed it) with n 3. The org's SDLC range holds earlier runs' merges too, so that is
// read as what the three merges and the one revert add to hq's own change failure rate (its
// numerator and its sample), and hq says the guardrail of the experiment is tripped. The agent's
// key runs the sweep: it puts the old value back (the experiment's reverted, and the newest policy
// version is by `system:tuning`), and /app/tuning shows the change log entry "Reverted: a
// guardrail tripped" with the value change. The agent's key is FORBIDDEN on keeping, reverting
// and starting an experiment.
//
// The experiment sweep is global: the deployed schedule may revert the experiment between the
// journey's last read and its own sweep call, so what is asserted is the end state, and the sweep's
// own list only while the experiment was still live when the call went out.
//
// Attempts per day is halved (to 20 of 40) for these seconds and the three items make six attempts:
// the day's count plus 6 must not pass 20, so a re-run on the same UTC day is refused once the
// day's count is above 14 (see WHAT THE PHASE 7 JOURNEYS SPEND AND CHANGE in support.ts). No
// operation of hq reports the day's count, so the journey cannot check the headroom first: hq's
// own refusal of the start is what names it, and the count is checked by hand before a run. The
// journey ends with no live experiment and
// attempts per day as it found it, and stops its items through the founder. It makes no sign-in of
// its own: the founder's session is the one `founderClient` keeps.
test("an experiment that trips its guardrail reverts on its own", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("tuning-guardrail-revert")
  assertAppIsHq(app)
  const founder = await founderClient()
  const key = agentClient()
  const agent = fakeAgent(key)
  const title = `${PREFIX}${runTag()}`

  // A trial an earlier run left live (either journey's) holds the attempts-per-day lock: end it
  // first, so the value read next is the policy's own and not a trial's.
  const leftover = await revertLiveExperiments(founder, EXPERIMENT_PREFIXES)
  if (leftover.length > 0) throw new Error(leftover.join("; "))
  const found = (await autonomyOf(founder)).policy.attempts.perDay
  const narrower = Math.floor(found / 2)
  if (narrower < 1 || narrower >= found) {
    throw new Error(`attempts per day is ${found}: there is no narrower value to try`)
  }

  let journeyError: { error: unknown } | null = null
  try {
    const before = tileOf(await sdlcOf(founder, "7d"), "changeFailRate")
    const sampleBefore = before.state === "value" ? (before.n ?? 0) : 0
    const failedBefore =
      before.state === "value" && before.value !== null && before.n !== null
        ? Math.round((before.value * before.n) / 100)
        : 0

    // The founder starts it in the browser: a narrowing, so one confirmation-free click.
    await openAppAsFounder(app, browser, screen, "/tuning")
    await expect(screen.getByRole("heading", "Tuning")).toBeVisible()
    await createExperimentOnScreen(screen, {
      title,
      hypothesis: "A tighter daily cap loses no merged work",
      path: PATH,
      value: narrower,
      guardrail: "Change failure rate",
      items: 3,
    })
    const running = screen.getByRole("article", title)
    await expect(running).toBeVisible()
    await expect(running.getByText("Running")).toBeVisible()
    const started = await experimentByTitle(founder, title)
    expect(started).toMatchObject({ status: "running", widening: false, decision: null })
    expect(started.changeText).toBe(`${PATH} ${found} to ${narrower}`)
    expect(started.guardrails.map((g) => g.id)).toEqual(["changeFailRate"])
    // The guardrail's limit is the policy's own, and the three merges and one failure beat it.
    const limit = (await tuningOf(founder)).guardrails.changeFailRate?.limit ?? Number.NaN
    expect(started.guardrails[0]?.text).toContain(`under ${limit}`)
    expect((1 / 3) * 100).toBeGreaterThan(limit)
    expect((await autonomyOf(founder)).policy.attempts.perDay).toBe(narrower)

    // The agent's key can sweep and read, and can start, keep or revert nothing.
    const kept = await key.post(`/v1/experiments/${started.id}/decision`, { decision: "keep" })
    expect(kept.status).toBe(403)
    expect(errorCode(kept)).toBe("FORBIDDEN")
    const reverted = await key.post(`/v1/experiments/${started.id}/decision`, {
      decision: "revert",
    })
    expect(reverted.status).toBe(403)
    expect(errorCode(reverted)).toBe("FORBIDDEN")
    const created = await key.post("/v1/experiments", {
      title: `${title} by the key`,
      hypothesis: "The key cannot start one",
      changes: [{ path: PATH, after: narrower - 1 }],
      primaryMetric: "touchesPerItem",
      guardrails: [{ id: "changeFailRate" }],
      window: { kind: "items", n: 3 },
    })
    expect(created.status).toBe(403)
    expect(errorCode(created)).toBe("FORBIDDEN")
    expect(
      (await tuningOf(founder)).experiments.filter((e) => e.title.startsWith(title)),
    ).toHaveLength(1)

    // Three merged items, and the founder asks for a revert of one of them.
    const works = await seedMergedItems(agent, 3)
    const revert = await founder.post(`/v1/work-items/${works[0]?.itemId}/revert-request`, {})
    expect(revert.status).toBe(200)
    expect(revert.json.state).toBe("reopened")

    // hq: one change failure over three more merges, and the experiment's guardrail is tripped.
    const after = tileOf(await sdlcOf(founder, "7d"), "changeFailRate")
    expect(after.state).toBe("value")
    expect(after.n).toBe(sampleBefore + 3)
    const rate = (failedBefore + 1) / (sampleBefore + 3)
    // hq rounds to one decimal, so the earlier numerator read back from it is within 0.05 of a
    // percent per earlier merge: the value is within that spread of the expected one, and exact on
    // an empty range.
    const spread = (0.05 * sampleBefore) / (sampleBefore + 3) + 0.05 + 1e-9
    expect(Math.abs((after.value ?? Number.NaN) - rate * 100)).toBeLessThanOrEqual(spread)
    const tripped = await experimentByTitle(founder, title)
    if (LIVE_EXPERIMENT.includes(tripped.status)) {
      expect(tripped.guardrails[0]).toMatchObject({ id: "changeFailRate", state: "breached" })
      // And the screen says so (the page is read again).
      await browser.reload()
      await expect(screen.getByRole("heading", "Tuning")).toBeVisible()
      await expect(
        screen.getByRole("article", title).getByText("(tripped)", { exact: false }),
      ).toBeVisible()
    }

    // The agent's key runs the sweep: the experiment is put back.
    // The status is read again right before the call: the list is only asserted for a trial that
    // was still live when the call went out (the deployed schedule may have decided it).
    const stillLive = LIVE_EXPERIMENT.includes((await experimentByTitle(founder, title)).status)
    const swept = await sweep(key)
    if (stillLive) expect(swept.reverted).toContain(started.id)
    expect(swept.kept).not.toContain(started.id)
    const done = await experimentByTitle(founder, title)
    expect(done).toMatchObject({ status: "reverted", decision: "reverted_guardrail" })
    const policy = await autonomyOf(founder)
    expect(policy.policy.attempts.perDay).toBe(found)
    expect(policy.updatedBy).toBe("system:tuning")
    const newest = (await policyChangesOf(founder))[0]
    expect(newest).toMatchObject({ version: policy.version, by: "system:tuning" })
    expect(newest?.changes).toEqual(
      expect.arrayContaining([{ path: PATH, before: narrower, after: found }]),
    )

    // The Tuning screen: the finished card and the change log entry, with the guardrail reason.
    await browser.reload()
    await expect(screen.getByRole("heading", "Tuning")).toBeVisible()
    const finished = screen.getByRole("region", "Finished experiments")
    const card = finished.getByRole("article", title)
    await expect(card).toBeVisible()
    // The words are in the card twice, as the chip and as the line under it.
    await expect(card.getByText("Reverted: a guardrail tripped").first()).toBeVisible()
    const logged = screen
      .getByRole("listitem")
      .filter({ hasText: new RegExp(`^Version ${policy.version}\\s*system:tuning`) })
    await expect(logged).toContainText(`Experiment #${done.number}: ${title}`)
    await expect(logged).toContainText("(Reverted: a guardrail tripped)")
    await expect(logged).toContainText(`${PATH}: ${narrower} -> ${found}`)
  } catch (error) {
    journeyError = { error }
  }
  await endTuning(
    founder,
    { prefix: PREFIX, path: PATH, value: found },
    agent.touched,
    journeyError,
  )
})
