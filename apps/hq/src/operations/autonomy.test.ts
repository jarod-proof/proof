// The autonomy policy operations, over hq's real app on in-process Postgres. update_autonomy_policy
// is the trust surface of the node: person-only and founder-only, each layer (the front door's strip
// of person-only actions, the handler's own requireFounder) told apart by the message it refuses with.
import { type Caller, invoke } from "@proof/api"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { desc, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { appendAudit } from "../data/policy-audit"
import { autonomyPolicies, policyAudit } from "../db/schema"
import { NEVER_AUTO_MERGE_GLOBS, SIGNAL_CLASSES } from "../policy/constants"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import {
  autonomyOperations,
  AUTONOMY_READ_OPERATIONS,
  FOUNDER_AUTONOMY_OPERATIONS,
} from "./autonomy"
import { createHqOperations } from "./index"

const BASE = "http://localhost:3100"
const T0 = new Date("2026-11-17T12:00:00Z")
const DECIDED_HASH = "b4db50d3991f9454d86de162a8ec78504baad2344f562e64e46bdc03e34a11dc"

/** The agent's key scope as mint-agent-key.ts mints it (the same literal work-founder.test.ts pins). */
const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}

type Json = ReturnType<typeof JSON.parse>
type Harness = Awaited<ReturnType<typeof createHqHarness>>
type Credential = Parameters<Harness["call"]>[0]

const withLevel = (patch: Partial<PolicyConfig["autonomy"]>): PolicyConfig => ({
  ...structuredClone(DEFAULT_POLICY),
  autonomy: { ...DEFAULT_POLICY.autonomy, ...patch },
})

