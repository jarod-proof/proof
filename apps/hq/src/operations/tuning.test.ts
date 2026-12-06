// create_experiment and decide_experiment over hq's real app on in-process Postgres. They are the
// trust surface of the node (person-only and founder-only, each layer told apart by its message),
// and the one place the shipped founder decisions meet the experiments (a source scan pins that).
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { type Caller, invoke } from "@proof/api"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { buildEnforcement } from "../data/policy"
import { autonomyPolicies, experimentEvents, experiments, policyAudit } from "../db/schema"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { createHqOperations } from "./index"
import { FOUNDER_TUNING_OPERATIONS, tuningOperations } from "./tuning"

const BASE = "http://localhost:3100"
const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}

type Harness = Awaited<ReturnType<typeof createHqHarness>>
type Credential = Parameters<Harness["call"]>[0]
type Json = ReturnType<typeof JSON.parse>

const draft = (over: Record<string, unknown> = {}) => ({
  title: "Fewer attempts a day",
  hypothesis: "A tighter daily cap loses no merged work",
  changes: [{ path: "attempts.perDay", after: 20 }],
  primaryMetric: "changeFailRate",
  guardrails: [{ id: "changeFailRate" }],
  window: { kind: "items", n: 15 },
  ...over,
})

describe("create_experiment and decide_experiment (real app on PGlite)", () => {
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
  })
  afterAll(() => hq.close())
  beforeEach(async () => {
    await hq.db.execute(
      sql`truncate table "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies" restart identity cascade`,
    )
  })

  const post = async (as: Credential, path: string, body?: unknown) => {
    const res = await hq.call(as, "POST", path, body)
    return { status: res.status, body: res.body as unknown as Json }
  }
  const create = (as: Credential, body: unknown = draft()) => post(as, "/v1/experiments", body)
  const decide = (as: Credential, id: string, body: unknown) =>
    post(as, `/v1/experiments/${id}/decision`, body)
  const counts = async () => ({
    experiments: await hq.db.$count(experiments),
    events: await hq.db.$count(experimentEvents),
    versions: await hq.db.$count(autonomyPolicies),
    audit: await hq.db.$count(policyAudit),
  })

  describe("what a founder gets", () => {
    it("create_experiment answers with the id, number, running, the saved policy version and widening", async () => {
      const res = await create(founderCred)
      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        experimentId: expect.any(String),
        number: 1,
        status: "running",
        policyVersion: 1,
        widening: false,
      })
      const [row] = await hq.db.select().from(experiments)
      expect(row).toMatchObject({ id: res.body.experimentId, startedBy: founder.userId })
      // the clock is hq's, never the caller's
      expect(row?.startedAt).toEqual(hq.now())
    })

    it("widening is reported and the founder's own id is the policy version's author", async () => {
      const res = await create(
        founderCred,
        draft({ changes: [{ path: "attempts.perDay", after: 60 }] }),
      )
      expect(res.body).toMatchObject({ widening: true })
      const [v] = await hq.db.select().from(autonomyPolicies)
      expect(v?.createdBy).toBe(founder.userId)
    })

    it("decide_experiment: keep from running is 409, revert is 200 and restores the value", async () => {
      const made = (await create(founderCred)).body
      const keep = await decide(founderCred, made.experimentId, {
        experimentId: made.experimentId,
        decision: "keep",
      })
      expect(keep.status).toBe(409)
      expect(keep.body.error.code).toBe("CONFLICT")
      const revert = await decide(founderCred, made.experimentId, {
        experimentId: made.experimentId,
        decision: "revert",
        note: "no",
      })
      expect(revert).toEqual({ status: 200, body: { status: "reverted" } })
      const [row] = await hq.db.select().from(experiments)
      expect(row).toMatchObject({ decision: "reverted_founder", decidedBy: founder.userId })
    })

    it("an unknown experiment is 404, an unreadable stored policy an INTERNAL error with a hint", async () => {
      const id = crypto.randomUUID()
      expect((await decide(founderCred, id, { experimentId: id, decision: "revert" })).status).toBe(
        404,
      )
      await hq.db.insert(autonomyPolicies).values({
        version: 1,
        config: { nonsense: true } as never,
        createdAt: hq.now(),
        createdBy: "x",
        note: null,
      })
      const res = await create(founderCred)
      expect(res.status).toBe(500)
      expect(res.body.error.code).toBe("INTERNAL")
      expect(res.body.error.message).toContain("version 1")
      expect(await hq.db.$count(experiments)).toBe(0)
    })
  })

  describe("decide_experiment on an unreadable stored policy", () => {
    it("a revert answers the INTERNAL hint, and the experiment is untouched", async () => {
      const created = await create(founderCred)
      expect(created.status).toBe(200)
      const id = (created.body as unknown as { experimentId: string }).experimentId
      await hq.db.insert(autonomyPolicies).values({
        version: 99,
        config: { nonsense: true } as never,
        createdAt: hq.now(),
        createdBy: "x",
        note: null,
      })
      const res = await decide(founderCred, id, { experimentId: id, decision: "revert" })
      expect(res.status).toBe(500)
      expect(res.body.error.message).toContain("version 99")
      const [row] = await hq.db.select().from(experiments)
      expect(row).toMatchObject({ status: "running", decision: null })
    })
  })

  describe("input caps", () => {
    it("a 120-character title and a 500-character hypothesis are accepted", async () => {
      const res = await create(
        founderCred,
        draft({ title: "t".repeat(120), hypothesis: "h".repeat(500) }),
      )
      expect(res.status).toBe(200)
    })

    it("a 121-character title and a 501-character hypothesis are 400, never 500, and write nothing", async () => {
      const before = await counts()
      for (const over of [{ title: "t".repeat(121) }, { hypothesis: "h".repeat(501) }]) {
        const res = await create(founderCred, draft(over))
        expect(res.status, JSON.stringify(Object.keys(over))).toBe(400)
        expect(res.body.error.code).toBe("BAD_REQUEST")
      }
      expect(await counts()).toEqual(before)
    })

    it("an empty title, no change, four changes, a bad guardrail id, a bad window and a 301-character note are 400", async () => {
      const before = await counts()
      const four = [
        "attempts.perDay",
        "attempts.perItem",
        "attempts.turnLimit",
        "headroomReservePercent",
      ]
      const bodies = [
        draft({ title: "" }),
        draft({ changes: [] }),
        draft({ changes: four.map((path) => ({ path, after: 1 })) }),
        draft({ guardrails: [{ id: "usdCap" }] }),
        draft({ guardrails: [] }),
        draft({ primaryMetric: "nonsense" }),
        draft({ window: { kind: "weeks", n: 1 } }),
        draft({ window: { kind: "items", n: 101 } }),
        draft({ window: { kind: "days", n: 31 } }),
        draft({ autoKeep: "yes" }),
      ]
      for (const body of bodies) {
        const res = await create(founderCred, body)
        expect(res.status, JSON.stringify(body)).toBe(400)
      }
      const made = (await create(founderCred)).body
      for (const body of [
        { experimentId: made.experimentId, decision: "keep", note: "n".repeat(301) },
        { experimentId: made.experimentId, decision: "maybe" },
      ]) {
        expect((await decide(founderCred, made.experimentId, body)).status).toBe(400)
      }
      expect((await counts()).experiments).toBe(before.experiments + 1)
    })

    it("the actor, the clock, the status and the policy cannot be sent: they are not inputs", async () => {
      const res = await create(
        founderCred,
        draft({ startedBy: "someone-else", status: "kept", policy: { attempts: { perDay: 1 } } }),
      )
      expect(res.status).toBe(200)
      const [row] = await hq.db.select().from(experiments)
      expect(row).toMatchObject({ startedBy: founder.userId, status: "running" })
      const [v] = await hq.db.select().from(autonomyPolicies)
      expect(v?.createdBy).toBe(founder.userId)
    })
  })

  describe("what the policy decides", () => {
    it("under a default createHqApp (no run_policy_dispatch in the registry) autonomy.ci_failure is BAD_REQUEST 'nothing enforces this setting'", async () => {
      const res = await create(
        founderCred,
        draft({ changes: [{ path: "autonomy.ci_failure", after: "open_pr" }] }),
      )
      expect(res.status).toBe(400)
      expect(res.body.error.message).toContain("nothing enforces this setting")
      expect((await counts()).versions).toBe(0)
    })

    it("get_autonomy_policy and create_experiment agree on whether autonomy is enforced: both read the registry's one answer", async () => {
      const policy = await hq.call(founderCred, "GET", "/v1/autonomy/policy")
      expect(policy.status).toBe(200)
      const enforced = (policy.body as unknown as Json).enforcement.autonomy as string
      expect(enforced).toBe("recorded")
      const res = await create(
        founderCred,
        draft({ changes: [{ path: "autonomy.ci_failure", after: "open_pr" }] }),
      )
      // recorded in one answer, "nothing enforces this setting" in the other: never one of each
      expect(res.status).toBe(400)
      expect(res.body.error.message).toContain("nothing enforces this setting")
      expect(await counts()).toEqual({ experiments: 0, events: 0, versions: 0, audit: 0 })
    })

    it("a path no experiment may change (tiers, flags, guardrails, notifications) is 400 and saves nothing", async () => {
      for (const path of [
        "tiers.tier1.paths",
        "flags.autoDispatch",
        "guardrails.changeFailRate.limit",
        "notifications.everything_else",
      ]) {
        const res = await create(founderCred, draft({ changes: [{ path, after: 1 }] }))
        expect(res.status, path).toBe(400)
      }
      expect(await counts()).toEqual({ experiments: 0, events: 0, versions: 0, audit: 0 })
    })

    // The default registry cannot enforce autonomy (a production boot has no knob to), so this one
    // builds the operations with the boolean the app derives from the registry, over the same
    // database and the shipped decisions: a named departure from "through the real app".
    it("autonomy.sentry to auto_merge with autonomy enforced and the shipped ceiling is BAD_REQUEST 'Policy refused: autonomy.sentry', no experiment, one policy_refused row by the founder and no action_refused row", async () => {
      const op = tuningOperations({ db: hq.db, now: hq.now }, FOUNDER_DECISIONS, {
        policyDispatchRegistered: true,
      }).find((o) => o.name === "create_experiment")
      if (!op) throw new Error("create_experiment")
      const caller: Caller = {
        organizationId: founder.orgId,
        actor: { type: "user", userId: founder.userId },
        grants: [{ hq_proposal: ["decide", "read", "create"] }],
        via: "session",
      }
      await expect(
        invoke(op, draft({ changes: [{ path: "autonomy.sentry", after: "auto_merge" }] }), {
          caller,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringMatching(/^Policy refused: autonomy\.sentry: /),
      })
      expect(await counts()).toEqual({ experiments: 0, events: 0, versions: 0, audit: 1 })
      const [row] = await hq.db.select().from(policyAudit)
      expect(row).toMatchObject({
        kind: "policy_refused",
        actorType: "founder",
        actorId: founder.userId,
      })
      // and an allowed change under the same operations saves: the enforcement is what changed
      await expect(
        invoke(op, draft({ changes: [{ path: "autonomy.github_issue", after: "open_pr" }] }), {
          caller,
        }),
      ).resolves.toMatchObject({ status: "running", widening: true })
    })

    it("the enforcement the operations use is buildEnforcement of the registry's flag: recorded by default", () => {
      expect(buildEnforcement(false).autonomy).toBe("recorded")
      expect(buildEnforcement(true).autonomy).toBe("enforced")
    })
  })

  describe("the trust rule, each layer alone", () => {
    const keepBody = (id: string) => ({ experimentId: id, decision: "keep" })
    const revertBody = (id: string) => ({ experimentId: id, decision: "revert" })

    it("FOUNDER_TUNING_OPERATIONS names exactly the three, and all ask for hq_proposal:decide (person-only)", () => {
      expect([...FOUNDER_TUNING_OPERATIONS]).toEqual([
        "create_experiment",
        "decide_experiment",
        "decide_tuning_proposal",
      ])
      const ops = createHqOperations({ db: hq.db, now: hq.now }).filter((o) =>
        FOUNDER_TUNING_OPERATIONS.includes(o.name),
      )
      expect(ops.map((o) => o.name).sort()).toEqual([
        "create_experiment",
        "decide_experiment",
        "decide_tuning_proposal",
      ])
      for (const op of ops) {
        expect(op.permissions).toEqual({ hq_proposal: ["decide"] })
        expect(op.method).toBe("POST")
        expect(op.hints).toMatchObject({ readOnly: false })
      }
    })

    it("front door alone: the agent's key, plain or minted with decide, is stripped and writes nothing", async () => {
      const made = (await create(founderCred)).body
      const before = await counts()
      for (const as of [agentKey, mintedKey]) {
        const res = await create(as)
        expect(res.status).toBe(403)
        expect(res.body.error.message).toBe("Missing permission: hq_proposal:decide")
        for (const body of [keepBody(made.experimentId), revertBody(made.experimentId)]) {
          const d = await decide(as, made.experimentId, body)
          expect(d.status).toBe(403)
          expect(d.body.error.message).toBe("Missing permission: hq_proposal:decide")
        }
      }
      expect(await counts()).toEqual(before)
      const [row] = await hq.db.select().from(experiments)
      expect(row).toMatchObject({ status: "running", decision: null })
    })

    it("handler alone: a key, an OAuth caller and a signed-in non-founder holding every grant are FORBIDDEN, even for a body the data layer would refuse", async () => {
      const made = (await create(founderCred)).body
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
      const calls: [string, unknown][] = [
        ["create_experiment", draft()],
        // valid for the schema, refused by the data layer: a check that came after it says 400
        ["create_experiment", draft({ changes: [{ path: "tiers.tier1.paths", after: 1 }] })],
        ["decide_experiment", keepBody(made.experimentId)],
        ["decide_experiment", revertBody(made.experimentId)],
        ["decide_experiment", revertBody(crypto.randomUUID())],
      ]
      for (const caller of callers) {
        for (const [name, input] of calls) {
          const op = ops.find((o) => o.name === name)
          if (!op) throw new Error(name)
          await expect(
            invoke(op, input, { caller }),
            `${name} ${caller.via}`,
          ).rejects.toMatchObject({
            code: "FORBIDDEN",
          })
        }
      }
      expect(await counts()).toEqual(before)
      expect((await hq.db.select().from(experiments))[0]).toMatchObject({ status: "running" })
    })

    it("a non-founder's session and a founder's write from a foreign Origin are 403 and write nothing", async () => {
      const made = (await create(founderCred)).body
      const before = await counts()
      expect((await create({ cookie: stranger.cookie })).status).toBe(403)
      expect(
        (
          await decide(
            { cookie: stranger.cookie },
            made.experimentId,
            revertBody(made.experimentId),
          )
        ).status,
      ).toBe(403)
      for (const [path, body] of [
        ["/v1/experiments", draft()],
        [`/v1/experiments/${made.experimentId}/decision`, revertBody(made.experimentId)],
      ] as const) {
        const res = await hq.app.request(`${BASE}${path}`, {
          method: "POST",
          headers: {
            cookie: founder.cookie,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
        expect(res.status, path).toBe(403)
      }
      expect(await counts()).toEqual(before)
    })

    it("a signed-out caller is 401", async () => {
      expect((await create({ cookie: "" })).status).toBe(401)
    })
  })

  describe("the surfaces", () => {
    it("create_experiment and decide_experiment are in OpenAPI, llms.txt and MCP tools/list", async () => {
      const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      expect(doc.paths["/v1/experiments"]?.post).toBeDefined()
      expect(doc.paths["/v1/experiments/{experimentId}/decision"]?.post).toBeDefined()
      const llms = await (await hq.app.request(`${BASE}/llms.txt`)).text()
      expect(llms).toContain("create_experiment")
      expect(llms).toContain("decide_experiment")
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
      for (const name of ["create_experiment", "decide_experiment"]) {
        const tool = tools.find((t) => t.name === name)
        expect(tool, name).toBeDefined()
        expect(tool?.annotations?.readOnlyHint, name).toBe(false)
      }
      await client.close()
    })

    it("an experiment is read back from the table with its history (the founder's id, never a key's)", async () => {
      const made = (await create(founderCred)).body
      const events = await hq.db
        .select()
        .from(experimentEvents)
        .where(eq(experimentEvents.experimentId, made.experimentId))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: "started",
        actorType: "founder",
        actorId: founder.userId,
      })
    })
  })
})

