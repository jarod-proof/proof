import { createProposal } from "@proof/hq/src/data/proposals"
import { specBody } from "@proof/hq/src/data/spec-guard.test.helpers"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { createHqClient, HqError, type SpecFields } from "#lib/hq/client.js"
import { createHqFixture, type HqFixture } from "./hq-fixture.js"

/**
 * The agent's client against hq itself: the real operation registry, auth and ledger on PGlite.
 * A wrong path is a 404, a missing scope a 403, so these also hold the client to the paths
 * hq serves (`/v1/search/entries`, `/v1/proposals`, `/v1/runs`, `/v1/spend/...`).
 */
let hq: HqFixture

beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)

afterAll(async () => {
  await hq.close()
})

describe("the brain", () => {
  test("proposeEntry creates a pending proposal and writes no entry", async () => {
    const proposed = await hq.client.proposeEntry({
      kind: "fact",
      slug: "pricing",
      title: "Pricing",
      body: { text: "Our price is $49 a seat." },
      reason: "Said in Slack",
    })
    expect(proposed.status).toBe("pending")
    expect(await hq.client.searchEntries({ query: "price seat" })).toEqual([])
    const pending = await hq.asFounder("GET", "/v1/proposals?status=pending")
    expect(pending.body.proposals?.map((p) => p.id)).toContain(proposed.proposalId)
  })

  test("searchEntries and getEntry read what a founder approved", async () => {
    const proposed = await hq.client.proposeEntry({
      kind: "playbook",
      slug: "refunds",
      title: "Refunds",
      body: { text: "Refund within thirty days, no questions." },
      reason: "Founders call",
    })
    const decided = await hq.asFounder("POST", `/v1/proposals/${proposed.proposalId}/decision`, {
      decision: "approve",
    })
    expect(decided.status).toBe(200)

    const hits = await hq.client.searchEntries({ query: "refund thirty days" })
    expect(hits.map((hit) => hit.slug)).toContain("refunds")
    const entry = await hq.client.getEntry({ id: hits[0]?.id ?? "" })
    expect(entry.body.text).toContain("thirty days")
    expect(entry.latestVersion).toBe(1)
  })
})

describe("the agent's key", () => {
  test("cannot decide a proposal, edit an entry or grant spend", async () => {
    const proposed = await hq.client.proposeEntry({
      kind: "fact",
      slug: "trust-check",
      title: "Trust check",
      body: { text: "x" },
      reason: "test",
    })
    const decide = await hq.asAgent("POST", `/v1/proposals/${proposed.proposalId}/decision`, {
      decision: "approve",
    })
    expect(decide.status).toBe(403)
    const edit = await hq.asAgent(
      "POST",
      "/v1/entries/00000000-0000-0000-0000-000000000000/versions",
      {
        title: "t",
        body: { text: "x" },
        baseVersion: 1,
      },
    )
    expect(edit.status).toBe(403)
    const grant = await hq.asAgent("POST", "/v1/spend/grants", { amountUsd: 5, reason: "me" })
    expect(grant.status).toBe(403)
    const stillPending = await hq.asFounder("GET", "/v1/proposals?status=pending")
    expect(stillPending.body.proposals?.map((p) => p.id)).toContain(proposed.proposalId)
  })

  test("can ask for a grant, but only up to $25 and ten times a day, and gets nothing granted", async () => {
    hq.newDay()
    const before = (await hq.client.getSpendAllowance()).grantedUsd
    const request = await hq.client.requestSpendGrant({ amountUsd: 5, reason: "a hard question" })
    expect(request).toEqual({
      requestId: expect.any(String),
      amountUsd: 5,
      expiresAt: expect.any(String),
    })
    // The request is the id a card carries; asking granted nothing.
    expect((await hq.client.getSpendAllowance()).grantedUsd).toBe(before)

    const tooMuch = await hq.client
      .requestSpendGrant({ amountUsd: 25.01, reason: "more" })
      .catch((e: unknown) => e)
    expect(tooMuch).toBeInstanceOf(HqError)
    expect((tooMuch as HqError).status).toBe(400)
    for (let i = 1; i < 10; i++)
      await hq.client.requestSpendGrant({ amountUsd: 1, reason: `r${i}` })
    const over = await hq.client
      .requestSpendGrant({ amountUsd: 1, reason: "one too many" })
      .catch((e: unknown) => e)
    expect((over as HqError).code).toBe("RATE_LIMITED")
    expect((over as HqError).status).toBe(429)
  })

  test("a wrong key is refused, and its text is not in the error", async () => {
    const stranger = createHqClient({
      baseUrl: "http://localhost:3100",
      apiKey: "not-a-key-0123456789",
      fetch: hq.fetch,
    })
    const error = await stranger.getSpendAllowance().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(HqError)
    expect((error as HqError).status).toBe(401)
    expect((error as HqError).message).not.toContain("not-a-key")
  })
})