describe("the autonomy operations (real Postgres via PGlite)", () => {
  let hq: Harness
  let founder: TestPerson
  let stranger: TestPerson
  let founderCred: Credential
  let agentKey: { key: string }
  let readKey: { key: string }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
    founderCred = { cookie: founder.cookie }
    agentKey = { key: await hq.keyFor(founder, AGENT_SCOPE) }
    readKey = { key: await hq.keyFor(founder, { hq_run: ["read"] }) }
  })
  afterAll(() => hq.close())

  const get = async (as: Credential, path: string) => {
    const res = await hq.call(as, "GET", path)
    return { status: res.status, body: res.body as unknown as Json }
  }
  const post = async (as: Credential, path: string, body?: unknown) => {
    const res = await hq.call(as, "POST", path, body)
    return { status: res.status, body: res.body as unknown as Json }
  }
  const update = (as: Credential, baseVersion: number, policy: unknown, note?: string) =>
    post(as, "/v1/autonomy/policy", { baseVersion, policy, ...(note ? { note } : {}) })
  const rows = {
    versions: async () => (await hq.db.select().from(autonomyPolicies)).length,
    audit: async (kind?: "policy_refused" | "policy_saved") =>
      (kind
        ? await hq.db.select().from(policyAudit).where(eq(policyAudit.kind, kind))
        : await hq.db.select().from(policyAudit)
      ).length,
  }
  const current = async () =>
    (await get(founderCred, "/v1/autonomy/policy")).body as {
      version: number
      policy: PolicyConfig
    }

  describe("get_autonomy_policy", () => {
    it("reads the defaults at version 0, with the decisions, their hash and what is enforced", async () => {
      const res = await get(founderCred, "/v1/autonomy/policy")
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({
        version: 0,
        policy: DEFAULT_POLICY,
        updatedAt: null,
        updatedBy: null,
        decisions: {
          levelCeiling: FOUNDER_DECISIONS.levelCeiling,
          autoDispatch: false,
          autoMerge: false,
          defaultAfterTimeout: false,
        },
        decisionsHash: DECIDED_HASH,
        neverAutoMerge: [...NEVER_AUTO_MERGE_GLOBS],
        pause: { paused: false, since: null, by: null, note: null },
        autopilot: { on: false },
        unlocks: null,
        enforcement: {
          attemptsPerItem: "enforced",
          attemptsPerDay: "enforced",
          autonomy: "recorded",
          turnLimit: "recorded",
          timeoutMinutes: "recorded",
          headroomReserve: "recorded",
          notifications: "recorded",
          sandboxTools: "recorded",
        },
      })
      // mergeExecutor is absent, not false, until its own node adds it
      expect(Object.keys(res.body.decisions).sort()).toEqual(
        ["autoDispatch", "autoMerge", "defaultAfterTimeout", "levelCeiling"].sort(),
      )
      for (const cls of SIGNAL_CLASSES) {
        expect(res.body.effective[cls]).toEqual({ level: "observe", limitedBy: "policy" })
      }
    })

    it("after a save it shows the version, who and when, and a class at the ceiling reads limitedBy null", async () => {
      const saved = await update(founderCred, 0, withLevel({ sentry: "open_pr" }), "first")
      expect(saved.status).toBe(200)
      expect(saved.body).toEqual({
        version: 1,
        changes: [{ path: "autonomy.sentry", before: "observe", after: "open_pr" }],
      })
      const res = await get(founderCred, "/v1/autonomy/policy")
      expect(res.body).toMatchObject({
        version: 1,
        updatedBy: founder.userId,
        updatedAt: T0.toISOString(),
      })
      expect(res.body.effective.sentry).toEqual({ level: "open_pr", limitedBy: null })
      expect(res.body.effective.manual).toEqual({ level: "observe", limitedBy: "policy" })
    })

    it("effective levels are clamped by a lowered ceiling: limitedBy founder_decision for a class saved at open_pr under a ceiling of observe", async () => {
      const lowered: FounderDecisions = {
        ...structuredClone(FOUNDER_DECISIONS),
        levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, sentry: "observe" },
      }
      const op = autonomyOperations({ db: hq.db, now: hq.now }, lowered).find(
        (o) => o.name === "get_autonomy_policy",
      )
      if (!op) throw new Error("get_autonomy_policy")
      const caller: Caller = {
        organizationId: founder.orgId,
        actor: { type: "user", userId: founder.userId },
        grants: [{ hq_run: ["read"] }],
        via: "session",
      }
      const out = (await invoke(op, {}, { caller })) as {
        effective: Record<string, { level: string; limitedBy: string | null }>
        decisionsHash: string
      }
      expect(out.effective.sentry).toEqual({ level: "observe", limitedBy: "founder_decision" })
      // the hash follows the decisions it was given: a lowered ceiling shows
      expect(out.decisionsHash).not.toBe(DECIDED_HASH)
    })

    it("a stored policy that is unreadable is an error, never the defaults", async () => {
      const lonely = await createHqHarness({ founderEmails: ["f@example.com"] })
      try {
        const f = await lonely.signUp("f@example.com")
        await lonely.db.insert(autonomyPolicies).values({
          version: 1,
          config: {} as PolicyConfig,
          createdAt: T0,
          createdBy: "x",
        })
        const res = await lonely.call({ cookie: f.cookie }, "GET", "/v1/autonomy/policy")
        expect(res.status).toBe(500)
        expect(JSON.stringify(res.body)).toContain("unreadable")
      } finally {
        await lonely.close()
      }
    })

    it("pause and autopilot follow the newest paused or resumed audit row", async () => {
      await appendAudit(hq.db, {
        kind: "paused",
        actorType: "founder",
        actorId: founder.userId,
        message: "stand down",
        now: T0,
      })
      const paused = await get(founderCred, "/v1/autonomy/policy")
      expect(paused.body.pause).toEqual({
        paused: true,
        since: T0.toISOString(),
        by: founder.userId,
        note: "stand down",
      })
      expect(paused.body.autopilot).toEqual({ on: false, reason: "Agents are paused" })
      await appendAudit(hq.db, {
        kind: "resumed",
        actorType: "founder",
        actorId: founder.userId,
        now: new Date(T0.getTime() + 1000),
      })
      const resumed = await get(founderCred, "/v1/autonomy/policy")
      expect(resumed.body.pause.paused).toBe(false)
    })

    it("an agent key may read it; a key without hq_run:read may not", async () => {
      expect((await get(agentKey, "/v1/autonomy/policy")).status).toBe(200)
      expect((await get(readKey, "/v1/autonomy/policy")).status).toBe(200)
      const none = { key: await hq.keyFor(founder, { hq_entry: ["read"] }) }
      expect((await get(none, "/v1/autonomy/policy")).status).toBe(403)
    })
  })

  describe("validate_autonomy_policy", () => {
    it("answers 200 with violations for an object, a string and null, and writes nothing", async () => {
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      const cases: [unknown, string][] = [
        [withLevel({ sentry: "auto_merge" }), "autonomy.sentry"],
        ["a string", "policy"],
        [null, "policy"],
        [{ ...structuredClone(DEFAULT_POLICY), dailyCapUsd: 1 }, "dailyCapUsd"],
      ]
      for (const [policy, path] of cases) {
        const res = await post(agentKey, "/v1/autonomy/policy/validation", { policy })
        expect(res.status, JSON.stringify(policy)).toBe(200)
        expect(res.body.ok).toBe(false)
        expect(res.body.violations.map((v: { path: string }) => v.path)).toContain(path)
      }
      const ok = await post(agentKey, "/v1/autonomy/policy/validation", {
        policy: withLevel({ posthog: "open_pr" }),
      })
      expect(ok.body).toEqual({ ok: true, violations: [] })
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("an absent policy is a violation, not a crash", async () => {
      const res = await post(founderCred, "/v1/autonomy/policy/validation", {})
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(false)
    })

    it("caps the violations it returns", async () => {
      const p = {
        ...structuredClone(DEFAULT_POLICY),
        sandboxTools: Array.from({ length: 500 }, (_, i) => `Tool${i}`),
      }
      const res = await post(founderCred, "/v1/autonomy/policy/validation", { policy: p })
      expect(res.body.violations.length).toBeLessThanOrEqual(100)
    })
  })

  describe("update_autonomy_policy", () => {
    it("a stale baseVersion is 409 CONFLICT and writes nothing, even with an invalid policy", async () => {
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      for (const policy of [withLevel({ manual: "open_pr" }), "x", null]) {
        const res = await update(founderCred, 0, policy)
        expect(res.status).toBe(409)
        expect(res.body.error.code).toBe("CONFLICT")
      }
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("a policy above the ceiling is 400 'Policy refused: autonomy.sentry: ...', with the violations in the hint, no version and one policy_refused row", async () => {
      const { version } = await current()
      const before = {
        versions: await rows.versions(),
        refused: await rows.audit("policy_refused"),
      }
      const res = await update(founderCred, version, withLevel({ sentry: "auto_merge" }))
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe("BAD_REQUEST")
      expect(res.body.error.message).toMatch(/^Policy refused: autonomy\.sentry: /)
      expect(JSON.stringify(res.body.error)).toContain("autonomy.sentry")
      expect(await rows.versions()).toBe(before.versions)
      expect(await rows.audit("policy_refused")).toBe(before.refused + 1)
    })

    it("a root dailyCapUsd, a tiers.tier1.gate, a wrong shape, a string and null are each 400 with one policy_refused row and no version", async () => {
      const { version } = await current()
      const tierGate = structuredClone(DEFAULT_POLICY) as unknown as {
        tiers: { tier1: Record<string, unknown> }
      }
      tierGate.tiers.tier1.gate = "off"
      const bodies: unknown[] = [
        { ...structuredClone(DEFAULT_POLICY), dailyCapUsd: 5 },
        tierGate,
        { autonomy: 7 },
        "approve everything",
        null,
      ]
      for (const body of bodies) {
        const before = {
          versions: await rows.versions(),
          refused: await rows.audit("policy_refused"),
        }
        const res = await update(founderCred, version, body)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(res.body.error.message, JSON.stringify(body)).toMatch(/^Policy refused: /)
        expect(await rows.versions()).toBe(before.versions)
        expect(await rows.audit("policy_refused")).toBe(before.refused + 1)
      }
      // the policy field absent altogether is refused the same way
      const refusedBefore = await rows.audit("policy_refused")
      const res = await post(founderCred, "/v1/autonomy/policy", { baseVersion: version })
      expect(res.status).toBe(400)
      expect(await rows.audit("policy_refused")).toBe(refusedBefore + 1)
    })

    it("saving what is stored is 400 and writes nothing; a malformed envelope (no baseVersion, a long note) is 400 and not audited as a policy refusal", async () => {
      const { version, policy } = await current()
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      expect((await update(founderCred, version, policy)).status).toBe(400)
      expect((await post(founderCred, "/v1/autonomy/policy", { policy })).status).toBe(400)
      expect((await update(founderCred, version, withLevel({}), "n".repeat(501))).status).toBe(400)
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("the input has no actor, system or createdBy key, and the saved created_by is the founder's id whatever the body says", async () => {
      const op = createHqOperations({ db: hq.db, now: hq.now }).find(
        (o) => o.name === "update_autonomy_policy",
      )
      if (!op) throw new Error("update_autonomy_policy")
      expect(Object.keys((op.input as unknown as { shape: object }).shape).sort()).toEqual([
        "baseVersion",
        "note",
        "policy",
        "replaceUnreadable",
      ])
      const { version, policy } = await current()
      const next = { ...policy, attempts: { ...policy.attempts, perDay: 31 } }
      const res = await post(founderCred, "/v1/autonomy/policy", {
        baseVersion: version,
        policy: next,
        createdBy: "system:tuning",
        actor: { type: "system", id: "system:tuning" },
        system: { kind: "narrow", changes: [] },
        founderId: "someone-else",
      })
      expect(res.status).toBe(200)
      const [row] = await hq.db
        .select()
        .from(autonomyPolicies)
        .orderBy(desc(autonomyPolicies.version))
        .limit(1)
      expect(row?.version).toBe(version + 1)
      expect(row?.createdBy).toBe(founder.userId)
      const [audit] = await hq.db
        .select()
        .from(policyAudit)
        .where(eq(policyAudit.kind, "policy_saved"))
        .orderBy(desc(policyAudit.seq))
        .limit(1)
      expect(audit).toMatchObject({ actorType: "founder", actorId: founder.userId })
    })

    it("a foreign Origin is 403 and writes nothing", async () => {
      const { version, policy } = await current()
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      const res = await hq.app.request(`${BASE}/v1/autonomy/policy`, {
        method: "POST",
        headers: {
          cookie: founder.cookie,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          baseVersion: version,
          policy: { ...policy, attempts: { ...policy.attempts, perDay: 12 } },
        }),
      })
      expect(res.status).toBe(403)
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("a signed-in non-founder gets 403 and nothing is written", async () => {
      const { version, policy } = await current()
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      const res = await update({ cookie: stranger.cookie }, version, {
        ...policy,
        attempts: { ...policy.attempts, perDay: 12 },
      })
      expect(res.status).toBe(403)
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("front door alone: an agent key, even one minted with hq_proposal:decide, is stripped (Missing permission)", async () => {
      const { version, policy } = await current()
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      const body = { ...policy, attempts: { ...policy.attempts, perDay: 12 } }
      const minted = {
        key: await hq.keyFor(founder, {
          ...AGENT_SCOPE,
          hq_proposal: ["read", "create", "decide"],
        }),
      }
      const writer = { key: await hq.keyFor(founder, { hq_run: ["read", "update", "create"] }) }
      for (const as of [agentKey, minted, writer]) {
        const res = await update(as, version, body)
        expect(res.status).toBe(403)
        expect(res.body.error.message).toBe("Missing permission: hq_proposal:decide")
      }
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("handler alone: a key, an OAuth caller and a signed-in non-founder are refused with every grant held", async () => {
      const { version, policy } = await current()
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      const op = createHqOperations({ db: hq.db, now: hq.now }).find(
        (o) => o.name === "update_autonomy_policy",
      )
      if (!op) throw new Error("update_autonomy_policy")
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
        await expect(
          invoke(
            op,
            {
              baseVersion: version,
              policy: { ...policy, attempts: { ...policy.attempts, perDay: 12 } },
            },
            { caller },
          ),
          caller.via,
        ).rejects.toMatchObject({ code: "FORBIDDEN" })
      }
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })
  })

  describe("list_policy_changes and list_policy_audit", () => {
    it("the change log lists every save newest first, with who, when and the note", async () => {
      const res = await get(agentKey, "/v1/autonomy/policy/changes")
      expect(res.status).toBe(200)
      const { changes } = res.body as {
        changes: { version: number; by: string; note: string | null }[]
      }
      const listed = changes.map((c) => c.version)
      expect(listed).toEqual(listed.slice().sort((a, b) => b - a))
      expect(changes.at(-1)).toMatchObject({ version: 1, by: founder.userId, note: "first" })
      const paged = await get(agentKey, "/v1/autonomy/policy/changes?limit=1")
      expect(paged.body.changes).toHaveLength(1)
      expect(paged.body.nextCursor).not.toBeNull()
      const next = await get(
        agentKey,
        `/v1/autonomy/policy/changes?limit=1&cursor=${encodeURIComponent(paged.body.nextCursor)}`,
      )
      expect(next.body.changes[0].version).toBeLessThan(paged.body.changes[0].version)
      expect((await get(agentKey, "/v1/autonomy/policy/changes?limit=51")).status).toBe(400)
    })

    it("the audit lists saves and refusals newest first, filters by kind and pages", async () => {
      const all = await get(agentKey, "/v1/autonomy/audit?limit=100")
      expect(all.status).toBe(200)
      const kinds = new Set(all.body.events.map((e: { kind: string }) => e.kind))
      expect(kinds.has("policy_saved")).toBe(true)
      expect(kinds.has("policy_refused")).toBe(true)
      const seqs = all.body.events.map((e: { seq: number }) => e.seq)
      expect(seqs).toEqual([...seqs].sort((a: number, b: number) => b - a))
      const refused = await get(agentKey, "/v1/autonomy/audit?kind=policy_refused&limit=2")
      expect(refused.body.events).toHaveLength(2)
      expect(refused.body.events.every((e: { kind: string }) => e.kind === "policy_refused")).toBe(
        true,
      )
      expect(refused.body.events[0]).toMatchObject({
        actorType: "founder",
        actorId: founder.userId,
        reason: null,
      })
      expect(refused.body.nextCursor).not.toBeNull()
      expect((await get(agentKey, "/v1/autonomy/audit?kind=nonsense")).status).toBe(400)
    })

    it("a signed-in non-founder is 403 on both", async () => {
      for (const path of ["/v1/autonomy/policy/changes", "/v1/autonomy/audit"]) {
        expect((await get({ cookie: stranger.cookie }, path)).status, path).toBe(403)
      }
    })
  })

  describe("the registry", () => {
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

    it("all five are in OpenAPI, llms.txt and MCP tools/list for a founder session", async () => {
      expect([...AUTONOMY_READ_OPERATIONS, ...FOUNDER_AUTONOMY_OPERATIONS].sort()).toEqual(
        [
          "get_autonomy_policy",
          "list_policy_audit",
          "list_policy_changes",
          "update_autonomy_policy",
          "validate_autonomy_policy",
        ].sort(),
      )
      const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      const paths: [string, string][] = [
        ["/v1/autonomy/policy", "get"],
        ["/v1/autonomy/policy", "post"],
        ["/v1/autonomy/policy/validation", "post"],
        ["/v1/autonomy/policy/changes", "get"],
        ["/v1/autonomy/audit", "get"],
      ]
      for (const [path, method] of paths) expect(doc.paths[path]?.[method], path).toBeDefined()
      const llms = await (await hq.app.request(`${BASE}/llms.txt`)).text()
      const client = await mcpAs({ cookie: founder.cookie })
      const seen = (await client.listTools()).tools.map((t) => t.name)
      await client.close()
      for (const name of [...AUTONOMY_READ_OPERATIONS, ...FOUNDER_AUTONOMY_OPERATIONS]) {
        expect(llms, name).toContain(name)
        expect(seen, name).toContain(name)
      }
    })

    it("a key sees the reads in tools/list and never update_autonomy_policy, even one minted with decide; calling it by name is refused and writes nothing", async () => {
      const minted = {
        key: await hq.keyFor(founder, {
          ...AGENT_SCOPE,
          hq_proposal: ["read", "create", "decide"],
        }),
      }
      const { version, policy } = await current()
      const before = { versions: await rows.versions(), audit: await rows.audit() }
      for (const as of [agentKey, minted]) {
        const client = await mcpAs(as)
        const tools = (await client.listTools()).tools.map((t) => t.name)
        for (const name of AUTONOMY_READ_OPERATIONS) expect(tools, name).toContain(name)
        for (const name of FOUNDER_AUTONOMY_OPERATIONS) expect(tools, name).not.toContain(name)
        const result = (await client.callTool({
          name: "update_autonomy_policy",
          arguments: {
            baseVersion: version,
            policy: { ...policy, attempts: { ...policy.attempts, perDay: 13 } },
          },
        })) as { isError?: boolean; content: { text: string }[] }
        expect(result.isError).toBe(true)
        expect(result.content[0]?.text).toContain("Missing permission: hq_proposal:decide")
        await client.close()
      }
      expect({ versions: await rows.versions(), audit: await rows.audit() }).toEqual(before)
    })

    it("update_autonomy_policy asks for the person-only action; the reads need hq_run:read and are read-only", () => {
      const ops = createHqOperations({ db: hq.db, now: hq.now })
      const byName = (n: string) => ops.find((o) => o.name === n)
      expect(byName("update_autonomy_policy")?.permissions).toEqual({ hq_proposal: ["decide"] })
      for (const name of AUTONOMY_READ_OPERATIONS) {
        expect(byName(name)?.permissions, name).toEqual({ hq_run: ["read"] })
        expect(byName(name)?.hints, name).toMatchObject({ readOnly: true })
      }
      expect(byName("update_autonomy_policy")?.description).toMatch(/founder/i)
    })

    it("no operation the agent's scope reaches can change the policy: only the read-only validation takes a policy", () => {
      const ops = createHqOperations({ db: hq.db, now: hq.now })
      const reachable = ops.filter((op) =>
        Object.entries(op.permissions).every(([resource, actions]) =>
          (actions as string[]).every((a) =>
            ((AGENT_SCOPE as Record<string, string[]>)[resource] ?? []).includes(a),
          ),
        ),
      )
      expect(reachable.length).toBeGreaterThan(10)
      const POLICY_INPUTS = [
        "policy",
        "level",
        "levels",
        "flags",
        "decisions",
        "paused",
        "autonomy",
      ]
      for (const op of reachable) {
        const shape = (op.input as unknown as { shape?: Record<string, unknown> }).shape ?? {}
        const keys = Object.keys(shape).filter((k) => POLICY_INPUTS.includes(k))
        if (keys.length > 0) {
          expect(op.name).toBe("validate_autonomy_policy")
          expect(op.hints).toMatchObject({ readOnly: true })
        }
      }
      expect(reachable.map((o) => o.name)).not.toContain("update_autonomy_policy")
    })
  })
})

// A founder's save over an unreadable stored policy (A4, the follow-up to A3's review): the explicit
// opt-in `replaceUnreadable`, a person-only input of the same person-only operation.
describe("replacing an unreadable stored policy (real Postgres via PGlite)", () => {
  let hq: Harness
  let founder: TestPerson
  let stranger: TestPerson
  let founderCred: Credential
  let agentKey: { key: string }
  let mintedKey: { key: string }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
    founderCred = { cookie: founder.cookie }
    agentKey = { key: await hq.keyFor(founder, AGENT_SCOPE) }
    mintedKey = {
      key: await hq.keyFor(founder, { ...AGENT_SCOPE, hq_proposal: ["read", "create", "decide"] }),
    }
    // version 1 is stored and does not read
    await hq.db.insert(autonomyPolicies).values({
      version: 1,
      config: { autonomy: 7 } as unknown as PolicyConfig,
      createdAt: T0,
      createdBy: "writer",
    })
  })
  afterAll(() => hq.close())

  const post = async (as: Credential, body: unknown) => {
    const res = await hq.call(as, "POST", "/v1/autonomy/policy", body)
    return { status: res.status, body: res.body as unknown as Json }
  }
  const counts = async () => ({
    versions: (await hq.db.select().from(autonomyPolicies)).length,
    audit: (await hq.db.select().from(policyAudit)).length,
  })
  const fix = (extra: Record<string, unknown> = {}) => ({
    baseVersion: 1,
    replaceUnreadable: 1,
    policy: withLevel({ sentry: "open_pr" }),
    ...extra,
  })

  it("a read of the unreadable policy is the 500 and says which version to name", async () => {
    const res = await hq.call(founderCred, "GET", "/v1/autonomy/policy")
    expect(res.status).toBe(500)
    expect(JSON.stringify(res.body)).toContain("replaceUnreadable")
    expect(JSON.stringify(res.body)).toContain("version 1")
  })

  it("an agent's key, even one minted with decide, is stripped at the front door and nothing is written", async () => {
    const before = await counts()
    for (const as of [agentKey, mintedKey]) {
      const res = await post(as, fix())
      expect(res.status).toBe(403)
      expect(res.body.error.message).toBe("Missing permission: hq_proposal:decide")
    }
    expect(await counts()).toEqual(before)
  })

  it("handler alone: a key, an OAuth caller and a non-founder session are FORBIDDEN with replaceUnreadable set", async () => {
    const before = await counts()
    const op = createHqOperations({ db: hq.db, now: hq.now }).find(
      (o) => o.name === "update_autonomy_policy",
    )
    if (!op) throw new Error("update_autonomy_policy")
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
      await expect(invoke(op, fix(), { caller }), caller.via).rejects.toMatchObject({
        code: "FORBIDDEN",
      })
    }
    expect(await counts()).toEqual(before)
  })

  it("a non-founder session and a foreign Origin are 403 and write nothing", async () => {
    const before = await counts()
    expect((await post({ cookie: stranger.cookie }, fix())).status).toBe(403)
    const res = await hq.app.request(`${BASE}/v1/autonomy/policy`, {
      method: "POST",
      headers: {
        cookie: founder.cookie,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify(fix()),
    })
    expect(res.status).toBe(403)
    expect(await counts()).toEqual(before)
  })

  it("without the opt-in the save is the 400 A3 pinned; a wrong or stale value is 409; a bad one is 400; none write a version", async () => {
    const before = await counts()
    const bare = await post(founderCred, {
      baseVersion: 1,
      policy: withLevel({ sentry: "open_pr" }),
    })
    expect(bare.status).toBe(400)
    expect(bare.body.error.message).toMatch(/^Policy refused: /)
    for (const [name, body] of [
      ["a stale baseVersion", fix({ baseVersion: 0 })],
      ["a replaceUnreadable that is not the stored version", fix({ replaceUnreadable: 2 })],
      ["a replaceUnreadable of 0", fix({ replaceUnreadable: 0 })],
    ] as const) {
      const res = await post(founderCred, body)
      expect(res.status, name).toBe(409)
      expect(res.body.error.code, name).toBe("CONFLICT")
    }
    for (const replaceUnreadable of [1.5, -1, "1", null, true]) {
      expect((await post(founderCred, fix({ replaceUnreadable }))).status).toBe(400)
    }
    expect((await counts()).versions).toBe(before.versions)
    // only the unreadable refusal of the bare call left a row
    expect((await counts()).audit).toBe(before.audit + 1)
  })

  it("the opt-in does not skip validation: above the ceiling, a wrong shape, a string and null are 400 with one policy_refused row each and no version", async () => {
    const bodies: unknown[] = [
      withLevel({ sentry: "auto_merge" }),
      { ...structuredClone(DEFAULT_POLICY), dailyCapUsd: 5 },
      { autonomy: 7 },
      "approve everything",
      null,
    ]
    for (const policy of bodies) {
      const before = await counts()
      const res = await post(founderCred, fix({ policy }))
      expect(res.status, JSON.stringify(policy)).toBe(400)
      expect(res.body.error.message, JSON.stringify(policy)).toMatch(/^Policy refused: /)
      const after = await counts()
      expect(after.versions).toBe(before.versions)
      expect(after.audit).toBe(before.audit + 1)
    }
    const stillBroken = await hq.call(founderCred, "GET", "/v1/autonomy/policy")
    expect(stillBroken.status).toBe(500)
  })

  it("a founder session with a trusted Origin and the stored version replaces it: 200, version 2, readable, audited with replacedUnreadable", async () => {
    const res = await post(founderCred, fix({ note: "repaired by hand" }))
    expect(res.status).toBe(200)
    expect(res.body.version).toBe(2)
    const read = await hq.call(founderCred, "GET", "/v1/autonomy/policy")
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ version: 2, updatedBy: founder.userId })
    const audit = await hq.call(founderCred, "GET", "/v1/autonomy/audit?kind=policy_saved")
    expect((audit.body as unknown as Json).events[0]).toMatchObject({
      kind: "policy_saved",
      actorId: founder.userId,
      message: "repaired by hand",
      detail: { replacedUnreadable: 1 },
    })
    // it was the one use: the stored version reads now, so the same call is a stale one
    expect((await post(founderCred, fix())).status).toBe(409)
  })
})
