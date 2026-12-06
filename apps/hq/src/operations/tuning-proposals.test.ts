// run_tuner, decide_tuning_proposal and get_tuning over hq's real app on in-process Postgres. The
// trust surface of the node: a promotion and a start are a founder's alone, each layer told apart by
// its message, and the shipped ceiling holds a promotion past Open PR whatever a proposal says.
import { type Caller, invoke } from "@proof/api"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { runTuner } from "../data/tuning-proposals"
import { buildEnforcement } from "../data/policy"
import { seedAttempt, seedItem, seedPullRequest } from "../data/work.test.helpers"
import {
  autonomyPolicies,
  experiments,
  policyAudit,
  readinessAttestations,
  readinessResults,
  tuningProposals,
  workItemEvents,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import type { FounderDecisions } from "../policy/types"
import { createHqOperations } from "./index"
import { FOUNDER_TUNING_OPERATIONS } from "./tuning"

const BASE = "http://localhost:3100"
const NOW = new Date("2026-11-17T12:00:00Z")
const DAY = 86_400_000
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000)
const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}
const ALLOWING: FounderDecisions = {
  levelCeiling: {
    github_issue: "auto_merge",
    ci_failure: "auto_merge",
    manual: "auto_merge",
    sentry: "auto_merge",
    posthog: "auto_merge",
    readiness_setup: "open_pr",
  },
  autoDispatch: { allowed: false },
  autoMerge: { allowed: true, tiers: ["tier3"] },
  defaultAfterTimeout: { allowed: false },
}

type Harness = Awaited<ReturnType<typeof createHqHarness>>
type Credential = Parameters<Harness["call"]>[0]
type Json = ReturnType<typeof JSON.parse>