describe("FOUNDER_DECISIONS reaches the experiments in one file only", () => {
  const SRC = fileURLToPath(new URL("..", import.meta.url))
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path, out)
      else if (/\.tsx?$/.test(name)) out.push(path)
    }
    return out
  }
  /** Production only: a test may import the constant to hand it to a data function. */
  const production = (p: string) => !/\.test(\.helpers)?\.tsx?$/.test(p)

  it("no production file under data/ or tuning/ names FOUNDER_DECISIONS; operations/tuning.ts imports it", () => {
    const scanned = [...walk(join(SRC, "data")), ...walk(join(SRC, "tuning"))].filter(production)
    expect(scanned.length).toBeGreaterThan(10)
    const offenders = scanned
      .filter((p) => /\bFOUNDER_DECISIONS\b/.test(readFileSync(p, "utf8")))
      .map((p) => relative(SRC, p))
    expect(offenders).toEqual([])
    const ops = readFileSync(join(SRC, "operations", "tuning.ts"), "utf8")
    expect(ops).toMatch(
      /import \{[^}]*\bFOUNDER_DECISIONS\b[^}]*\} from "\.\.\/policy\/founder-decisions"/,
    )
  })

  it("data/experiments.ts and data/ladder.ts take decisions as a parameter", () => {
    for (const file of ["experiments.ts", "ladder.ts"]) {
      const text = readFileSync(join(SRC, "data", file), "utf8")
      expect(text, file).toMatch(/decisions: FounderDecisions/)
    }
  })

  it("the scan is not toothless: it sees an import it forbids", () => {
    expect(
      /\bFOUNDER_DECISIONS\b/.test(
        'import { FOUNDER_DECISIONS } from "../policy/founder-decisions"',
      ),
    ).toBe(true)
  })
})
