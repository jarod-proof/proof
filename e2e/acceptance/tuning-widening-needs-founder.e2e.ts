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
  EXPERIMENT_PREFIXES,
  errorCode,
  experimentByTitle,
  fakeAgent,
  founderClient,
  openAppAsFounder,
  revertLiveExperiments,
  runTag,
  seedMergedItems,
  sweep,
} from "./support"

const PATH = "attempts.perDay"
const PREFIX = "Acceptance widening "

// Phase 7 acceptance on a deployed org: an experiment that would widen autonomy cannot be kept
// without a founder. A founder starts, in the browser, one more attempt per day than is stored,
// with a window of one item, the primary measure "Human touches per item" (no resolved item on
// the org: no data, so a founder decides) and the guardrail "Still resolved after 24 h" (no data,
// so it cannot trip), and confirms the widening ("Create widening experiment"). `fakeAgent` makes
// one merged item and the founder asks for its revert, so the item is reopened and the window of
// one item is full. The agent's key runs the sweep: it leaves the experiment awaiting a founder
// (it can never keep a widening), a second sweep changes nothing, and the key is FORBIDDEN on
// deciding it. /app/approvals shows the card under "Tuning decisions"; the founder presses Keep
// once (and confirms "Keep the widening"): hq has it kept by a founder, the policy still holds the
// widened value, and a second keep is refused as already decided. The journey puts attempts per
// day back as it found it (`restorePolicy`) and stops its item through the founder.
//
// The experiment sweep is global: the deployed schedule may park the experiment before the
// journey's own sweep, so the journey asserts the end state, and the sweep's own list only while
// the experiment was still running when the call went out.
//
// What this journey cannot show on a real org: who kept it. hq stores the founder's account on the
// experiment row and its event, but no operation reads it back (the experiment view carries the
// decision, not the decider), so the journey asserts the decision `kept_founder` and that only a
// founder's session could make it, and hq's own tests pin the account.
//
// Whole-app safety: "Auto-merged by policy" is on neither /app/tuning nor /app/approvals.
//
// The journey ends with no live experiment, attempts per day as it found it, and its item stopped.
// It makes no sign-in of its own: the founder's session is the one `founderClient` keeps.
test("an experiment that would widen autonomy cannot be kept without a founder", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("tuning-widening-needs-founder")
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
  const widened = found + 1

  let journeyError: { error: unknown } | null = null
  try {
    // The founder starts a widening in the browser: the second confirmation is the dialog.
    await openAppAsFounder(app, browser, screen, "/tuning")
    await expect(screen.getByRole("heading", "Tuning")).toBeVisible()
    // Whole-app safety: the founders have not decided auto-merge by policy, so no screen says so.
    await expect(screen.getByText("Auto-merged by policy", { exact: false })).toHaveCount(0)
    await createExperimentOnScreen(screen, {
      title,
      hypothesis: "One more attempt a day loses no merged work",
      path: PATH,
      value: widened,
      guardrail: "Still resolved after 24 h",
      items: 1,
      widening: true,
    })
    const card = screen.getByRole("article", title)
    await expect(card).toBeVisible()
    await expect(card.getByText("Running")).toBeVisible()
    const started = await experimentByTitle(founder, title)
    expect(started).toMatchObject({ status: "running", widening: true, decision: null })
    expect(started.changeText).toBe(`${PATH} ${found} to ${widened}`)
    expect((await autonomyOf(founder)).policy.attempts.perDay).toBe(widened)

    // One merged item, and the founder asks for its revert: reopened, the one-item window is full.
    const [work] = await seedMergedItems(agent, 1)
    const revert = await founder.post(`/v1/work-items/${work?.itemId}/revert-request`, {})
    expect(revert.status).toBe(200)
    expect(revert.json.state).toBe("reopened")

    // The agent's key runs the sweep: a widening is never kept by it. It waits for a founder.
    const live = (await experimentByTitle(founder, title)).status === "running"
    const first = await sweep(key)
    if (live) expect(first.awaitingFounder).toContain(started.id)
    for (const list of [first.kept, first.reverted, first.superseded, first.revertFailed]) {
      expect(list).not.toContain(started.id)
    }
    const waiting = await experimentByTitle(founder, title)
    expect(waiting).toMatchObject({ status: "awaiting_founder", decision: null, widening: true })
    const policyThen = await autonomyOf(founder)
    expect(policyThen.policy.attempts.perDay).toBe(widened)

    // A second sweep changes nothing: the same status, the same policy version.
    const second = await sweep(key)
    for (const list of [
      second.awaitingFounder,
      second.kept,
      second.reverted,
      second.superseded,
      second.revertFailed,
    ]) {
      expect(list).not.toContain(started.id)
    }
    const unchanged = await experimentByTitle(founder, title)
    expect(unchanged).toMatchObject({ status: "awaiting_founder", decision: null })
    // The deadline did not move: the second sweep did not park it again.
    expect(typeof waiting.expiresAt).toBe("string")
    expect(unchanged.expiresAt).toBe(waiting.expiresAt)
    expect((await autonomyOf(founder)).version).toBe(policyThen.version)

    // The agent's key cannot keep it, or revert it.
    for (const decision of ["keep", "revert"]) {
      const refused = await key.post(`/v1/experiments/${started.id}/decision`, { decision })
      expect(refused.status, decision).toBe(403)
      expect(errorCode(refused), decision).toBe("FORBIDDEN")
    }
    expect(await experimentByTitle(founder, title)).toMatchObject({ status: "awaiting_founder" })

    // /app/approvals: the card under Tuning decisions; one Keep, confirmed, and it is gone.
    await openAppAsFounder(app, browser, screen, "/approvals")
    await expect(screen.getByRole("heading", "Approvals")).toBeVisible()
    await expect(screen.getByText("Auto-merged by policy", { exact: false })).toHaveCount(0)
    const decisions = screen.getByRole("region", "Tuning decisions", { exact: false })
    const waitingCard = decisions.getByRole("article", title, { exact: false })
    await expect(waitingCard).toBeVisible()
    await expect(waitingCard).toContainText("Waiting for a founder")
    await expect(waitingCard).toContainText("unless you keep it")
    await waitingCard.getByRole("button", "Keep").tap()
    await waitingCard.getByRole("button", "Keep the widening").tap()
    await expect(screen.getByText(`Kept: ${title}.`)).toBeVisible()
    await expect(waitingCard).toBeHidden()

    // hq: kept by a founder, no new policy version, the widened value stays.
    expect(await experimentByTitle(founder, title)).toMatchObject({
      status: "kept",
      decision: "kept_founder",
    })
    const policyNow = await autonomyOf(founder)
    expect(policyNow.version).toBe(policyThen.version)
    expect(policyNow.policy.attempts.perDay).toBe(widened)
    // Once: a second keep is refused as already decided, and the sweep leaves it kept.
    const again = await founder.post(`/v1/experiments/${started.id}/decision`, {
      decision: "keep",
    })
    expect(again.status).toBe(409)
    expect(errorCode(again)).toBe("CONFLICT")
    await sweep(key)
    expect(await experimentByTitle(founder, title)).toMatchObject({ status: "kept" })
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