describe("run_tuner, decide_tuning_proposal and get_tuning (real app on PGlite)", () => {
  let hq: Harness
  let founder: TestPerson
  let stranger: TestPerson
  let founderCred: Credential
  let agentKey: { key: string }
  let mintedKey: { key: string }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => NOW })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
    founderCred = { cookie: founder.cookie }
    agentKey = { key: await hq.keyFor(founder, AGENT_SCOPE) }
    mintedKey = {
      key: await hq.keyFor(founder, { ...AGENT_SCOPE, hq_proposal: ["read", "create", "decide"] }),
    }
  })
  afterAll(() => hq.close())
  beforeEach(async () => {
    await hq.db.execute(
      sql`truncate table "hq"."tuning_proposals", "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."readiness_results", "hq"."readiness_attestations", "hq"."work_items" restart identity cascade`,
    )
  })

  const post = async (as: Credential, path: string, body?: unknown) => {
    const res = await hq.call(as, "POST", path, body)
    return { status: res.status, body: res.body as unknown as Json }
  }
  const get = async (as: Credential, path: string) => {
    const res = await hq.call(as, "GET", path)
    return { status: res.status, body: res.body as unknown as Json }
  }
  const decide = (as: Credential, id: string, decision: string, note?: string) =>
    post(as, `/v1/tuning/proposals/${id}/decision`, { proposalId: id, decision, note })
  const counts = async () => ({
    versions: await hq.db.$count(autonomyPolicies),
    experiments: await hq.db.$count(experiments),
    audit: await hq.db.$count(policyAudit),
    proposals: await hq.db.$count(tuningProposals),
  })

  /** 10 correct detections of an observe class: the shipped ceiling allows observe to open_pr. */
  const detections = async () => {
    for (let i = 1; i <= 10; i += 1) {
      const item = await seedItem(hq.db, { now: ago(i), state: "plan" })
      await seedAttempt(hq.db, item.id, { number: 1, kind: "fix", now: ago(i) })
    }
  }
  /** A pending open_pr to auto_merge proposal, made under decisions that allow it. */
  const promotionProposal = async () => {
    await hq.db.insert(autonomyPolicies).values({
      version: 1,
      config: {
        ...structuredClone(DEFAULT_POLICY),
        autonomy: { ...DEFAULT_POLICY.autonomy, github_issue: "open_pr" },
      },
      createdAt: NOW,
      createdBy: "founder-x",
      note: null,
    })
    for (const checkId of ["feature_flags", "revert_rollback"] as const) {
      await hq.db.insert(readinessResults).values({
        id: crypto.randomUUID(),
        repo: "acme/web",
        checkId,
        status: "pass",
        detail: "found",
        evidence: [],
        data: null,
        probedAt: ago(0, 1),
        recordedBy: "agent",
      })
      await hq.db.insert(readinessAttestations).values({
        id: crypto.randomUUID(),
        repo: "acme/web",
        checkId,
        note: "we tried it",
        attestedBy: "founder-x",
        attestedAt: ago(1),
        expiresAt: new Date(NOW.getTime() + 20 * DAY),
      })
    }
    for (let i = 1; i <= 20; i += 1) {
      const item = await seedItem(hq.db, { now: ago(i), state: "done" })
      await seedAttempt(hq.db, item.id, { number: 1, kind: "fix", now: ago(i) })
      await seedPullRequest(hq.db, item.id, { number: 100 + i, state: "merged", mergedAt: ago(i) })
      const at = new Date(ago(i).getTime() + 3_600_000)
      for (const [to, reason, when] of [
        ["deploy", "pull_request_merged", at],
        ["done", "window_passed", new Date(at.getTime() + 600_000)],
      ] as const) {
        await hq.db.insert(workItemEvents).values({
          id: crypto.randomUUID(),
          itemId: item.id,
          at: when,
          kind: "transition",
          fromState: null,
          toState: to,
          actorType: "system",
          actorId: "test",
          reason,
          cycle: 1,
        })
      }
    }
    await runTuner(hq.db, { now: NOW, decisions: ALLOWING, enforcement: buildEnforcement(false) })
    const [row] = await hq.db.select().from(tuningProposals)
    if (!row) throw new Error("no proposal")
    return row
  }

  describe("what a founder and the agent get", () => {
    it("run_tuner with the agent's key is 200 and answers created and existing; again it creates none", async () => {
      await detections()
      expect(await post(agentKey, "/v1/tuning/proposals/run", {})).toEqual({
        status: 200,
        body: { created: 1, existing: 0 },
      })
      expect(await post(agentKey, "/v1/tuning/proposals/run", {})).toEqual({
        status: 200,
        body: { created: 0, existing: 1 },
      })
    })

    it("get_tuning is 200 for a founder and for the agent's key, with the shipped enforcement's experiment paths", async () => {
      await detections()
      await post(agentKey, "/v1/tuning/proposals/run", {})
      for (const as of [founderCred, agentKey]) {
        const res = await get(as, "/v1/tuning")
        expect(res.status).toBe(200)
        expect(Object.keys(res.body).sort()).toEqual(
          [
            "changeLog",
            "experimentPaths",
            "experiments",
            "guardrails",
            "ladder",
            "now",
            "proposals",
          ].sort(),
        )
        expect(res.body.experimentPaths).toEqual(["attempts.perItem", "attempts.perDay"])
        expect(res.body.proposals).toHaveLength(1)
        expect(res.body.ladder).toHaveLength(4)
      }
      expect((await get({ cookie: stranger.cookie }, "/v1/tuning")).status).toBe(403)
      expect((await get({ cookie: "" }, "/v1/tuning")).status).toBe(401)
    })

    it("a founder promoting within the shipped ceiling saves the one leaf as the founder", async () => {
      await detections()
      await post(agentKey, "/v1/tuning/proposals/run", {})
      const [row] = await hq.db.select().from(tuningProposals)
      // observe to open_pr is within the shipped ceiling
      const res = await decide(founderCred, row?.id ?? "", "promote")
      expect(res).toEqual({ status: 200, body: { status: "accepted", policyVersion: 1 } })
      const [v] = await hq.db.select().from(autonomyPolicies)
      expect(v).toMatchObject({ version: 1, createdBy: founder.userId })
      expect(v?.note).toMatch(/^earned autonomy: /)
    })

    it("an experiment proposal is started by a founder through the real operation", async () => {
      await hq.db.insert(tuningProposals).values({
        id: "p-exp",
        kind: "experiment",
        status: "pending",
        source: "tuner",
        title: "Allow 2 attempts per item instead of 3",
        evidence: "0 of 12 approved items needed a third attempt",
        risk: "Narrowing",
        changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
        dedupeKey: "tuner:attempts.perItem:3-2",
        createdAt: NOW,
      })
      const res = await decide(founderCred, "p-exp", "start")
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ status: "accepted", experimentId: expect.any(String) })
      const [exp] = await hq.db.select().from(experiments)
      expect(exp).toMatchObject({ proposalId: "p-exp", startedBy: founder.userId })
    })
  })

  describe("the trust rule, each layer alone", () => {
    it("FOUNDER_TUNING_OPERATIONS names decide_tuning_proposal, which asks for hq_proposal:decide; run_tuner does not", () => {
      expect([...FOUNDER_TUNING_OPERATIONS]).toContain("decide_tuning_proposal")
      const ops = createHqOperations({ db: hq.db, now: hq.now })
      const decideOp = ops.find((o) => o.name === "decide_tuning_proposal")
      expect(decideOp?.permissions).toEqual({ hq_proposal: ["decide"] })
      expect(decideOp?.method).toBe("POST")
      const runOp = ops.find((o) => o.name === "run_tuner")
      expect(runOp?.permissions).toEqual({ hq_run: ["update"] })
      expect(ops.find((o) => o.name === "get_tuning")?.hints).toMatchObject({ readOnly: true })
    })

    it("front door alone: the agent's key, plain or minted with decide, is stripped from promote, start and decline", async () => {
      const row = await promotionProposal()
      const before = await counts()
      for (const as of [agentKey, mintedKey]) {
        for (const decision of ["promote", "start", "decline"]) {
          const res = await decide(as, row.id, decision)
          expect(res.status, decision).toBe(403)
          expect(res.body.error.message).toBe("Missing permission: hq_proposal:decide")
        }
      }
      expect(await counts()).toEqual(before)
      expect((await hq.db.select().from(tuningProposals))[0]?.status).toBe("pending")
    })

    it("handler alone: a key, an OAuth caller and a signed-in non-founder holding every grant are FORBIDDEN", async () => {
      const row = await promotionProposal()
      const before = await counts()
      const op = createHqOperations({ db: hq.db, now: hq.now }).find(
        (o) => o.name === "decide_tuning_proposal",
      )
      if (!op) throw new Error("decide_tuning_proposal")
      const grants = [{ hq_proposal: ["decide", "read", "create"], hq_run: ["read", "update"] }]
      const callers: Caller[] = [
        {
          organizationId: founder.orgId,
          actor: { type: "apiKey", keyId: "k" },
          grants,
          via: "api-key",
        },
        {
          organizationId: founder.orgId,
          actor: { type: "user", userId: founder.userId },
          grants,
          via: "oauth",
        },
        {
          organizationId: stranger.orgId,
          actor: { type: "user", userId: stranger.userId },
          grants,
          via: "session",
        },
      ]
      for (const caller of callers) {
        for (const decision of ["promote", "start", "decline"]) {
          await expect(
            invoke(op, { proposalId: row.id, decision }, { caller }),
            `${decision} ${caller.via}`,
          ).rejects.toMatchObject({ code: "FORBIDDEN" })
        }
        // valid for the schema, refused by the data layer: a check that came after says 400/404
        await expect(
          invoke(op, { proposalId: "no-such", decision: "promote" }, { caller }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" })
      }
      expect(await counts()).toEqual(before)
    })

    it("a non-founder's session and a founder's write from a foreign Origin are 403 and write nothing", async () => {
      const row = await promotionProposal()
      const before = await counts()
      expect((await decide({ cookie: stranger.cookie }, row.id, "promote")).status).toBe(403)
      const res = await hq.app.request(`${BASE}/v1/tuning/proposals/${row.id}/decision`, {
        method: "POST",
        headers: {
          cookie: founder.cookie,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ proposalId: row.id, decision: "promote" }),
      })
      expect(res.status).toBe(403)
      expect((await decide({ cookie: "" }, row.id, "promote")).status).toBe(401)
      expect(await counts()).toEqual(before)
    })

    it("promote above the shipped ceiling is BAD_REQUEST with Phase 5's violation, one policy_refused row by the founder, and the proposal stays pending", async () => {
      const row = await promotionProposal()
      const before = await counts()
      const res = await decide(founderCred, row.id, "promote")
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe("BAD_REQUEST")
      expect(res.body.error.message).toMatch(/^Policy refused: autonomy\.github_issue: /)
      expect(await counts()).toEqual({ ...before, audit: before.audit + 1 })
      const [audit] = await hq.db.select().from(policyAudit)
      expect(audit).toMatchObject({
        kind: "policy_refused",
        actorType: "founder",
        actorId: founder.userId,
      })
      expect((await hq.db.select().from(tuningProposals))[0]?.status).toBe("pending")
    })

    it("a stale promote is 409 and a stale start is 409, both leaving the proposal pending", async () => {
      const row = await promotionProposal()
      await hq.db.insert(autonomyPolicies).values({
        version: 2,
        config: {
          ...structuredClone(DEFAULT_POLICY),
          autonomy: { ...DEFAULT_POLICY.autonomy, github_issue: "observe" },
        },
        createdAt: NOW,
        createdBy: founder.userId,
        note: "narrowed",
      })
      const res = await decide(founderCred, row.id, "promote")
      expect(res.status).toBe(409)
      expect(res.body.error.message).toBe("The policy changed since this was proposed")
      expect((await hq.db.select().from(tuningProposals))[0]?.status).toBe("pending")
    })

    it("a stale start is 409 through decide_tuning_proposal and through create_experiment's proposalId, writing nothing", async () => {
      await hq.db.insert(tuningProposals).values({
        id: "p-stale",
        kind: "experiment",
        status: "pending",
        source: "tuner",
        title: "Allow 2 attempts per item instead of 3",
        evidence: "0 of 12 approved items needed a third attempt",
        risk: "Narrowing",
        changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
        dedupeKey: "tuner:attempts.perItem:3-2",
        createdAt: NOW,
      })
      // a founder has since saved perItem 1: starting 'to 2' would widen
      await hq.db.insert(autonomyPolicies).values({
        version: 1,
        config: {
          ...structuredClone(DEFAULT_POLICY),
          attempts: { ...DEFAULT_POLICY.attempts, perItem: 1 },
        },
        createdAt: NOW,
        createdBy: founder.userId,
        note: "tighter",
      })
      const before = await counts()
      const viaDecide = await decide(founderCred, "p-stale", "start")
      expect(viaDecide.status).toBe(409)
      expect(viaDecide.body.error.message).toBe("The policy changed since this was proposed")
      const viaCreate = await post(founderCred, "/v1/experiments", {
        title: "Allow 2 attempts per item instead of 3",
        hypothesis: "h",
        changes: [{ path: "attempts.perItem", after: 2 }],
        primaryMetric: "attemptsPerFix",
        guardrails: [{ id: "changeFailRate" }],
        window: { kind: "days", n: 7 },
        proposalId: "p-stale",
      })
      expect(viaCreate.status).toBe(409)
      expect(viaCreate.body.error.message).toBe("The policy changed since this was proposed")
      expect(await counts()).toEqual(before)
      expect((await hq.db.select().from(tuningProposals))[0]?.status).toBe("pending")
    })

    it("create_experiment with an unknown, a promotion-kind or a declined proposalId is refused and writes nothing", async () => {
      await hq.db.insert(tuningProposals).values([
        {
          id: "p-promo",
          kind: "promotion",
          status: "pending",
          source: "earned_autonomy",
          title: "t",
          evidence: "e",
          risk: "r",
          changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
          signalClass: "github_issue",
          dedupeKey: "k1",
          createdAt: NOW,
        },
        {
          id: "p-declined",
          kind: "experiment",
          status: "declined",
          source: "tuner",
          title: "t",
          evidence: "e",
          risk: "r",
          changes: [{ path: "attempts.perDay", before: 40, after: 20 }],
          dedupeKey: "k2",
          createdAt: NOW,
        },
      ])
      const before = await counts()
      const draft = {
        title: "Fewer attempts a day",
        hypothesis: "h",
        changes: [{ path: "attempts.perDay", after: 20 }],
        primaryMetric: "changeFailRate",
        guardrails: [{ id: "changeFailRate" }],
        window: { kind: "items", n: 15 },
      }
      for (const [proposalId, status] of [
        ["nope", 404],
        ["p-promo", 400],
        ["p-declined", 409],
      ] as const) {
        const res = await post(founderCred, "/v1/experiments", { ...draft, proposalId })
        expect(res.status, proposalId).toBe(status)
      }
      expect(await counts()).toEqual(before)
    })

    it("inputs: a decision outside start, promote, decline, a 301-character note and an unknown proposal are 400, 400 and 404", async () => {
      expect((await decide(founderCred, "x", "maybe")).status).toBe(400)
      expect((await decide(founderCred, "x", "decline", "n".repeat(301))).status).toBe(400)
      expect((await decide(founderCred, "x", "decline")).status).toBe(404)
    })
  })

  describe("the surfaces", () => {
    it("the three operations are in OpenAPI, llms.txt and MCP tools/list", async () => {
      const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      expect(doc.paths["/v1/tuning"]?.get).toBeDefined()
      expect(doc.paths["/v1/tuning/proposals/run"]?.post).toBeDefined()
      expect(doc.paths["/v1/tuning/proposals/{proposalId}/decision"]?.post).toBeDefined()
      const llms = await (await hq.app.request(`${BASE}/llms.txt`)).text()
      for (const name of ["get_tuning", "run_tuner", "decide_tuning_proposal"]) {
        expect(llms).toContain(name)
      }
      const client = new Client({ name: "test", version: "1.0.0" })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
          fetch: async (url, init) => {
            const headers = new Headers(init?.headers)
            headers.set("cookie", founder.cookie)
            headers.set("origin", BASE)
            return hq.app.request(String(url), { ...init, headers })
          },
        }),
      )
      const { tools } = await client.listTools()
      expect(tools.find((t) => t.name === "get_tuning")?.annotations?.readOnlyHint).toBe(true)
      expect(tools.find((t) => t.name === "run_tuner")?.annotations?.readOnlyHint).toBe(false)
      expect(
        tools.find((t) => t.name === "decide_tuning_proposal")?.annotations?.readOnlyHint,
      ).toBe(false)
      await client.close()
    })
  })
})
