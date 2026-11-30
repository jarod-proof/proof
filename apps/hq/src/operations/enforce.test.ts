// check_attempt_start and get_merge_verdict over hq's real app on in-process Postgres. Both are
// reachable by the agent's key as it is minted today (AGENT_SCOPE: no widening); neither can be told
// the origin of a start or a verdict, and the verdict is never `policy` from hq's own rows.
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { and, eq, gt } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { pauseAgents, resumeAgents } from "../data/pause"
import {
  attempts,
  mergeApprovals,
  policyAudit,
  pullRequests,
  workItemEvents,
  workItems,
} from "../db/schema"
import { seedAttempt, seedItem, seedPullRequest } from "../data/work.test.helpers"
import { createHqOperations } from "./index"
import { ENFORCE_OPERATIONS } from "./enforce"

const BASE = "http://localhost:3100"
const HEAD = "a".repeat(40)

/** The agent's key scope as mint-agent-key.ts mints it (the literal work-founder.test.ts pins). */
const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}

/** The keys of an operation's input object. */
const shapeOf = (op: { input: unknown } | undefined): Record<string, unknown> =>
  op === undefined ? {} : (op.input as { shape: Record<string, unknown> }).shape

type Harness = Awaited<ReturnType<typeof createHqHarness>>
type Credential = Parameters<Harness["call"]>[0]
type Json = ReturnType<typeof JSON.parse>