describe("runs and spend", () => {
  test("a run's cost is the sum of what settled and what was recorded against it", async () => {
    hq.newDay()
    const run = await hq.client.recordRun({ task: "chat", trigger: "slack", runner: "eve" })
    const reserved = await hq.client.reserveSpend({ estimateUsd: 0.1, runId: run.id })
    expect("holdId" in reserved).toBe(true)
    if (!("holdId" in reserved)) {
      return
    }
    expect(
      await hq.client.settleSpend({ holdId: reserved.holdId, amountUsd: 0.02, model: "m" }),
    ).toEqual({
      amountUsd: 0.02,
      estimated: false,
    })
    await hq.client.recordSpend({ runId: run.id, source: "build", amountUsd: 0.03, model: "m" })
    await hq.client.finishRun({
      id: run.id,
      outcome: "succeeded",
      summary: { worked: ["turn completed"], failed: [], stop: [] },
    })
    const runs = await hq.asAgent("GET", "/v1/runs")
    const mine = runs.body.runs?.find((r) => r.id === run.id)
    expect(mine?.costUsd).toBeCloseTo(0.05, 4)
  })

  test("a second settle of the same hold is a CONFLICT and records nothing", async () => {
    hq.newDay()
    const reserved = await hq.client.reserveSpend({ estimateUsd: 0.1 })
    if (!("holdId" in reserved)) {
      throw new Error("expected a hold")
    }
    await hq.client.settleSpend({ holdId: reserved.holdId, amountUsd: 0.01, model: "m" })
    const again = await hq.client
      .settleSpend({ holdId: reserved.holdId, amountUsd: 0.01, model: "m" })
      .catch((e: unknown) => e)
    expect(again).toBeInstanceOf(HqError)
    expect((again as HqError).code).toBe("CONFLICT")
    const allowance = await hq.client.getSpendAllowance()
    expect(allowance.spentUsd).toBeCloseTo(0.01, 4)
  })

  test("listProposals, listRuns and getSpendSummary read what hq holds, with the agent's read scope", async () => {
    hq.newDay()
    const proposed = await hq.client.proposeEntry({
      kind: "fact",
      slug: "digest-read",
      title: "Digest read",
      body: { text: "Readable by the agent." },
      reason: "test",
    })
    const pending = await hq.client.listProposals({ status: "pending" })
    const mine = pending.proposals.find((p) => p.id === proposed.proposalId)
    expect(mine).toMatchObject({ title: "Digest read", status: "pending", baseVersion: null })
    expect(pending.nextCursor === null || typeof pending.nextCursor === "string").toBe(true)

    const run = await hq.client.recordRun({ task: "summary-read", trigger: "test", runner: "eve" })
    await hq.client.recordSpend({ runId: run.id, source: "eve", amountUsd: 0.5, model: "m" })
    const runs = await hq.client.listRuns({ limit: 100 })
    expect(runs.runs.find((r) => r.id === run.id)).toMatchObject({
      task: "summary-read",
      costUsd: 0.5,
    })

    // Yesterday is hq's, not the caller's.
    hq.newDay()
    const summary = await hq.client.getSpendSummary()
    expect(summary.totalUsd).toBeCloseTo(0.5, 4)
    expect(summary.bySource).toEqual([{ source: "eve", amountUsd: 0.5 }])
    expect((await hq.client.getSpendSummary({ day: "2000-01-01" })).totalUsd).toBe(0)
  })

  test("the client parses a spec proposal row and a spec search hit", async () => {
    // propose_entry refuses a spec, so it is made the way the request-bound path will make one.
    const made = await createProposal(hq.db, {
      kind: "spec",
      slug: "client-spec",
      title: "Client spec",
      body: specBody(),
      reason: "refined",
      proposer: { type: "agent", id: "key_1" },
      now: hq.now(),
    })
    const pending = await hq.client.listProposals({ status: "pending" })
    expect(pending.proposals.find((p) => p.id === made.id)).toMatchObject({
      kind: "spec",
      slug: "client-spec",
    })
    const decided = await hq.asFounder("POST", `/v1/proposals/${made.id}/decision`, {
      decision: "approve",
    })
    expect(decided.status).toBe(200)
    const hits = await hq.client.searchEntries({ query: "checklist", kinds: ["spec"] })
    expect(hits.find((h) => h.slug === "client-spec")).toMatchObject({ kind: "spec" })
  })

  test("an unreachable hq is an UNREACHABLE error, not a hang", async () => {
    const down = createHqClient({
      baseUrl: "http://localhost:3100",
      apiKey: "k",
      fetch: () => Promise.reject(new Error("connect ECONNREFUSED")),
    })
    const error = await down.getSpendAllowance().catch((e: unknown) => e)
    expect((error as HqError).code).toBe("UNREACHABLE")
  })
})

