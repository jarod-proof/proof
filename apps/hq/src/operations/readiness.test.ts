// The readiness operations over hq's real app on in-process Postgres. A result is a recorded probe
// fact the agent's key may write (hq stamps the time); an attestation, a probe request and a setup
// request are a founder's, person-only at both layers. Nothing here changes what an agent may do.
import { type Caller, invoke } from "@proof/api"
import { PERSON_ONLY_ACTIONS } from "@proof/auth"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { forceState, seedAttempt, seedItem } from "../data/work.test.helpers"
import {
  attempts,
  policyAudit,
  readinessAttestations,
  readinessProbeRequests,
  readinessResults,
  readinessSetups,
  workItems,
} from "../db/schema"
import { SETUP_BRIEFS } from "../policy/readiness"
import { createHqOperations } from "./index"
import { AGENT_READINESS_OPERATIONS, FOUNDER_READINESS_OPERATIONS } from "./readiness"

const BASE = "http://localhost:3100"
const DAY_MS = 86_400_000
const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}

const iso = z.string().datetime()
const checkSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  finding: z.string().nullable(),
  status: z.enum(["pass", "partial", "missing", "unknown"]),
  source: z.enum(["probe", "attested", "none"]),
  evidence: z.array(z.string()),
  probedAt: iso.nullable(),
  attestedBy: z.string().nullable(),
  expiresAt: iso.nullable(),
  probeKind: z.string().nullable(),
  attestable: z.boolean(),
})
const readinessReply = z.strictObject({
  repos: z.array(
    z.strictObject({
      repo: z.string(),
      probedAt: iso.nullable(),
      passing: z.number().int(),
      total: z.literal(10),
      groups: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          why: z.string(),
          checks: z.array(checkSchema),
        }),
      ),
      unlocks: z.array(
        z.strictObject({
          level: z.string(),
          state: z.enum(["reached", "partial", "locked"]),
          needs: z.string(),
          missing: z.array(z.string()),
          journeys: z.strictObject({ covered: z.number(), total: z.number() }).nullable(),
          blockedByDecision: z.boolean(),
        }),
      ),
      setups: z.array(
        z.strictObject({
          checkId: z.string(),
          journeyId: z.string().nullable(),
          title: z.string(),
          open: z.strictObject({ itemId: z.string(), displayId: z.string() }).nullable(),
        }),
      ),
      probeRequestedAt: iso.nullable(),
    }),
  ),
})

type Harness = Awaited<ReturnType<typeof createHqHarness>>
type Credential = Parameters<Harness["call"]>[0]
type Json = ReturnType<typeof JSON.parse>

const REPO = "acme/web"
const pass = (checkId: string, extra: object = {}) => ({
  checkId,
  status: "pass",
  detail: "found it",
  evidence: ["Makefile:3"],
  ...extra,
})

