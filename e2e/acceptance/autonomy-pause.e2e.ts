import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  auditOf,
  autonomyOf,
  beginAutonomy,
  CLOCK_SKEW_MS,
  claimRun,
  DECIDED_HASH,
  endAutonomy,
  errorCode,
  fakeAgent,
  founderClient,
  openAppAsFounder,
  publicText,
  runTag,
  workItemOf,
  workRepo,
} from "./support"

// What the founders have not decided. None of these exist while their decision is off.
const CONDITIONAL_OPERATIONS = [
  "run_policy_dispatch",
  "apply_question_defaults",
  "evaluate_merge_facts",
  "record_policy_merge",
]
const CONDITIONAL_PATHS = ["/v1/autonomy/policy-dispatch", "/v1/autonomy/merge-evaluations"]

// Phase 5 acceptance on a deployed org: the kill switch, and that an auto-merge is impossible
// while its decision is off. An item of a synthetic repository (`workRepo()`) gets its
// investigation from the agent's key (`fakeAgent`: attempt 1 of 2). A founder then pauses all
// agents in the browser with a note that carries the run's tag; while paused, the key's
// `start_attempt` of the fix is refused with `Policy:`, leaves one `action_refused` audit row and
// no attempt row, and the key gets 403 on `pause_agents` and `resume_agents`. The founder resumes in
// the browser, the pill and the button follow, and the fix then starts (attempt 2 of 2) and opens a
// pull request. With the shipped decisions: the four conditional operations are in no registry
// (OpenAPI, llms.txt, MCP), `decisionsHash` is the committed literal's, `get_merge_verdict` says a
// founder merges it, and after `run_verification_sweep` the merge approval is still pending, the
// pull request open and unmerged.
//
// A pause is a founder's kill switch. The journey pauses with a note of its own (`acceptance <tag>`)
// and lifts only a pause with that note that began no earlier than its own (`endAutonomy`); a pause
// already on when it starts stops the journey, and any other pause at its end is left in place and
// reported. Every assertion is about an end state: org B's deployed work-sweep (every 30 minutes)
// may run in the middle, and refuses nothing the journey needs while the agents run. The journey
// restores the policy it found, stops its item through the founder and makes no sign-in of its own.
test("Pause all agents stops dispatch with an audit row, only a founder can pause or resume, and an auto-merge is impossible while the decision is off", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("autonomy-pause")
  assertAppIsHq(app)
  const founder = await founderClient()
  const key = agentClient()
  const agent = fakeAgent(key)
  const tag = runTag()
  const repo = workRepo()
  const title = `Acceptance pause ${repo.slice(repo.indexOf("/") + 1)}`
  const pauseNote = `acceptance ${tag}`

  let run: Awaited<ReturnType<typeof beginAutonomy>> | null = null
  let journeyError: { error: unknown } | null = null
  try {
    run = await beginAutonomy(founder, tag)

    // The agent's side: a signal and its investigation. Dispatch works while nothing is paused.
    const work = await agent.signal({ repo, issue: 1, title })
    await agent.investigate(work)
    const started = await workItemOf(founder, work.itemId)
    expect(started.attemptList.map((a) => `${a.kind}:${a.result}`)).toEqual([
      "investigate:investigated",
    ])

    // The browser: Pause all agents asks first (nothing is sent by the first click), then the
    // founder's note and Pause now. The button and the header's pill follow.
    await openAppAsFounder(app, browser, screen, "/runner")
    await expect(screen.getByRole("heading", "Runner and policy")).toBeVisible()
    // The heading shows while the screen still loads, and the screen's first paint replaces the
    // header's controls: press nothing before the policy editor (it needs hq's answer) is there.
    await expect(screen.getByRole("region", "Budgets per attempt")).toBeVisible()
    run.pause = {
      note: pauseNote,
      notBefore: new Date(run.startedAt.getTime() - CLOCK_SKEW_MS),
    }
    await screen.getByRole("button", "Pause all agents").tap()
    expect((await autonomyOf(founder)).pause.paused).toBe(false)
    await screen.getByLabel("Note (optional)").fill(pauseNote)
    await screen.getByRole("button", "Pause now").tap()
    await expect(screen.getByRole("button", "Resume agents")).toBeVisible()
    await expect(screen.getByRole("button", "Pause all agents")).toHaveCount(0)
    await expect(screen.getByText("Agents paused", { exact: true })).toBeVisible()
    const paused = await autonomyOf(founder)
    expect(paused.pause).toMatchObject({ paused: true, note: pauseNote, by: founder.userId })
    expect(paused.autopilot.on).toBe(false)
    run.pause = { note: pauseNote, notBefore: new Date(paused.pause.since as string) }
    const pausedRows = (await auditOf(founder, "paused")).filter((row) =>
      (row.message ?? "").includes(pauseNote),
    )
    expect(pausedRows).toHaveLength(1)
    expect(pausedRows[0]).toMatchObject({ actorType: "founder", actorId: founder.userId })

    // While paused, the agent's start of the fix is refused, once in the audit and not at all in
    // the item's attempts. Nothing the agent says lifts it, and only a founder pauses or resumes.
    const refused = await key.post(`/v1/work-items/${work.itemId}/attempts`, {
      kind: "fix",
      externalRef: `${work.branch}:fix`,
      attemptLimit: 3,
    })
    expect(refused.status).toBe(403)
    expect(errorCode(refused)).toBe("FORBIDDEN")
    expect((refused.json.error as { message?: string }).message).toMatch(/^Policy: /)
    const unchanged = await workItemOf(founder, work.itemId)
    expect(unchanged.attemptList).toHaveLength(1)
    const refusals = (await auditOf(founder, "action_refused")).filter(
      (row) => row.subject === work.itemId || row.subject === work.displayId,
    )
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatchObject({ actorType: "agent", reason: "paused" })
    const asked = await key.mcp("check_attempt_start", {})
    expect(asked.json).toMatchObject({ allowed: false, reason: "paused" })
    for (const [what, path] of [
      ["pause_agents", "/v1/autonomy/pause"],
      ["resume_agents", "/v1/autonomy/resume"],
    ] as const) {
      const forbidden = await key.post(path, { note: `acceptance ${tag}: the key` })
      expect(forbidden.status, what).toBe(403)
      expect(errorCode(forbidden), what).toBe("FORBIDDEN")
    }
    expect((await autonomyOf(founder)).pause).toMatchObject({ paused: true, note: pauseNote })

    // The browser resumes: the button, the pill and hq follow, with an audit row of the founder's.
    await screen.getByRole("button", "Resume agents").tap()
    await expect(screen.getByRole("button", "Pause all agents")).toBeVisible()
    await expect(screen.getByRole("button", "Resume agents")).toHaveCount(0)
    await expect(screen.getByText("Agents paused", { exact: true })).toHaveCount(0)
    expect((await autonomyOf(founder)).pause.paused).toBe(false)
    const resumedRows = (await auditOf(founder, "resumed")).filter(
      (row) =>
        row.actorId === founder.userId &&
        Date.parse(row.at) >= Date.parse(paused.pause.since as string),
    )
    expect(resumedRows.length).toBeGreaterThanOrEqual(1)

    // Dispatch works again: the fix starts, opens a pull request and reaches review.
    await agent.fix(work)
    const review = await workItemOf(founder, work.itemId)
    expect(review.state).toBe("review")
    expect(review.attemptList.map((a) => `${a.kind}:${a.result}`)).toEqual([
      "investigate:investigated",
      "fix:approved",
    ])

    // The shipped decisions: what the founders have not decided is nowhere in hq's registries,
    // and hq's hash of their decisions is the committed literal's.
    const open = await publicText("/openapi.json")
    const llms = await publicText("/llms.txt")
    expect([open.status, llms.status]).toEqual([200, 200])
    const tools = await key.mcpTools()
    expect(open.text).toContain("pause_agents")
    expect(llms.text).toContain("pause_agents")
    expect(tools).toContain("get_autonomy_policy")
    for (const name of CONDITIONAL_OPERATIONS) {
      expect(open.text, `OpenAPI has ${name}`).not.toContain(name)
      expect(llms.text, `llms.txt has ${name}`).not.toContain(name)
      expect(tools, `MCP has ${name}`).not.toContain(name)
    }
    for (const path of CONDITIONAL_PATHS) {
      expect(open.text, `OpenAPI has ${path}`).not.toContain(path)
    }
    const decided = await autonomyOf(key)
    expect(decided.decisionsHash).toBe(DECIDED_HASH)
    expect(decided.decisions).toMatchObject({
      autoDispatch: false,
      autoMerge: false,
      defaultAfterTimeout: false,
    })
    expect(decided.autopilot.on).toBe(false)
    expect(decided.policy.flags).toMatchObject({
      autoDispatch: false,
      autoMergeByPolicy: false,
      defaultAfterTimeout: false,
    })

    // hq's verdict on the merge of the agent's pull request: a founder decides it, and nothing
    // the sweep does approves it or merges it.
    const verdict = await key.get(`/v1/work-items/${work.itemId}/merge-verdict`)
    expect(verdict.status).toBe(200)
    expect(verdict.json).toMatchObject({
      requires: "founder",
      autoMergeEnabled: false,
      policyMerged: null,
    })
    expect((verdict.json.reasons as string[]).length).toBeGreaterThan(0)
    const swept = await agent.sweep()
    expect(swept.status).toBe(200)
    const after = await workItemOf(founder, work.itemId)
    expect(after.state).toBe("review")
    expect(after.mergeApproval).toMatchObject({ status: "pending", decidedBy: null })
    expect(after.pullRequest).toMatchObject({ state: "open", mergedAt: null })
    expect((await key.get(`/v1/work-items/${work.itemId}/merge-verdict`)).json).toMatchObject({
      requires: "founder",
    })
  } catch (error) {
    journeyError = { error }
  }
  if (run === null) throw (journeyError as { error: unknown }).error
  await endAutonomy(founder, run, agent.touched, journeyError)
})