describe("the intent and design methods (the paths hq serves)", () => {
  const FIELDS: SpecFields = {
    outcome: "A new workspace sees a short checklist on first load.",
    outOfScope: [],
    riskTier: 3,
    riskNote: "Merge stays a founder approval.",
    checks: [{ key: "first-load", text: "The checklist shows on first load", method: "e2e" }],
    steps: [{ key: "build", text: "Build the checklist", role: "builder" }],
  }
  const asJson = (reply: { body: unknown }) => reply.body as Record<string, string>
  const SHA = "a".repeat(40)

  test("listSpecRefinements, getSpec and proposeSpecRefinement answer a founder's request with a pending proposal", async () => {
    const goal = await hq.asFounder("POST", "/v1/goals", {
      name: "Activation",
      metric: { source: "founder", label: "Activation", unit: "%", baseline: 38, target: 50 },
    })
    const spec = await hq.asFounder("POST", "/v1/specs", {
      goalId: asJson(goal).goalId,
      slug: "client-checklist",
      title: "Checklist",
      repo: "acme/widgets",
      fields: FIELDS,
    })
    const asked = await hq.asFounder("POST", `/v1/specs/${asJson(spec).specId}/refinements`, {
      instructions: "More steps",
    })
    const refinementId = asJson(asked).refinementId as string

    const listed = await hq.client.listSpecRefinements()
    expect(listed.find((r) => r.id === refinementId)).toMatchObject({
      specSlug: "client-checklist",
      baseVersion: 1,
      instructions: "More steps",
    })
    const read = await hq.client.getSpec("client-checklist")
    expect(read).toMatchObject({ slug: "client-checklist", readable: true, version: 1 })
    expect(read.fields?.steps.map((s) => s.key)).toEqual(["build"])

    const proposed = await hq.client.proposeSpecRefinement({
      refinementId,
      title: "Checklist",
      fields: {
        ...FIELDS,
        steps: [...FIELDS.steps, { key: "ship", text: "Ship it", role: "founder" }],
      },
      reason: "Asked for more steps",
    })
    expect(proposed.status).toBe("pending")
    expect((await hq.client.getSpec("client-checklist")).version).toBe(1)
    // Answered once: the request is no longer "requested".
    expect((await hq.client.listSpecRefinements()).map((r) => r.id)).not.toContain(refinementId)
    await expect(hq.client.getSpec("no-such-spec")).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    })
  })

  test("getDesign, listDesignRequests, recordDesignVersion, replyDesignComment and recordDesignPullRequest", async () => {
    const made = await hq.asFounder("POST", "/v1/designs", {
      name: "Client design",
      slug: "client-design",
      extension: "svg",
      repo: "acme/widgets",
    })
    const designId = asJson(made).designId as string
    // The tool needs these five fields and never the file's bytes.
    expect(await hq.client.getDesign("client-design")).toEqual({
      id: designId,
      slug: "client-design",
      extension: "svg",
      repo: "acme/widgets",
      name: "Client design",
    })
    expect(await hq.client.getDesign(designId)).toMatchObject({ slug: "client-design" })
    await expect(hq.client.getDesign("no-such-design")).rejects.toMatchObject({ status: 404 })

    expect((await hq.client.listDesignRequests()).map((d) => d.designId)).toContain(designId)

    const branch = "agent/design-client-design-v1"
    const version = { designId, branch, headSha: SHA, summary: "First", content: "<svg/>" }
    expect(await hq.client.recordDesignVersion({ ...version, branchPrefix: "agent/" })).toEqual({
      versionNumber: 1,
    })
    // Idempotent on the branch and head.
    expect(await hq.client.recordDesignVersion({ ...version, branchPrefix: "agent/" })).toEqual({
      versionNumber: 1,
    })
    // A prefix that is not the branch's is hq's refusal.
    await expect(
      hq.client.recordDesignVersion({
        ...version,
        branch: "other/design-client-design-v1",
        branchPrefix: "agent/",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })

    expect(
      await hq.client.recordDesignPullRequest({ branch, number: 9, state: "open", headSha: SHA }),
    ).toEqual({ matched: true })
    expect(
      await hq.client.recordDesignPullRequest({
        branch: "agent/design-nothing-v1",
        number: 10,
        state: "open",
      }),
    ).toEqual({ matched: false })

    const comment = await hq.asFounder("POST", `/v1/designs/${designId}/comments`, {
      designId,
      body: "Bigger",
    })
    const reply = await hq.client.replyDesignComment({
      commentId: asJson(comment).commentId as string,
      body: "Done",
      inVersion: 1,
      resolves: true,
    })
    expect(reply.state).toBe("resolved")
    expect(typeof reply.replyId).toBe("string")
  })

  test("the client has no method that decides, accepts, creates items or requests anything", () => {
    const names = Object.keys(hq.client)
    // The founder's operations (I22): none has a method here, so none can be called by mistake.
    for (const name of [
      "acceptDesignVersion",
      "createItemsFromSpec",
      "requestDesign",
      "requestSpecRefinement",
      "commentOnDesign",
      "resolveDesignComment",
      "createGoal",
      "setGoalValue",
      "updateGoal",
      "createSpec",
      "editSpec",
      "decideProposal",
      "approveMerge",
    ]) {
      expect(names, name).not.toContain(name)
    }
    for (const name of [
      "listSpecRefinements",
      "getSpec",
      "proposeSpecRefinement",
      "listDesignRequests",
      "getDesign",
      "recordDesignVersion",
      "replyDesignComment",
      "recordDesignPullRequest",
    ]) {
      expect(names, name).toContain(name)
    }
  })

  test("the agent's key cannot reach the founder's design and intent operations", async () => {
    for (const [path, body] of [
      ["/v1/designs", { name: "X", slug: "x", extension: "svg", repo: "acme/widgets" }],
      ["/v1/goals", { name: "X" }],
    ] as const) {
      expect((await hq.asAgent("POST", path, body)).status, path).toBe(403)
    }
  })
})
