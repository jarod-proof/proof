// @vitest-environment jsdom
import { describe, expect, it } from "vitest"

import { createFakeHq, fakeViolations } from "../test/fake-hq"
import {
  autonomyPolicyFixture,
  factoryStatusFixture,
  readinessFixture,
  WORK_IDS,
  workItemFixture,
  workItemsFixture,
} from "../test/fixtures"
import { createHqClient } from "./client"
import { HqError } from "./errors"
import { hqKeys } from "./query-keys"
import {
  autonomyPolicySchema,
  factoryStatusSchema,
  readinessSchema,
  violationSchema,
} from "./schemas"

const failure = async (promise: Promise<unknown>): Promise<HqError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(HqError)
  return error as HqError
}

const setup = (initial: Parameters<typeof createFakeHq>[0] = {}) => {
  const hq = createFakeHq(initial)
  return { hq, client: createHqClient({ fetch: hq.fetch }) }
}

/** The fixture's policy with one change a founder may make: a narrower count. */
const narrower = () => {
  const policy = structuredClone(autonomyPolicyFixture().policy)
  policy.attempts.perDay = 41
  return policy
}

describe("the autonomy methods of the hq client", () => {
  it("getAutonomyPolicy sends GET /v1/autonomy/policy (with ?repo) and parses what hq says", async () => {
    const { hq, client } = setup()
    const policy = await client.getAutonomyPolicy()
    expect(policy).toEqual(autonomyPolicyFixture())
    expect(autonomyPolicySchema.safeParse(policy).success).toBe(true)
    await client.getAutonomyPolicy({ repo: "acme/web" })
    expect(hq.sent).toHaveLength(2)
    expect(hq.sent[0]).toMatchObject({
      method: "GET",
      path: "/v1/autonomy/policy",
      search: "",
      credentials: "same-origin",
      body: undefined,
    })
    expect(hq.sent[1]).toMatchObject({ path: "/v1/autonomy/policy", search: "?repo=acme%2Fweb" })
  })

  it("validateAutonomyPolicy sends one POST with the policy and answers ok, or every violation", async () => {
    const { hq, client } = setup()
    const ok = await client.validateAutonomyPolicy(narrower())
    expect(ok).toEqual({ ok: true, violations: [] })
    const wide = structuredClone(autonomyPolicyFixture().policy)
    wide.autonomy.sentry = "auto_merge"
    const refused = await client.validateAutonomyPolicy(wide)
    expect(refused.ok).toBe(false)
    expect(refused.violations.map((v) => v.path)).toContain("autonomy.sentry")
    for (const v of refused.violations) expect(violationSchema.safeParse(v).success).toBe(true)
    expect(hq.sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/v1/autonomy/policy/validation"],
      ["POST", "/v1/autonomy/policy/validation"],
    ])
    expect(hq.sent[0]?.body).toEqual({ policy: narrower() })
    // it writes nothing: the policy and its log are as they were
    expect(hq.state.autonomy.version).toBe(autonomyPolicyFixture().version)
    expect(hq.state.policyChanges).toEqual([])
  })

  it("updateAutonomyPolicy sends one POST with baseVersion, the policy and the note, and the version moves", async () => {
    const { hq, client } = setup()
    const saved = await client.updateAutonomyPolicy({
      baseVersion: 0,
      policy: narrower(),
      note: "one more a day",
    })
    expect(saved).toEqual({
      version: 1,
      changes: [{ path: "attempts.perDay", before: 40, after: 41 }],
    })
    expect(hq.sent).toHaveLength(1)
    expect(hq.sent[0]).toMatchObject({
      method: "POST",
      path: "/v1/autonomy/policy",
      credentials: "same-origin",
      body: { baseVersion: 0, policy: narrower(), note: "one more a day" },
    })
    const after = await client.getAutonomyPolicy()
    expect(after.version).toBe(1)
    expect(after.policy.attempts.perDay).toBe(41)
    expect(after.updatedBy).toBe(hq.state.user.id)
    expect((await client.listPolicyChanges()).changes[0]).toMatchObject({
      version: 1,
      note: "one more a day",
      by: hq.state.user.id,
    })
  })

  it("updateAutonomyPolicy: a refusal is bad-request with hq's message, a stale base is conflict, a stranger forbidden", async () => {
    const { hq, client } = setup()
    const wide = structuredClone(autonomyPolicyFixture().policy)
    wide.autonomy.sentry = "auto_merge"
    const refused = await failure(client.updateAutonomyPolicy({ baseVersion: 0, policy: wide }))
    expect(refused.kind).toBe("bad-request")
    expect(refused.status).toBe(400)
    expect(refused.message).toMatch(/^Policy refused: autonomy\.sentry: /)
    // a refusal saves nothing
    expect(hq.state.autonomy.version).toBe(0)

    await client.updateAutonomyPolicy({ baseVersion: 0, policy: narrower() })
    const stale = await failure(client.updateAutonomyPolicy({ baseVersion: 0, policy: narrower() }))
    expect(stale.kind).toBe("conflict")
    expect(stale.code).toBe("CONFLICT")

    const same = await failure(client.updateAutonomyPolicy({ baseVersion: 1, policy: narrower() }))
    expect(same.kind).toBe("bad-request")
    expect(same.message).toBe("Nothing changed: that is the policy already saved")

    const stranger = setup({ caller: "non-founder" })
    const forbidden = await failure(
      stranger.client.updateAutonomyPolicy({ baseVersion: 0, policy: narrower() }),
    )
    expect(forbidden.kind).toBe("forbidden")
    const foreign = createHqClient({
      fetch: (input, init) =>
        hq.fetch(input, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            origin: "https://evil.example",
          },
        }),
    })
    expect(
      (await failure(foreign.updateAutonomyPolicy({ baseVersion: 1, policy: narrower() }))).kind,
    ).toBe("untrusted-origin")
  })

  it("pauseAgents and resumeAgents send one POST each, with the note or an empty object", async () => {
    const { hq, client } = setup()
    const paused = await client.pauseAgents("hold on")
    expect(paused).toMatchObject({ paused: true, by: hq.state.user.id, changed: true })
    expect(await client.pauseAgents()).toMatchObject({ changed: false, since: paused.since })
    expect(await client.resumeAgents()).toEqual({ paused: false, changed: true })
    expect(await client.resumeAgents("again")).toEqual({ paused: false, changed: false })
    expect(hq.sent.map((s) => [s.method, s.path, s.body, s.credentials])).toEqual([
      ["POST", "/v1/autonomy/pause", { note: "hold on" }, "same-origin"],
      ["POST", "/v1/autonomy/pause", {}, "same-origin"],
      ["POST", "/v1/autonomy/resume", {}, "same-origin"],
      ["POST", "/v1/autonomy/resume", { note: "again" }, "same-origin"],
    ])
  })

  it("pause and resume keep every place that shows the state in step: the policy, the status and the audit", async () => {
    const { hq, client } = setup()
    await client.pauseAgents("hold on")
    const policy = await client.getAutonomyPolicy()
    expect(policy.pause).toMatchObject({ paused: true, by: hq.state.user.id, note: "hold on" })
    expect(policy.autopilot.on).toBe(false)
    expect((await client.getFactoryStatus()).autonomy).toEqual({ paused: true })
    expect((await client.listPolicyAudit()).events[0]).toMatchObject({
      kind: "paused",
      actorType: "founder",
      actorId: hq.state.user.id,
      message: "hold on",
    })
    await client.resumeAgents()
    expect((await client.getAutonomyPolicy()).pause).toEqual({
      paused: false,
      since: null,
      by: null,
      note: null,
    })
    expect((await client.getFactoryStatus()).autonomy).toEqual({ paused: false })
    expect((await client.listPolicyAudit({ kind: "resumed" })).events).toHaveLength(1)
  })

  it("a pause is never retried: a 500 is one POST and a server error", async () => {
    const { hq, client } = setup()
    hq.state.nextError = { status: 500, body: { error: { code: "INTERNAL", message: "boom" } } }
    expect((await failure(client.pauseAgents())).kind).toBe("server")
    expect(hq.sent.filter((s) => s.path === "/v1/autonomy/pause")).toHaveLength(1)
    expect(hq.state.autonomy.pause.paused).toBe(false)
  })

  it("the list reads send their query: the change log and the audit", async () => {
    const { hq, client } = setup()
    await client.listPolicyChanges({ limit: 5, cursor: "7" })
    await client.listPolicyAudit({ kind: "policy_saved", limit: 10, cursor: "12" })
    await client.listPolicyAudit()
    expect(hq.sent.map((s) => [s.method, s.path, s.search])).toEqual([
      ["GET", "/v1/autonomy/policy/changes", "?cursor=7&limit=5"],
      ["GET", "/v1/autonomy/audit", "?kind=policy_saved&cursor=12&limit=10"],
      ["GET", "/v1/autonomy/audit", ""],
    ])
  })

  it("getMergeVerdict sends GET /v1/work-items/:id/merge-verdict and parses hq's verdict", async () => {
    const { hq, client } = setup()
    const verdict = await client.getMergeVerdict(WORK_IDS.review)
    expect(hq.sent[0]).toMatchObject({
      method: "GET",
      path: `/v1/work-items/${WORK_IDS.review}/merge-verdict`,
      credentials: "same-origin",
    })
    // FAC-6 has a PR of two files, a fix that lists both and a reviewer who read the PR's head:
    // hq says Tier 3 with the paths known (the contract compares the fake with hq on this item)
    expect(verdict).toMatchObject({
      requires: "founder",
      tier: "tier3",
      pathsKnown: true,
      reasons: ["auto-merge is not enabled by the founders"],
      policyMerged: null,
      autoMergeEnabled: false,
    })
    // an item with no pull request has no file list: Tier 1, never known
    expect(await client.getMergeVerdict(WORK_IDS.triage)).toMatchObject({
      tier: "tier1",
      pathsKnown: false,
      requires: "founder",
    })
    expect((await failure(client.getMergeVerdict("FAC-9999"))).kind).toBe("not-found")
  })

  it("the readiness methods send the pinned path and one JSON body each", async () => {
    const { hq, client } = setup()
    const read = await client.getReadiness({ repo: "acme/web" })
    expect(readinessSchema.safeParse(read).success).toBe(true)
    expect(read).toEqual(readinessFixture())
    await client.getReadiness()
    const attested = await client.attestReadinessCheck({
      repo: "acme/web",
      checkId: "one_command",
      note: "ran it",
    })
    expect(typeof attested.expiresAt).toBe("string")
    expect(await client.requestReadinessProbe("acme/web")).toEqual({
      requestedAt: expect.any(String),
    })
    const setup1 = await client.requestReadinessSetup({
      repo: "acme/web",
      checkId: "e2e_on_production",
    })
    expect(setup1).toMatchObject({ started: false, dispatch: "label" })
    expect(setup1.message).toMatch(/starts nothing/)
    expect(hq.sent.map((s) => [s.method, s.path, s.search, s.body])).toEqual([
      ["GET", "/v1/readiness", "?repo=acme%2Fweb", undefined],
      ["GET", "/v1/readiness", "", undefined],
      [
        "POST",
        "/v1/readiness/attestations",
        "",
        { repo: "acme/web", checkId: "one_command", note: "ran it" },
      ],
      ["POST", "/v1/readiness/probe-requests", "", { repo: "acme/web" }],
      ["POST", "/v1/readiness/setups", "", { repo: "acme/web", checkId: "e2e_on_production" }],
    ])
    for (const sent of hq.sent) expect(sent.credentials).toBe("same-origin")
  })

  it("a readiness write as a stranger is forbidden and changes nothing; a refusal keeps hq's words", async () => {
    const { client } = setup({ caller: "non-founder" })
    expect(
      (
        await failure(
          client.attestReadinessCheck({ repo: "acme/web", checkId: "one_command", note: "x" }),
        )
      ).kind,
    ).toBe("forbidden")
    const founder = setup()
    const refused = await failure(
      founder.client.attestReadinessCheck({
        repo: "acme/web",
        checkId: "e2e_core_journeys",
        note: "x",
      }),
    )
    expect(refused.kind).toBe("bad-request")
    expect(refused.message).toBe('"e2e tests on core journeys" cannot be attested')
  })

  it("`finding` and `evidence` are plain text: markup comes through the client byte for byte", async () => {
    const text = "<b>x</b> [l](http://x) <img src=x onerror=alert(1)>"
    const base = readinessFixture()
    const repo = base.repos[0]
    if (!repo) throw new Error("fixture has a repo")
    const group = repo.groups[0]
    const check = group?.checks[0]
    if (!group || !check) throw new Error("fixture has a check")
    const seeded = {
      repos: [
        {
          ...repo,
          groups: [
            {
              ...group,
              checks: [{ ...check, finding: text, evidence: [text] }, ...group.checks.slice(1)],
            },
            ...repo.groups.slice(1),
          ],
        },
      ],
    }
    const { client } = setup({ readiness: seeded })
    const read = await client.getReadiness()
    const got = read.repos[0]?.groups[0]?.checks[0]
    expect(got?.finding).toBe(text)
    expect(got?.evidence).toEqual([text])
  })

  it('hqKeys: the autonomy keys sit under ["autonomy"], the readiness ones under ["readiness"]', () => {
    expect(hqKeys.autonomyPolicy()[0]).toBe("autonomy")
    expect(hqKeys.autonomyPolicy("acme/web")).toEqual(["autonomy", "policy", "acme/web"])
    expect(hqKeys.autonomyPolicy()).toEqual(["autonomy", "policy", ""])
    expect(hqKeys.policyChanges()[0]).toBe("autonomy")
    expect(hqKeys.policyAudit()[0]).toBe("autonomy")
    expect(hqKeys.mergeVerdict(WORK_IDS.review)).toEqual([
      "autonomy",
      "merge-verdict",
      WORK_IDS.review,
    ])
    expect(hqKeys.readiness()[0]).toBe("readiness")
    expect(hqKeys.readiness("acme/web")).toEqual(["readiness", "acme/web"])
    // distinct keys, so one never serves another's data
    const keys = [
      hqKeys.autonomyPolicy(),
      hqKeys.policyChanges(),
      hqKeys.policyAudit(),
      hqKeys.mergeVerdict("x"),
    ].map((k) => JSON.stringify(k))
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("the factory status carries autonomy: the schema requires it and the fixture holds no side constant", () => {
    const { autonomy: _gone, ...without } = factoryStatusFixture()
    expect(factoryStatusSchema.safeParse(factoryStatusFixture()).success).toBe(true)
    expect(factoryStatusSchema.safeParse(without).success).toBe(false)
    expect(
      factoryStatusSchema.parse(factoryStatusFixture({ autonomy: { paused: true } })),
    ).toMatchObject({
      autonomy: { paused: true },
    })
  })

  it("a call the app has no method for is a violation, not a quiet 404 (the agent's own routes)", async () => {
    const { hq } = setup()
    const res = await hq.fetch("/v1/autonomy/attempt-checks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(res.status).toBe(404)
    const res2 = await hq.fetch("/v1/readiness/results", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(res2.status).toBe(404)
    expect(fakeViolations).toHaveLength(2)
    fakeViolations.length = 0
  })

  // What the item detail cannot carry, the fake refuses to guess (a FakeHqError and a violation):
  // hq stores the reviewed head on every finished fix, but the detail shows it only inside `reviewer`.
  describe("a merge verdict the fake cannot work out from the item detail", () => {
    const review = workItemFixture()
    const reviewFix = review.attemptList.find((a) => a.kind === "fix")
    if (!reviewFix) throw new Error("the review fixture has a fix")
    /** The review item with its fix finished and unreviewed (failed), as hq stores it with the head. */
    const unreviewed = (prFiles: number | null) => {
      const fix = { ...reviewFix, result: "rejected" as const, reviewer: null }
      return workItemFixture({
        attemptList: [fix],
        pullRequest: review.pullRequest ? { ...review.pullRequest, files: prFiles } : null,
      })
    }
    const withItem = (item: ReturnType<typeof workItemFixture>) =>
      setup({ workItems: { ...workItemsFixture(), [item.id]: item } })
    /** Ask, and take the violations the fake recorded (the client only says hq could not be reached). */
    const violationsOf = async (client: ReturnType<typeof setup>["client"]) => {
      await failure(client.getMergeVerdict(WORK_IDS.review))
      return fakeViolations.splice(0).map((e) => e.message)
    }

    it("a finished fix with no reviewer and a complete file count is a violation, never a Tier 1 answer", async () => {
      const { client } = withItem(unreviewed(2))
      expect(await violationsOf(client)).toEqual([expect.stringMatching(/reviewed head/)])
    })

    it("so is one under decided auto-merge, whatever the count", async () => {
      const decided = autonomyPolicyFixture()
      decided.decisions.autoMerge = true
      const item = unreviewed(7)
      const { client } = setup({
        autonomy: decided,
        workItems: { ...workItemsFixture(), [item.id]: item },
      })
      expect(await violationsOf(client)).toEqual([expect.stringMatching(/reviewed head/)])
    })

    it("with a count that cannot match and auto-merge undecided the hidden head changes nothing: Tier 1", async () => {
      const { client } = withItem(unreviewed(7))
      expect(await client.getMergeVerdict(WORK_IDS.review)).toMatchObject({
        tier: "tier1",
        pathsKnown: false,
      })
      expect(fakeViolations).toHaveLength(0)
    })

    it("a full list of newest attempts with no fix of the current cycle is a violation", async () => {
      const base = workItemFixture()
      const attemptList = Array.from({ length: 50 }, (_, i) => ({
        ...(base.attemptList[0] as (typeof base.attemptList)[number]),
        id: `00000000-0000-4000-8000-00000000${String(1000 + i)}`,
        number: i + 1,
        kind: "investigate" as const,
      }))
      const item = workItemFixture({ attemptList, pullRequest: null })
      const { client } = withItem(item)
      expect(await violationsOf(client)).toEqual([expect.stringMatching(/newest 50 attempts/)])
    })
  })
})

describe("a change with no `before`", () => {
  it("is a change, not a server error: hq's JSON drops an undefined, as it does for a repair over an unreadable policy", async () => {
    const { savedPolicyReplySchema, policyChangeEntrySchema } = await import("./schemas")
    const reply = { version: 3, changes: [{ path: "attempts.perDay", after: 30 }] }
    expect(savedPolicyReplySchema.safeParse(reply).success).toBe(true)
    expect(
      policyChangeEntrySchema.safeParse({
        version: 3,
        at: "2026-11-17T08:00:00.000Z",
        by: "founder-1",
        note: null,
        changes: reply.changes,
      }).success,
    ).toBe(true)
  })

  it("the client reads a repair's 200 whose changes carry no `before`", async () => {
    const { hq, client } = setup({ autonomyUnreadable: { version: 7 } })
    const saved = await client.updateAutonomyPolicy({
      baseVersion: 7,
      replaceUnreadable: 7,
      policy: structuredClone((await import("../../../src/policy/defaults")).DEFAULT_POLICY),
    })
    expect(saved.version).toBe(8)
    expect(saved.changes.length).toBeGreaterThan(0)
    expect(saved.changes.every((c) => !("before" in c))).toBe(true)
    expect(hq.state.autonomyUnreadable).toBeNull()
  })
})