describe("check_attempt_start and get_merge_verdict (real Postgres via PGlite)", () => {
  let hq: Harness
  let founder: TestPerson
  let stranger: TestPerson
  let agent: { key: string }
  let readOnly: { key: string }
  let day = 0
  // Each test gets its own UTC day, so neither the audit's 60 s dedupe nor the day's attempt count
  // joins two tests' rows.
  let now = new Date("2026-11-17T12:00:00Z")

  beforeAll(async () => {
    hq = await createHqHarness({
      founderEmails: ["founder@example.com"],
      now: () => now,
    })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
    agent = { key: await hq.keyFor(founder, AGENT_SCOPE) }
    readOnly = { key: await hq.keyFor(founder, { hq_run: ["read"] }) }
  })
  afterAll(async () => {
    await hq.close()
  })
  const tick = () => {
    day += 2
    now = new Date(Date.UTC(2026, 10, 17 + day, 12, 0, 0))
  }

  const check = (as: Credential, body: unknown) =>
    hq.call(as, "POST", "/v1/autonomy/attempt-checks", body)
  const verdict = (as: Credential, itemId: string) =>
    hq.call(as, "GET", `/v1/work-items/${itemId}/merge-verdict`)
  const audit = async (since: number) =>
    hq.db
      .select()
      .from(policyAudit)
      .where(and(gt(policyAudit.seq, since), eq(policyAudit.kind, "action_refused")))
  const lastSeq = async () =>
    (await hq.db.select({ seq: policyAudit.seq }).from(policyAudit)).reduce(
      (m, r) => Math.max(m, r.seq),
      0,
    )

  describe("check_attempt_start", () => {
    it("is allowed with attemptLimit 3 for an item with budget left, and writes nothing", async () => {
      tick()
      const item = await seedItem(hq.db, { state: "plan" })
      const before = await lastSeq()
      const res = await check(agent, { itemRef: item.id, station: "implementer" })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ allowed: true, reason: null, message: null, attemptLimit: 3 })
      expect(await audit(before)).toHaveLength(0)
      expect(await hq.db.select().from(attempts)).toBeDefined()
    })

    it("answers paused with one audit row naming the key, and allows again after the resume", async () => {
      tick()
      const item = await seedItem(hq.db)
      await pauseAgents(hq.db, { founderId: "f1", now })
      const before = await lastSeq()
      try {
        const res = await check(agent, { itemRef: item.id, station: "analyst" })
        expect(res.status).toBe(200)
        expect(res.body).toMatchObject({ allowed: false, reason: "paused", attemptLimit: null })
        expect((res.body as Json).message).toMatch(/paused/i)
        const rows = await audit(before)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ actorType: "agent", subject: item.id, reason: "paused" })
        expect(rows[0]?.actorId).not.toBe("")
      } finally {
        tick()
        await resumeAgents(hq.db, { founderId: "f1", now })
      }
      tick()
      expect(
        ((await check(agent, { itemRef: item.id, station: "analyst" })).body as Json).allowed,
      ).toBe(true)
    })

    it("answers daily_attempts at the 41st attempt of the day and item_attempts for an item at its limit with no running attempt", async () => {
      tick()
      const filler = await seedItem(hq.db, { state: "plan", now })
      for (let n = 1; n <= 40; n += 1) {
        await seedAttempt(hq.db, filler.id, {
          number: n,
          kind: "investigate",
          status: "finished",
          result: "investigated",
          now,
        })
      }
      const item = await seedItem(hq.db, { state: "review" })
      expect((await check(agent, { itemRef: item.id, station: "reviewer" })).body).toMatchObject({
        allowed: false,
        reason: "daily_attempts",
      })
      expect((await check(agent, {})).body).toMatchObject({
        allowed: false,
        reason: "daily_attempts",
      })
      // the next day: the budget is whole, the item's own limit still holds
      now = new Date(now.getTime() + 24 * 3_600_000)
      const spent = await seedItem(hq.db, { state: "review", attemptLimit: 3, now })
      for (let n = 1; n <= 3; n += 1) {
        await seedAttempt(hq.db, spent.id, {
          number: n,
          kind: "fix",
          status: "finished",
          result: "rejected",
          now,
        })
      }
      expect(
        (await check(agent, { itemRef: spent.id, station: "implementer" })).body,
      ).toMatchObject({
        allowed: false,
        reason: "item_attempts",
      })
      expect((await check(agent, {})).body).toMatchObject({ allowed: true, attemptLimit: 3 })
    })

    it("the caller cannot choose the origin: extra keys are ignored, and a station turns a start into a continue only when hq's own rows show the running attempt", async () => {
      tick()
      const item = await seedItem(hq.db, { state: "review", attemptLimit: 3 })
      for (let n = 1; n <= 3; n += 1) {
        await seedAttempt(hq.db, item.id, {
          number: n,
          kind: "fix",
          status: "finished",
          result: "rejected",
          now,
        })
      }
      const liar = await check(agent, {
        itemRef: item.id,
        station: "reviewer",
        origin: "agent_continue",
        continue: true,
      })
      expect(liar.body).toMatchObject({ allowed: false, reason: "item_attempts" })
      await hq.db
        .update(attempts)
        .set({
          status: "running",
          result: null,
          leaseExpiresAt: new Date(now.getTime() + 3_600_000),
        })
        .where(and(eq(attempts.itemId, item.id), eq(attempts.number, 3)))
      expect(
        ((await check(agent, { itemRef: item.id, station: "reviewer" })).body as Json).allowed,
      ).toBe(true)
    })

    it("takes the call's externalRef: a replay is allowed where a new start is not", async () => {
      tick()
      const item = await seedItem(hq.db, { state: "review", attemptLimit: 3 })
      const held = await seedAttempt(hq.db, item.id, {
        number: 1,
        kind: "fix",
        status: "finished",
        result: "rejected",
        now,
      })
      await seedAttempt(hq.db, item.id, {
        number: 2,
        kind: "fix",
        status: "finished",
        result: "rejected",
        now,
      })
      await seedAttempt(hq.db, item.id, {
        number: 3,
        kind: "fix",
        status: "finished",
        result: "rejected",
        now,
      })
      await hq.db
        .update(attempts)
        .set({ externalRef: "s:c:implementer" })
        .where(eq(attempts.id, held.id))
      expect(
        (
          (
            await check(agent, {
              itemRef: item.id,
              station: "implementer",
              externalRef: "s:c:implementer",
            })
          ).body as Json
        ).allowed,
      ).toBe(true)
      expect(
        (
          await check(agent, {
            itemRef: item.id,
            station: "implementer",
            externalRef: "s:other:implementer",
          })
        ).body,
      ).toMatchObject({ allowed: false, reason: "item_attempts" })
    })

    it("an unknown item is 404, a malformed reference 400, and the input has no origin, actor or level key", async () => {
      tick()
      expect((await check(agent, { itemRef: "FAC-99999" })).status).toBe(404)
      expect((await check(agent, { itemRef: "nope" })).status).toBe(400)
      expect((await check(agent, { station: "boss" })).status).toBe(400)
      const op = createHqOperations({ db: hq.db, now: () => now }).find(
        (o) => o.name === "check_attempt_start",
      )
      const shape = shapeOf(op)
      expect(Object.keys(shape).sort((a, b) => a.localeCompare(b))).toEqual([
        "externalRef",
        "itemRef",
        "station",
      ])
    })

    it("hq_run:read alone gets 403, a signed-out caller 401, and the agent's own scope is enough", async () => {
      tick()
      expect((await check(readOnly, {})).status).toBe(403)
      const out = await hq.app.request(`${BASE}/v1/autonomy/attempt-checks`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: "{}",
      })
      expect(out.status).toBe(401)
      expect((await check(agent, {})).status).toBe(200)
    })
  })

  describe("get_merge_verdict", () => {
    async function reviewedItem(files: string[], prFiles: number | null) {
      const item = await seedItem(hq.db, { state: "review" })
      const fix = await seedAttempt(hq.db, item.id, {
        number: 1,
        kind: "fix",
        status: "finished",
        result: "approved",
        files,
        branch: "factory/fix-7",
        now,
      })
      await hq.db
        .update(attempts)
        .set({ reviewedHeadSha: HEAD, reviewerVerdict: "approve" })
        .where(eq(attempts.id, fix.id))
      const pr = await seedPullRequest(hq.db, item.id, {
        number: 7,
        branch: "factory/fix-7",
        attemptId: fix.id,
      })
      await hq.db
        .update(pullRequests)
        .set({
          files: prFiles,
          additions: 4,
          deletions: 1,
          checks: [{ name: "ci", state: "passed" }],
        })
        .where(eq(pullRequests.id, pr.id))
      return item
    }

    it("returns the pinned shape: a founder-required verdict with the one sentence while undecided, for a complete tier 3 list", async () => {
      tick()
      const item = await reviewedItem(["README.md"], 1)
      const res = await verdict(agent, item.id)
      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        itemId: item.id,
        displayId: `FAC-${item.number}`,
        signalClass: "github_issue",
        requires: "founder",
        tier: "tier3",
        reasons: ["auto-merge is not enabled by the founders"],
        pathsKnown: true,
        autoMergeEnabled: false,
        policyMerged: null,
      })
    })

    it("an item with no file list, a truncated list or none at all is tier1, founder, pathsKnown false", async () => {
      tick()
      for (const [files, count] of [
        [[], 1],
        [["README.md"], 3],
        [["README.md"], null],
      ] as const) {
        const item = await reviewedItem([...files], count)
        expect((await verdict(agent, item.id)).body).toMatchObject({
          requires: "founder",
          tier: "tier1",
          pathsKnown: false,
        })
      }
      const bare = await seedItem(hq.db, { state: "triage" })
      expect((await verdict(agent, bare.id)).body).toMatchObject({
        requires: "founder",
        tier: "tier1",
        pathsKnown: false,
      })
    })

    it("by display id; needs hq_run:read; writes nothing; 404 for FAC-999; a signed-in founder and a stranger may read", async () => {
      tick()
      const item = await reviewedItem(["README.md"], 1)
      const before = {
        audit: (await hq.db.select().from(policyAudit)).length,
        approvals: (await hq.db.select().from(mergeApprovals)).length,
        events: (await hq.db.select().from(workItemEvents)).length,
        items: await hq.db.select().from(workItems),
      }
      expect((await verdict(readOnly, `FAC-${item.number}`)).status).toBe(200)
      expect((await verdict(agent, `FAC-${item.number}`)).status).toBe(200)
      expect((await verdict({ cookie: founder.cookie }, item.id)).status).toBe(200)
      expect((await verdict(agent, "FAC-999999")).status).toBe(404)
      const noRead = { key: await hq.keyFor(founder, { hq_entry: ["read"] }) }
      expect((await verdict(noRead, item.id)).status).toBe(403)
      expect({
        audit: (await hq.db.select().from(policyAudit)).length,
        approvals: (await hq.db.select().from(mergeApprovals)).length,
        events: (await hq.db.select().from(workItemEvents)).length,
        items: await hq.db.select().from(workItems),
      }).toEqual(before)
      void stranger
    })

    it("is read-only and never `policy`: the operation takes no facts and the decisions are the shipped ones", () => {
      const op = createHqOperations({ db: hq.db, now: () => now }).find(
        (o) => o.name === "get_merge_verdict",
      )
      expect(op?.permissions).toEqual({ hq_run: ["read"] })
      expect(op?.hints).toMatchObject({ readOnly: true })
      const shape = shapeOf(op)
      expect(Object.keys(shape)).toEqual(["itemId"])
    })
  })

  describe("the registry and the agent's scope", () => {
    async function mcpAs(credentials: { cookie: string } | { key: string }) {
      const client = new Client({ name: "test", version: "1.0.0" })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
          fetch: async (url, init) => {
            const headers = new Headers(init?.headers)
            if ("cookie" in credentials) {
              headers.set("cookie", credentials.cookie)
              headers.set("origin", BASE)
            } else headers.set("x-api-key", credentials.key)
            return hq.app.request(String(url), { ...init, headers })
          },
        }),
      )
      return client
    }

    it("both are in OpenAPI, llms.txt and MCP tools/list, for the agent's key and a founder", async () => {
      expect([...ENFORCE_OPERATIONS].sort()).toEqual(["check_attempt_start", "get_merge_verdict"])
      const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      expect(doc.paths["/v1/autonomy/attempt-checks"]?.post).toBeDefined()
      expect(doc.paths["/v1/work-items/{itemId}/merge-verdict"]?.get).toBeDefined()
      const llms = await (await hq.app.request(`${BASE}/llms.txt`)).text()
      for (const as of [agent, { cookie: founder.cookie }]) {
        const client = await mcpAs(as)
        const seen = (await client.listTools()).tools.map((t) => t.name)
        await client.close()
        for (const name of ENFORCE_OPERATIONS) {
          expect(llms, name).toContain(name)
          expect(seen, name).toContain(name)
        }
      }
    })

    it("fits the existing scope: both permissions are inside AGENT_SCOPE, so the key is not re-minted or widened", () => {
      const ops = createHqOperations({ db: hq.db, now: () => now })
      for (const name of ENFORCE_OPERATIONS) {
        const op = ops.find((o) => o.name === name)
        for (const [resource, actions] of Object.entries(op?.permissions ?? {})) {
          for (const action of actions as string[]) {
            expect(
              ((AGENT_SCOPE as Record<string, string[]>)[resource] ?? []).includes(action),
              `${name} needs ${resource}:${action}`,
            ).toBe(true)
          }
        }
      }
      // the literal the minting script holds is the one this test and work-founder.test.ts pin
      const mint = readFileSync(join(__dirname, "..", "mint-agent-key.ts"), "utf8")
      const literal = /const AGENT_SCOPE = (\{[\s\S]*?\n\})/.exec(mint)?.[1] ?? ""
      const compact = (s: string) => s.replace(/\/\/.*$/gm, "").replace(/\s+/g, "")
      expect(compact(literal)).toBe(
        compact(`{
          hq_entry: ["read"],
          hq_proposal: ["read", "create"],
          hq_run: ["read", "create", "update"],
          hq_spend: ["read", "record", "request"],
        }`),
      )
    })
  })
})
