// run_experiment_sweep over hq's real app on in-process Postgres: the agent's key runs it (it is
// the schedule's call), a founder's decision is still not the agent's, and what the sweep does with
// a widening nobody kept is the policy's own restore, written as the system and nobody else.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { autonomyPolicies, experiments, policyAudit } from "../db/schema"
import { readPolicy } from "../data/policy"

const BASE = "http://localhost:3100"
const DAY = 86_400_000
const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}
const draft = {
  title: "More attempts a day",
  hypothesis: "A looser daily cap finds more",
  changes: [{ path: "attempts.perDay", after: 60 }],
  primaryMetric: "changeFailRate",
  guardrails: [{ id: "changeFailRate" }],
  window: { kind: "days", n: 1 },
}

describe("run_experiment_sweep (real app on PGlite)", () => {
  let clock = new Date("2026-11-17T12:00:00Z")
  const START = new Date(clock)
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founder: TestPerson
  let stranger: TestPerson
  let agent: { key: string }
  let minted: { key: string }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => clock })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
    agent = { key: await hq.keyFor(founder, AGENT_SCOPE) }
    minted = {
      key: await hq.keyFor(founder, { ...AGENT_SCOPE, hq_proposal: ["read", "create", "decide"] }),
    }
  })
  afterAll(() => hq.close())
  beforeEach(async () => {
    clock = new Date(START)
    await hq.db.execute(
      sql`truncate table "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."work_items" restart identity cascade`,
    )
  })

  const post = async (as: Parameters<typeof hq.call>[0], path: string, body: unknown = {}) => {
    const res = await hq.call(as, "POST", path, body)
    return { status: res.status, body: res.body as unknown as Record<string, never> }
  }
  const sweep = (as: Parameters<typeof hq.call>[0]) => post(as, "/v1/experiments/sweep")

  it("the sweep with the agent key is 200: a widening nobody kept waits at the end of its window and is put back a week later, as the system", async () => {
    const made = await post({ cookie: founder.cookie }, "/v1/experiments", draft)
    expect(made.status).toBe(200)
    const id = made.body.experimentId as unknown as string

    clock = new Date(START.getTime() + DAY)
    const waiting = await sweep(agent)
    expect(waiting).toEqual({
      status: 200,
      body: {
        evaluated: 1,
        reverted: [],
        kept: [],
        awaitingFounder: [id],
        superseded: [],
        revertFailed: [],
        demoted: [],
      },
    })
    clock = new Date(START.getTime() + 8 * DAY)
    const reverted = await sweep(agent)
    expect(reverted.status).toBe(200)
    expect(reverted.body).toMatchObject({ evaluated: 1, reverted: [id] })
    const now = await readPolicy(hq.db)
    expect(now.policy.attempts.perDay).toBe(40)
    expect(now.updatedBy).toBe("system:tuning")
    const [row] = await hq.db.select().from(experiments)
    expect(row).toMatchObject({ status: "reverted", decision: "reverted_expired" })
    // again: nothing more happens
    expect((await sweep(agent)).body).toMatchObject({ evaluated: 0, reverted: [] })
    expect(await hq.db.$count(autonomyPolicies)).toBe(2)
    expect(
      (await hq.db.select().from(policyAudit)).filter((a) => a.actorType === "system"),
    ).toHaveLength(1)
  })

  it("a founder is 200 too, a stranger and a signed-out caller are not", async () => {
    expect((await sweep({ cookie: founder.cookie })).status).toBe(200)
    expect((await sweep({ cookie: "" })).status).toBe(401)
    expect((await sweep({ cookie: stranger.cookie })).status).toBe(403)
  })

  it("decide_experiment with it is FORBIDDEN (the agent key), minted with the decide action or not, and the sweep cannot keep a widening", async () => {
    const made = await post({ cookie: founder.cookie }, "/v1/experiments", draft)
    const id = made.body.experimentId as unknown as string
    clock = new Date(START.getTime() + DAY)
    await sweep(agent) // now awaiting a founder
    for (const as of [agent, minted]) {
      const res = await post(as, `/v1/experiments/${id}/decision`, {
        experimentId: id,
        decision: "keep",
      })
      expect(res.status).toBe(403)
    }
    const [row] = await hq.db.select().from(experiments)
    expect(row?.status).toBe("awaiting_founder")
  })

  it("it is in OpenAPI, llms.txt and MCP tools/list, not read-only and idempotent", async () => {
    const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
      paths: Record<string, Record<string, unknown>>
    }
    expect(doc.paths["/v1/experiments/sweep"]?.post).toBeDefined()
    expect(await (await hq.app.request(`${BASE}/llms.txt`)).text()).toContain(
      "run_experiment_sweep",
    )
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
    const tool = tools.find((t) => t.name === "run_experiment_sweep")
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true })
    await client.close()
  })
})