describe("the readiness operations (real Postgres via PGlite)", () => {
  let hq: Harness
  let founder: TestPerson
  let stranger: TestPerson
  let agent: { key: string }
  let minted: { key: string }
  let now = new Date("2026-11-17T12:00:00Z")

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => now })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
    agent = { key: await hq.keyFor(founder, AGENT_SCOPE) }
    // a key minted with decide: the front door strips person-only actions from every key
    minted = {
      key: await hq.keyFor(founder, { ...AGENT_SCOPE, hq_proposal: ["read", "create", "decide"] }),
    }
    await seedItem(hq.db, { repo: REPO })
  })
  afterAll(async () => {
    await hq.close()
  })

  const asFounder = (): Credential => ({ cookie: founder.cookie })
  const record = (as: Credential, body: unknown) =>
    hq.call(as, "POST", "/v1/readiness/results", body)
  const get = (as: Credential, repo = REPO) =>
    hq.call(as, "GET", `/v1/readiness?repo=${encodeURIComponent(repo)}`)
  const counts = async () => ({
    results: (await hq.db.select().from(readinessResults)).length,
    attestations: (await hq.db.select().from(readinessAttestations)).length,
    probeRequests: (await hq.db.select().from(readinessProbeRequests)).length,
    setups: (await hq.db.select().from(readinessSetups)).length,
    items: (await hq.db.select().from(workItems)).length,
    attempts: (await hq.db.select().from(attempts)).length,
    audit: (await hq.db.select().from(policyAudit)).length,
  })

  const FOUNDER_WRITES = [
    [
      "attest_readiness_check",
      "/v1/readiness/attestations",
      { repo: REPO, checkId: "one_command", note: "I ran it" },
    ],
    ["request_readiness_probe", "/v1/readiness/probe-requests", { repo: REPO }],
    [
      "request_readiness_setup",
      "/v1/readiness/setups",
      { repo: REPO, checkId: "e2e_on_production" },
    ],
  ] as const

  it("the five operations exist with the permissions the plan names, and the agent's key scope is untouched", () => {
    const ops = createHqOperations({ db: hq.db, now: hq.now })
    const byName = (n: string) => ops.find((o) => o.name === n)
    expect(byName("get_readiness")?.permissions).toEqual({ hq_run: ["read"] })
    expect(byName("record_readiness_result")?.permissions).toEqual({ hq_run: ["update"] })
    for (const [name] of FOUNDER_WRITES) {
      expect(byName(name)?.permissions, name).toEqual({ hq_proposal: ["decide"] })
      expect(byName(name)?.description, name).toMatch(/founder/i)
    }
    expect([...AGENT_READINESS_OPERATIONS].sort()).toEqual(
      ["get_readiness", "record_readiness_result"].sort(),
    )
    expect([...FOUNDER_READINESS_OPERATIONS].sort()).toEqual(FOUNDER_WRITES.map(([n]) => n).sort())
    const personOnly: Record<string, readonly string[]> = PERSON_ONLY_ACTIONS
    for (const name of AGENT_READINESS_OPERATIONS) {
      for (const [resource, actions] of Object.entries(byName(name)?.permissions ?? {})) {
        for (const action of actions as string[]) {
          expect(personOnly[resource] ?? [], name).not.toContain(action)
          expect((AGENT_SCOPE as Record<string, string[]>)[resource] ?? [], name).toContain(action)
        }
      }
    }
  })

  describe("record_readiness_result", () => {
    it("the agent's key records a result; hq stamps the time, whatever probedAt, fulfilledAt or recordedBy the body claims", async () => {
      const res = await record(agent, {
        repo: REPO,
        results: [
          pass("one_command", {
            probedAt: "2099-01-01T00:00:00Z",
            fulfilledAt: "2099-01-01T00:00:00Z",
            recordedBy: "someone-else",
            attestedBy: "someone-else",
          }),
        ],
        probedAt: "2099-01-01T00:00:00Z",
      })
      // an unknown key is dropped, never read: the reply is 200 and the stored row is hq's
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ recorded: 1 })
      const stored = await hq.db.select().from(readinessResults)
      for (const r of stored) {
        expect(r.probedAt).toEqual(now)
        expect(r.recordedBy).not.toBe("someone-else")
      }
      expect(stored).toHaveLength(1)
    })

    it("a probe request asked for first is fulfilled by the recording, at hq's clock", async () => {
      now = new Date("2026-11-17T13:00:00Z")
      expect(
        (await hq.call(asFounder(), "POST", "/v1/readiness/probe-requests", { repo: REPO })).status,
      ).toBe(200)
      now = new Date("2026-11-17T13:05:00Z")
      const res = await record(agent, {
        repo: REPO,
        results: [pass("preview_deploys"), pass("session_replay")],
        fulfilledAt: "2001-01-01T00:00:00Z",
      })
      expect(res.status).toBe(200)
      const [request] = await hq.db
        .select()
        .from(readinessProbeRequests)
        .where(eq(readinessProbeRequests.repo, REPO))
      expect(request?.fulfilledAt).toEqual(now)
    })

    it("refuses a pass on a partial-only check, an upper-case or unknown repo, an over-long detail and a bad journey id: 400 and no row", async () => {
      const before = await counts()
      const bad = [
        { repo: REPO, results: [pass("feature_flags")] },
        { repo: REPO, results: [pass("seeded_data")] },
        { repo: REPO, results: [pass("source_maps")] },
        { repo: "Acme/Web", results: [pass("one_command")] },
        { repo: "acme/never-heard-of", results: [pass("one_command")] },
        { repo: REPO, results: [pass("one_command", { detail: "d".repeat(301) })] },
        { repo: REPO, results: [pass("one_command", { evidence: Array(11).fill("e") })] },
        {
          repo: REPO,
          results: [
            pass("e2e_core_journeys", { data: { journeys: [{ id: "a b", covered: true }] } }),
          ],
        },
        { repo: REPO, results: [] },
      ]
      for (const body of bad) {
        const res = await record(agent, body)
        expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400)
      }
      expect(await counts()).toEqual(before)
    })

    it("a recorded pass never changes any policy or level: get_autonomy_policy.effective is the same before and after", async () => {
      const read = async () =>
        (await hq.call(agent, "GET", "/v1/autonomy/policy")).body as unknown as Json
      const before = await read()
      const res = await record(agent, {
        repo: REPO,
        results: [pass("revert_rollback"), pass("e2e_on_production"), pass("preview_deploys")],
      })
      expect(res.status).toBe(200)
      const after = await read()
      expect(after.effective).toEqual(before.effective)
      expect(after.policy).toEqual(before.policy)
      expect(after.version).toBe(before.version)
      const tier3 = after.unlocks?.find((u: { level: string }) => u.level === "auto_merge_tier3")
      expect(tier3?.state).toBe("locked")
    })

    it("a read-only key cannot record", async () => {
      const readOnly = { key: await hq.keyFor(founder, { hq_run: ["read"] }) }
      const before = await counts()
      expect((await record(readOnly, { repo: REPO, results: [pass("one_command")] })).status).toBe(
        403,
      )
      expect(await counts()).toEqual(before)
    })
  })

  describe("the founder's three writes: person-only at both layers", () => {
    it("front door alone: the agent's key, plain or minted with hq_proposal:decide, is stripped (Missing permission)", async () => {
      const before = await counts()
      for (const [name, path, body] of FOUNDER_WRITES) {
        for (const as of [agent, minted]) {
          const res = await hq.call(as, "POST", path, body)
          expect(res.status, name).toBe(403)
          expect(res.body.error.message, name).toBe("Missing permission: hq_proposal:decide")
        }
      }
      expect(await counts()).toEqual(before)
    })

    it("handler alone: a key, an OAuth caller and a signed-in non-founder are refused with every grant held, before the input is looked at", async () => {
      const before = await counts()
      const ops = createHqOperations({ db: hq.db, now: hq.now })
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
      // each body is one a later check would refuse as BAD_REQUEST: an unattestable check, an
      // unknown repo, a check with no brief. FORBIDDEN comes first, so the founder check is first.
      const bodies: Record<string, object> = {
        attest_readiness_check: { repo: "acme/nobody", checkId: "e2e_core_journeys", note: "x" },
        request_readiness_probe: { repo: "acme/nobody" },
        request_readiness_setup: { repo: "acme/nobody", checkId: "preview_deploys" },
      }
      for (const [name] of FOUNDER_WRITES) {
        const op = ops.find((o) => o.name === name)
        if (!op) throw new Error(name)
        for (const caller of callers) {
          await expect(
            invoke(op, bodies[name] ?? {}, { caller }),
            `${name} ${caller.via}`,
          ).rejects.toMatchObject({
            code: "FORBIDDEN",
          })
        }
      }
      expect(await counts()).toEqual(before)
    })

    it("a non-founder's session and a founder's write from a foreign Origin are 403", async () => {
      const before = await counts()
      for (const [name, path, body] of FOUNDER_WRITES) {
        expect((await hq.call({ cookie: stranger.cookie }, "POST", path, body)).status, name).toBe(
          403,
        )
        const res = await hq.app.request(`${BASE}${path}`, {
          method: "POST",
          headers: {
            cookie: founder.cookie,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
        expect(res.status, name).toBe(403)
      }
      expect(await counts()).toEqual(before)
    })

    it("a founder's session with a trusted Origin: attest lasts 30 days, a probe request is recorded, and the agent's reads show them", async () => {
      const attested = await hq.call(asFounder(), "POST", "/v1/readiness/attestations", {
        repo: "Acme/Web",
        checkId: "seeded_data",
        note: "I ran it twice",
      })
      expect(attested.status).toBe(200)
      expect(attested.body).toEqual({
        expiresAt: new Date(now.getTime() + 30 * DAY_MS).toISOString(),
      })
      const [row] = await hq.db.select().from(readinessAttestations)
      expect(row).toMatchObject({ repo: REPO, attestedBy: founder.userId, attestedAt: now })
      const bad = await hq.call(asFounder(), "POST", "/v1/readiness/attestations", {
        repo: REPO,
        checkId: "e2e_core_journeys",
        note: "x",
      })
      expect(bad.status).toBe(400)
      const probe = await hq.call(asFounder(), "POST", "/v1/readiness/probe-requests", {
        repo: REPO,
      })
      expect(probe.status).toBe(200)
      expect(iso.safeParse((probe.body as unknown as Json).requestedAt).success).toBe(true)
      const read = readinessReply.parse((await get(agent)).body)
      const check = read.repos[0]?.groups
        .flatMap((g) => g.checks)
        .find((c) => c.id === "seeded_data")
      expect(check).toMatchObject({ source: "attested", attestedBy: founder.userId })
    })

    it("an attestation read after 31 days is not counted", async () => {
      const real = now
      try {
        now = new Date(real.getTime() + 31 * DAY_MS)
        const read = readinessReply.parse((await get(agent)).body)
        const check = read.repos[0]?.groups
          .flatMap((g) => g.checks)
          .find((c) => c.id === "seeded_data")
        expect(check).toMatchObject({ source: "none", attestedBy: null, expiresAt: null })
      } finally {
        now = real
      }
    })
  })

  describe("request_readiness_setup", () => {
    const seedJourneys = () =>
      record(agent, {
        repo: REPO,
        results: [
          pass("e2e_core_journeys", {
            status: "partial",
            data: {
              journeys: [
                { id: "login", covered: false },
                { id: "signup", covered: true },
              ],
            },
          }),
        ],
      })

    it("label mode (the shipped default): the item and the setup row, started false, the brief, no attempt; request_attempt for that item is BAD_REQUEST with the label hint", async () => {
      expect((await seedJourneys()).status).toBe(200)
      const before = await counts()
      const res = await hq.call(asFounder(), "POST", "/v1/readiness/setups", {
        repo: REPO,
        checkId: "e2e_core_journeys",
        journeyId: "login",
      })
      expect(res.status).toBe(200)
      const body = res.body as unknown as Json
      expect(Object.keys(body).sort()).toEqual(
        ["brief", "dispatch", "displayId", "itemId", "message", "started"].sort(),
      )
      expect(body).toMatchObject({ started: false, dispatch: "label" })
      expect(body.brief).toContain("agent:build")
      expect(body.brief).toMatch(/starts nothing/i)
      expect(body.brief).toContain(SETUP_BRIEFS.e2e_core_journeys?.("login"))
      expect(await counts()).toEqual({
        ...before,
        setups: before.setups + 1,
        items: before.items + 1,
        audit: before.audit + 1,
      })
      const attempt = await hq.call(
        asFounder(),
        "POST",
        `/v1/work-items/${body.itemId}/attempt-requests`,
        {
          kind: "investigate",
        },
      )
      expect(attempt.status).toBe(400)
      expect(JSON.stringify(attempt.body)).toContain("agent:build")
    })

    it("the setup's item is a readiness_setup: its heartbeat naming a workflow file is refused (Task 5's setup_path), a clean path is recorded", async () => {
      const [setup] = await hq.db
        .select()
        .from(readinessSetups)
        .where(eq(readinessSetups.journeyId, "login"))
      if (!setup) throw new Error("the label-mode test made no setup")
      await forceState(hq.db, setup.itemId, "attempt", now)
      const fix = await seedAttempt(hq.db, setup.itemId, {
        number: 1,
        kind: "fix",
        status: "running",
        result: null,
        leaseExpiresAt: new Date(now.getTime() + 600 * 60_000),
        branch: "factory/setup-login",
        now,
      })
      const beat = (files: string[]) =>
        hq.call(agent, "POST", `/v1/attempts/${fix.id}/heartbeat`, { files })
      const refused = await beat([".github/workflows/e2e.yml"])
      expect(refused.status).toBe(403)
      expect(refused.body.error.message).toMatch(/^Policy: /)
      const audit = await hq.db
        .select()
        .from(policyAudit)
        .where(eq(policyAudit.subject, setup.itemId))
      expect(audit.filter((r) => r.reason === "setup_path")).toHaveLength(1)
      const stored = await hq.db.select().from(attempts).where(eq(attempts.id, fix.id))
      expect(stored[0]?.files).toEqual([])
      expect((await beat(["e2e/login.e2e.ts"])).status).toBe(200)
    })

    it("a second open setup is 409 and a bad journey, a check with no brief and an unknown journey are 400, creating nothing", async () => {
      const before = await counts()
      const send = (body: object) => hq.call(asFounder(), "POST", "/v1/readiness/setups", body)
      expect(
        (await send({ repo: REPO, checkId: "e2e_core_journeys", journeyId: "login" })).status,
      ).toBe(409)
      for (const body of [
        { repo: REPO, checkId: "e2e_core_journeys", journeyId: "Not A Slug" },
        { repo: REPO, checkId: "e2e_core_journeys", journeyId: "nowhere" },
        { repo: REPO, checkId: "e2e_core_journeys" },
        { repo: REPO, checkId: "preview_deploys" },
        { repo: REPO, checkId: "e2e_on_production", journeyId: "login" },
      ]) {
        expect((await send(body)).status, JSON.stringify(body)).toBe(400)
      }
      expect(await counts()).toEqual(before)
    })
  })

  describe("stopping a setup's item", () => {
    it("through stop_work_item, the founder's own route, frees the slot: the same setup can be asked for again", async () => {
      const [setup] = await hq.db
        .select()
        .from(readinessSetups)
        .where(eq(readinessSetups.journeyId, "login"))
      if (!setup) throw new Error("the label-mode test made no setup")
      const ask = () =>
        hq.call(asFounder(), "POST", "/v1/readiness/setups", {
          repo: REPO,
          checkId: "e2e_core_journeys",
          journeyId: "login",
        })
      expect((await ask()).status).toBe(409)
      // the item sits in `attempt` (the heartbeat test moved it): a founder stops it
      const stopped = await hq.call(asFounder(), "POST", `/v1/work-items/${setup.itemId}/stop`, {})
      expect(stopped.status).toBe(200)
      const again = await ask()
      expect(again.status).toBe(200)
      expect((again.body as unknown as Json).itemId).not.toBe(setup.itemId)
    })
  })

  describe("get_readiness", () => {
    it("the agent's key and a founder read the strict shape; a signed-in non-founder is 403 and signed out 401", async () => {
      for (const as of [agent, asFounder()]) {
        const res = await get(as)
        expect(res.status).toBe(200)
        readinessReply.parse(res.body)
      }
      expect((await get({ cookie: stranger.cookie })).status).toBe(403)
      expect((await get({ cookie: "" })).status).toBe(401)
    })

    it("reads write nothing, and a probe's finding comes back as the plain text it was recorded as", async () => {
      await record(agent, {
        repo: REPO,
        results: [pass("release_tracking", { detail: "<b>bold</b> [link](http://x.example)" })],
      })
      const before = await counts()
      const read = readinessReply.parse((await get(agent)).body)
      const check = read.repos[0]?.groups
        .flatMap((g) => g.checks)
        .find((c) => c.id === "release_tracking")
      expect(check?.finding).toBe("<b>bold</b> [link](http://x.example)")
      expect(await counts()).toEqual(before)
    })

    it("without a repo it lists the repos hq knows", async () => {
      const res = await hq.call(agent, "GET", "/v1/readiness")
      expect(res.status).toBe(200)
      expect(readinessReply.parse(res.body).repos.map((r) => r.repo)).toContain(REPO)
    })
  })

  describe("the surfaces", () => {
    const connect = async (credentials: { cookie: string } | { key: string }) => {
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
    const ALL = [
      "get_readiness",
      "record_readiness_result",
      "attest_readiness_check",
      "request_readiness_probe",
      "request_readiness_setup",
    ]

    it("all five are in OpenAPI, llms.txt and MCP tools/list for a founder", async () => {
      const doc = (await (
        await hq.app.request(`${BASE}/openapi.json`, {
          headers: { cookie: founder.cookie, origin: BASE },
        })
      ).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      expect(doc.paths["/v1/readiness"]?.get).toBeDefined()
      for (const p of [
        "/v1/readiness/results",
        "/v1/readiness/attestations",
        "/v1/readiness/probe-requests",
        "/v1/readiness/setups",
      ]) {
        expect(doc.paths[p]?.post, p).toBeDefined()
      }
      const llms = await (
        await hq.app.request(`${BASE}/llms.txt`, {
          headers: { cookie: founder.cookie, origin: BASE },
        })
      ).text()
      const person = await connect({ cookie: founder.cookie })
      const seen = (await person.listTools()).tools.map((t) => t.name)
      await person.close()
      for (const name of ALL) {
        expect(llms, name).toContain(name)
        expect(seen, name).toContain(name)
      }
    })

    it("a key sees the two it may call and never the three founder ones, and calling one by name is refused", async () => {
      const before = await counts()
      for (const as of [agent, minted]) {
        const client = await connect(as)
        const tools = (await client.listTools()).tools.map((t) => t.name)
        expect(tools).toContain("get_readiness")
        expect(tools).toContain("record_readiness_result")
        for (const [name] of FOUNDER_WRITES) {
          expect(tools, name).not.toContain(name)
          const result = (await client.callTool({ name, arguments: {} })) as {
            isError?: boolean
            content: { text: string }[]
          }
          expect(result.isError, name).toBe(true)
          expect(result.content[0]?.text, name).toContain("Missing permission: hq_proposal:decide")
        }
        await client.close()
      }
      expect(await counts()).toEqual(before)
    })
  })

  describe("claim mode (the only way to reach it: the harness)", () => {
    it("creates a manual item, a readiness_setups row and a requested investigate attempt as the founder in one call, and the item's class is readiness_setup", async () => {
      const claim = await createHqHarness({
        founderEmails: ["founder@example.com"],
        now: () => now,
        dispatchMode: "claim",
      })
      try {
        const person = await claim.signUp("founder@example.com")
        const key = { key: await claim.keyFor(person, AGENT_SCOPE) }
        await seedItem(claim.db, { repo: REPO })
        await claim.call(key, "POST", "/v1/readiness/results", {
          repo: REPO,
          results: [pass("e2e_on_production", { status: "partial" })],
        })
        const res = await claim.call({ cookie: person.cookie }, "POST", "/v1/readiness/setups", {
          repo: REPO,
          checkId: "e2e_on_production",
        })
        expect(res.status).toBe(200)
        const body = res.body as unknown as Json
        expect(body).toMatchObject({ started: true, dispatch: "claim", message: null })
        const [attempt] = await claim.db
          .select()
          .from(attempts)
          .where(eq(attempts.itemId, body.itemId))
        expect(attempt).toMatchObject({
          kind: "investigate",
          status: "requested",
          requestedBy: person.userId,
        })
        expect(attempt?.instructions).toBe(SETUP_BRIEFS.e2e_on_production?.(null))
        const [setup] = await claim.db.select().from(readinessSetups)
        expect(setup?.itemId).toBe(body.itemId)
      } finally {
        await claim.close()
      }
    })
  })
})
