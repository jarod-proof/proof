// Browser CSRF against a founder's cookie, at /mcp. A session cookie rides on any request a browser
// sends to this origin, so a write that the cookie authenticates must come from a trusted Origin,
// as REST requires (app.ts, assertTrustedOrigin). pause_agents, resume_agents and
// update_autonomy_policy are the writes that make it matter; resume is the dangerous direction.
// Keys and OAuth tokens are not ambient credentials: no Origin rule applies to them.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { inArray } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "./app.test.helpers"
import { autonomyPolicies, policyAudit, proposals } from "./db/schema"
import type { PolicyConfig } from "./policy/types"

const BASE = "http://localhost:3100"
const EVIL = "https://evil.example"

/** Origins that are not hq's own: a look-alike or a wider list would let one of them in. */
const FOREIGN = [
  EVIL,
  "null",
  "http://localhost:3100.evil.example",
  "https://localhost:3100",
  "http://localhost:3101",
  "http://127.0.0.1:3100",
  "http://evil.example",
]

const AGENT_SCOPE = {
  hq_entry: ["read"],
  hq_proposal: ["read", "create"],
  hq_run: ["read", "create", "update"],
  hq_spend: ["read", "record", "request"],
}

type Json = ReturnType<typeof JSON.parse>

describe("/mcp: a founder's session writes need a trusted Origin, as REST does (PGlite)", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founder: TestPerson
  let stranger: TestPerson

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    founder = await hq.signUp("founder@example.com")
    stranger = await hq.signUp("stranger@example.com")
  })
  afterAll(() => hq.close())
  // Each test starts with the factory running, whatever a failing test left behind.
  beforeEach(async () => {
    await hq.call({ cookie: founder.cookie }, "POST", "/v1/autonomy/resume", {})
  })

  const rpc = (headers: Record<string, string>, body?: unknown, method = "POST") =>
    hq.app.request(`${BASE}/mcp`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const call = (name: string, args: unknown = {}, id = 1) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  })
  const asFounder = (origin?: string): Record<string, string> => ({
    cookie: founder.cookie,
    ...(origin === undefined ? {} : { origin }),
  })

  const pauseRows = () =>
    hq.db
      .select()
      .from(policyAudit)
      .where(inArray(policyAudit.kind, ["paused", "resumed"]))
  const state = async () => ({
    audit: (await hq.db.select().from(policyAudit)).length,
    versions: (await hq.db.select().from(autonomyPolicies)).length,
    proposals: (await hq.db.select().from(proposals)).length,
  })
  const paused = async () =>
    (await hq.call({ cookie: founder.cookie }, "GET", "/v1/autonomy/policy")).body as unknown as {
      pause: { paused: boolean }
      version: number
      policy: PolicyConfig
    }
  const refused = async (res: Response) => {
    expect(res.status).toBe(403)
    expect(((await res.json()) as Json).error.code).toBe("FORBIDDEN")
  }
  /** The text of a tool call's reply: a tool failure is a 200 with isError. */
  const outcome = async (res: Response) => {
    expect(res.status).toBe(200)
    const body = (await res.json()) as Json
    return body.result as {
      isError?: boolean
      structuredContent?: Json
      content: { text: string }[]
    }
  }

  it("a founder's cookie with a foreign Origin cannot pause, resume or save a policy over /mcp, and nothing is written", async () => {
    const { version, policy } = await paused()
    const before = await state()
    const writes = [
      call("pause_agents", { note: "csrf" }),
      call("resume_agents"),
      call("update_autonomy_policy", {
        baseVersion: version,
        policy: { ...policy, attempts: { ...policy.attempts, perDay: 12 } },
      }),
    ]
    for (const origin of FOREIGN) {
      for (const write of writes) {
        await refused(await rpc(asFounder(origin), write))
      }
    }
    expect(await state()).toEqual(before)
    expect((await paused()).pause.paused).toBe(false)
  })

  it("resume, the dangerous direction: a paused factory stays paused under a foreign Origin", async () => {
    const as = { cookie: founder.cookie }
    expect((await hq.call(as, "POST", "/v1/autonomy/pause", { note: "hold" })).status).toBe(200)
    const before = await state()
    for (const origin of FOREIGN) await refused(await rpc(asFounder(origin), call("resume_agents")))
    await refused(await rpc(asFounder(), call("resume_agents")))
    expect(await state()).toEqual(before)
    expect((await paused()).pause.paused).toBe(true)
    // and the trusted Origin still resumes it
    const res = await outcome(await rpc(asFounder(BASE), call("resume_agents")))
    expect(res.isError).toBeUndefined()
    expect((await paused()).pause.paused).toBe(false)
  })

  it("a cookie with no Origin is refused, as REST refuses it", async () => {
    const before = await state()
    await refused(await rpc(asFounder(), call("pause_agents")))
    const rest = await hq.app.request(`${BASE}/v1/autonomy/pause`, {
      method: "POST",
      headers: { cookie: founder.cookie, "content-type": "application/json" },
      body: "{}",
    })
    expect(rest.status).toBe(403)
    expect(await state()).toEqual(before)
  })

  it("a batch cannot carry a write past the check", async () => {
    const before = await state()
    const batch = [{ jsonrpc: "2.0", id: 9, method: "tools/list" }, call("pause_agents", {}, 10)]
    await refused(await rpc(asFounder(EVIL), batch))
    await refused(await rpc(asFounder(), batch))
    await refused(await rpc(asFounder(EVIL), [call("pause_agents", {}, 11)]))
    expect(await state()).toEqual(before)
  })

  it("every method is checked, and the check does not read the body", async () => {
    const before = await state()
    // not a tools/call, not JSON, not even POST: a foreign Origin is refused first
    await refused(await rpc(asFounder(EVIL), { jsonrpc: "2.0", id: 1, method: "tools/list" }))
    await refused(
      await rpc(asFounder(EVIL), { jsonrpc: "2.0", method: "notifications/initialized" }),
    )
    await refused(await rpc(asFounder(EVIL), { nonsense: true }))
    await refused(
      await hq.app.request(`${BASE}/mcp`, {
        method: "POST",
        headers: { ...asFounder(EVIL), "content-type": "text/plain" },
        body: JSON.stringify(call("pause_agents")),
      }),
    )
    await refused(await rpc(asFounder(EVIL), undefined, "DELETE"))
    await refused(await rpc(asFounder(), undefined, "DELETE"))
    expect(await state()).toEqual(before)
  })

  it("a GET (the read stream) is checked too: a cookie with a foreign or no Origin is 403, the trusted Origin gets the stream", async () => {
    await refused(await rpc(asFounder(EVIL), undefined, "GET"))
    await refused(await rpc(asFounder(), undefined, "GET"))
    const res = await rpc(asFounder(BASE), undefined, "GET")
    expect(res.status).toBe(200)
    await res.body?.cancel()
    // no credential at all is still the OAuth discovery 401, before any Origin question
    const anonymous = await rpc({ origin: EVIL }, undefined, "GET")
    expect(anonymous.status).toBe(401)
  })

  it("a non-founder's cookie is 403 at /mcp with any Origin", async () => {
    for (const origin of [BASE, EVIL]) {
      const res = await rpc({ cookie: stranger.cookie, origin }, call("pause_agents"))
      expect(res.status).toBe(403)
    }
    expect((await paused()).pause.paused).toBe(false)
  })

  it("the trusted Origin (hq's own base URL) passes: pause, resume and a policy save land, audited", async () => {
    const start = (await pauseRows()).length
    const pausedRes = await outcome(
      await rpc(asFounder(BASE), call("pause_agents", { note: "ok" })),
    )
    expect(pausedRes.isError).toBeUndefined()
    expect(pausedRes.structuredContent).toMatchObject({ paused: true, changed: true })
    const resumedRes = await outcome(await rpc(asFounder(BASE), call("resume_agents")))
    expect(resumedRes.structuredContent).toMatchObject({ paused: false, changed: true })
    expect((await pauseRows()).length).toBe(start + 2)

    const { version, policy } = await paused()
    const saved = await outcome(
      await rpc(
        asFounder(BASE),
        call("update_autonomy_policy", {
          baseVersion: version,
          policy: { ...policy, attempts: { ...policy.attempts, perDay: 12 } },
        }),
      ),
    )
    expect(saved.isError).toBeUndefined()
    expect((await paused()).version).toBe(version + 1)

    // a batch from the trusted Origin runs both
    const res = await rpc(asFounder(BASE), [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      call("pause_agents", {}, 2),
    ])
    expect(res.status).toBe(200)
    expect(((await res.json()) as Json[]).length).toBe(2)
    expect((await paused()).pause.paused).toBe(true)
    await outcome(await rpc(asFounder(BASE), call("resume_agents")))
  })

  it("keys are not ambient: an agent's key calls tools with a foreign Origin, or none, as before", async () => {
    const key = await hq.keyFor(founder, AGENT_SCOPE)
    const before = await state()
    let n = 0
    for (const origin of [undefined, EVIL, "null"]) {
      const slug = `from-key-${++n}`
      const res = await outcome(
        await rpc(
          { "x-api-key": key, ...(origin === undefined ? {} : { origin }) },
          call("propose_entry", {
            kind: "fact",
            slug,
            title: "From a key",
            body: { text: "x" },
            reason: "r",
          }),
        ),
      )
      expect(res.isError, String(origin)).toBeUndefined()
    }
    expect((await state()).proposals).toBe(before.proposals + 3)
    // a bearer key too, and tools/list through the SDK client with a foreign Origin
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers)
          headers.set("authorization", `Bearer ${key}`)
          headers.set("origin", EVIL)
          return hq.app.request(String(url), { ...init, headers })
        },
      }),
    )
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("propose_entry")
    await client.close()
  })

  it("a key sent along with a cookie is judged as the key, never as the session", async () => {
    // The cookie is ignored once a key is present, so a foreign Origin neither blocks the key nor
    // lends the cookie's authority to a call the key's scope could not make.
    const key = await hq.keyFor(founder, AGENT_SCOPE)
    const res = await outcome(
      await rpc({ "x-api-key": key, cookie: founder.cookie, origin: EVIL }, call("pause_agents")),
    )
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain("Missing permission: hq_proposal:decide")
    expect((await paused()).pause.paused).toBe(false)
  })
})
