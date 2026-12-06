import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { seedSdlcFixture } from "../data/sdlc.test.helpers"
import { sql } from "drizzle-orm"
import { attempts, autonomyPolicies, policyAudit, workItemEvents, workItems } from "../db/schema"
import { sdlcFixture } from "../metrics/fixture"
import type { SdlcView } from "../metrics/types"
import { sdlcViewSchema } from "./sdlc"

const BASE = "http://localhost:3100"
const { now: NOW } = sdlcFixture()

interface Reply {
  status: number
  body: SdlcView & { error: { code: string; message: string } }
}

// get_sdlc over the real app on PGlite, with the clock at the fixture's `now`.
describe("get_sdlc (PGlite)", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founder: TestPerson
  let stranger: TestPerson

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => NOW })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
  })
  afterAll(() => hq.close())
  beforeEach(async () => {
    await seedSdlcFixture(hq.db)
  })

  const sdlc = async (
    query = "?range=7d",
    as: { key: string } | { cookie: string } = founder,
  ): Promise<Reply> => {
    const headers: Record<string, string> = { origin: BASE }
    if ("key" in as) headers["x-api-key"] = as.key
    else headers.cookie = as.cookie
    const res = await hq.app.request(`${BASE}/v1/sdlc${query}`, { headers })
    return { status: res.status, body: (await res.json()) as Reply["body"] }
  }
  const tile = (view: SdlcView, id: string) =>
    view.groups.flatMap((g) => g.tiles).find((t) => t.id === id)!

  it("answers a founder with the Task 4 values for the seeded rows, and the body parses", async () => {
    const res = await sdlc()
    expect(res.status).toBe(200)
    expect(sdlcViewSchema.parse(res.body)).toBeTruthy()
    expect(res.body.range).toBe("7d")
    expect(res.body.generatedAt).toBe(NOW.toISOString())
    expect(tile(res.body, "changeFailRate")).toMatchObject({ value: 20, n: 5 })
    expect(tile(res.body, "itemsResolved").value).toBe(3)
    expect(tile(res.body, "costPerResolved").value).toBe(1.33)
    expect(tile(res.body, "deployFrequency").state).toBe("not_connected")
  })

  it("serves the three ranges and the 24h range has 24 buckets", async () => {
    for (const [range, buckets] of [
      ["24h", 24],
      ["7d", 7],
      ["30d", 30],
    ] as const) {
      const res = await sdlc(`?range=${range}`)
      expect(res.status, range).toBe(200)
      expect(res.body.range).toBe(range)
      expect(res.body.series, range).toHaveLength(buckets)
    }
  })

  it("range=1y is 400, and so is a missing or empty range", async () => {
    for (const q of ["?range=1y", "", "?range=", "?range=7D"]) {
      const res = await sdlc(q)
      expect(res.status, q).toBe(400)
      expect(res.body.error.code, q).toBe("BAD_REQUEST")
    }
  })

  it("is 200 for a key with hq_run:read and hq_spend:read, 403 without one of them", async () => {
    const all = { hq_run: ["read"], hq_spend: ["read"] }
    expect((await sdlc("?range=7d", { key: await hq.keyFor(founder, all) })).status).toBe(200)
    for (const missing of Object.keys(all)) {
      const permissions = Object.fromEntries(Object.entries(all).filter(([k]) => k !== missing))
      const res = await sdlc("?range=7d", { key: await hq.keyFor(founder, permissions) })
      expect(res.status, `without ${missing}`).toBe(403)
      expect(res.body.error.code).toBe("FORBIDDEN")
      expect(res.body.error.message).toBe(`Missing permission: ${missing}:read`)
    }
    // Neither does a key for something else read it: a write scope is not a read scope.
    const writes = await sdlc("?range=7d", {
      key: await hq.keyFor(founder, { hq_run: ["update"], hq_spend: ["record"] }),
    })
    expect(writes.status).toBe(403)
  })

  it("the agent's own key reads it (its scope holds both), a non-founder session and no session do not", async () => {
    const agentScope = {
      hq_entry: ["read"],
      hq_proposal: ["read", "create"],
      hq_run: ["read", "create", "update"],
      hq_spend: ["read", "record", "request"],
    }
    expect((await sdlc("?range=7d", { key: await hq.keyFor(founder, agentScope) })).status).toBe(
      200,
    )
    expect((await sdlc("?range=7d", stranger)).status).toBe(403)
    expect((await sdlc("?range=7d", { cookie: "" })).status).toBe(401)
  })

  it("is in OpenAPI, llms.txt and MCP, and is a read-only GET", async () => {
    const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
      paths: Record<string, Record<string, { operationId?: string }>>
    }
    expect(doc.paths["/v1/sdlc"]?.get).toBeDefined()
    expect(doc.paths["/v1/sdlc"]?.post).toBeUndefined()
    expect(await (await hq.app.request(`${BASE}/llms.txt`)).text()).toContain("get_sdlc")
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
    const tool = tools.find((t) => t.name === "get_sdlc")
    expect(tool).toBeDefined()
    expect(tool?.annotations?.readOnlyHint).toBe(true)
    await client.close()
  })

  it("a stored policy that does not read is an INTERNAL error with a hint, never defaults", async () => {
    await hq.db.insert(autonomyPolicies).values({
      version: 1,
      config: { nonsense: true } as never,
      createdAt: NOW,
      createdBy: "user_founder",
      note: null,
    })
    try {
      const res = await sdlc()
      expect(res.status).toBe(500)
      expect(res.body.error.code).toBe("INTERNAL")
      expect(res.body.error.message).toContain("version 1")
    } finally {
      await hq.db.execute(sql`truncate table "hq"."autonomy_policies"`)
    }
  })

  it("writes nothing: a read leaves every table as it was", async () => {
    const count = async () => ({
      events: await hq.db.$count(workItemEvents),
      audit: await hq.db.$count(policyAudit),
      attempts: await hq.db.$count(attempts),
      items: await hq.db.$count(workItems),
    })
    const before = await count()
    await sdlc("?range=7d")
    await sdlc("?range=30d")
    expect(await count()).toEqual(before)
  })
})
