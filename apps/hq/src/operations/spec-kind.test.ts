import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import { createProposal } from "../data/proposals"
import {
  maximalSpecFields,
  mismatchedBody,
  specBody,
  specFields,
} from "../data/spec-guard.test.helpers"
import { proposals } from "../db/schema"

const BASE = "http://localhost:3100"
const t0 = new Date("2026-11-17T12:00:00Z")

describe("the spec entry kind through hq's operations (PGlite)", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founder: TestPerson
  let agent: { key: string }
  let as: { cookie: string }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    founder = await hq.signUp("founder@example.com")
    as = { cookie: founder.cookie }
    agent = {
      key: await hq.keyFor(founder, { hq_proposal: ["create", "read"], hq_entry: ["read"] }),
    }
  })
  afterAll(() => hq.close())

  let n = 0
  const agentActor = { type: "agent", id: "key_1" } as const
  const proposeSpec = (body: { text: string }, slug = `spec-${++n}`) =>
    createProposal(hq.db, {
      kind: "spec",
      slug,
      title: `Spec ${slug}`,
      body,
      reason: "refined",
      proposer: agentActor,
      now: t0,
    })
  async function seedBad(slug = `bad-${++n}`) {
    const id = crypto.randomUUID()
    await hq.db.insert(proposals).values({
      id,
      entryId: null,
      kind: "spec",
      slug,
      baseVersion: null,
      title: slug,
      body: mismatchedBody(),
      reason: "seeded",
      status: "pending",
      proposedByType: "agent",
      proposedById: "key_1",
      runId: null,
      createdAt: t0,
    })
    return id
  }
  const statusOf = async (id: string) =>
    (await hq.db.select().from(proposals).where(eq(proposals.id, id)))[0]?.status

  it("propose_entry of kind spec is BAD_REQUEST with the hint, whatever the body", async () => {
    for (const body of [specBody(), mismatchedBody(), { text: "prose" }]) {
      for (const caller of [agent, as]) {
        const res = await hq.call(caller, "POST", "/v1/proposals", {
          kind: "spec",
          slug: "x",
          title: "X",
          body,
          reason: "r",
        })
        expect(res.status).toBe(400)
        expect(JSON.stringify(res.body)).toContain("Refine a spec with propose_spec_refinement")
      }
    }
    expect(await hq.db.select().from(proposals).where(eq(proposals.slug, "x"))).toHaveLength(0)
  })

  it("propose_entry of every other kind still works", async () => {
    const res = await hq.call(agent, "POST", "/v1/proposals", {
      kind: "fact",
      slug: "plain-fact",
      title: "A fact",
      body: { text: "Plain." },
      reason: "r",
    })
    expect(res.status).toBe(200)
  })

  it("approving a stored malformed spec proposal through decide_proposal is BAD_REQUEST, nothing written", async () => {
    const id = await seedBad()
    const res = await hq.call(as, "POST", `/v1/proposals/${id}/decision`, { decision: "approve" })
    expect(res.status).toBe(400)
    expect(await statusOf(id)).toBe("pending")
    const list = await hq.call(as, "GET", "/v1/entries?kind=spec")
    expect(list.body.entries).toEqual([])
  })

  it("approving a stored malformed spec proposal through POST /admin/proposals/:id/decision is refused, nothing written", async () => {
    const id = await seedBad()
    const res = await hq.app.request(`${BASE}/admin/proposals/${id}/decision`, {
      method: "POST",
      headers: {
        cookie: founder.cookie,
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ decision: "approve" }).toString(),
    })
    // A refusal, not a crash: a thrown plain Error would be a 500.
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("The spec text does not match its fields.")
    expect(await statusOf(id)).toBe("pending")
    const list = await hq.call(as, "GET", "/v1/entries?kind=spec")
    expect(list.body.entries).toEqual([])
  })

  it("edit_entry on a spec entry runs the guard", async () => {
    const p = await proposeSpec(specBody(), "edit-me")
    const approved = await hq.call(as, "POST", `/v1/proposals/${p.id}/decision`, {
      decision: "approve",
    })
    expect(approved.status).toBe(200)
    const entryId = (approved.body as unknown as { entryId: string }).entryId
    const bad = await hq.call(as, "POST", `/v1/entries/${entryId}/versions`, {
      title: "t",
      body: mismatchedBody(),
      baseVersion: 1,
    })
    expect(bad.status).toBe(400)
    const good = await hq.call(as, "POST", `/v1/entries/${entryId}/versions`, {
      title: "t",
      body: specBody({ ...specFields, outcome: "Changed." }),
      baseVersion: 1,
    })
    expect(good.status).toBe(200)
  })

  it("list_entries, get_entry, search_entries and list_proposals return a spec entry and a spec proposal and still match their output schemas", async () => {
    const approvedP = await proposeSpec(specBody(maximalSpecFields), "visible-spec")
    const decided = await hq.call(as, "POST", `/v1/proposals/${approvedP.id}/decision`, {
      decision: "approve",
    })
    expect(decided.status).toBe(200)
    const entryId = (decided.body as unknown as { entryId: string }).entryId
    const pending = await proposeSpec(specBody(), "pending-spec")

    const list = await hq.call(agent, "GET", "/v1/entries?kind=spec")
    expect(list.status).toBe(200)
    expect(list.body.entries.map((e) => e.id)).toContain(entryId)
    const got = await hq.call(agent, "GET", `/v1/entries/${entryId}`)
    expect(got.status).toBe(200)
    expect(got.body).toMatchObject({ kind: "spec", slug: "visible-spec" })
    const found = await hq.call(agent, "POST", "/v1/search/entries", {
      query: "maximal spec",
      kinds: ["spec"],
    })
    expect(found.status).toBe(200)
    expect(found.body.hits.map((h) => h.id)).toContain(entryId)
    const props = await hq.call(as, "GET", "/v1/proposals?status=pending")
    expect(props.status).toBe(200)
    expect(props.body.proposals.find((p) => p.id === pending.id)).toMatchObject({ kind: "spec" })
    const hist = await hq.call(agent, "GET", `/v1/entries/${entryId}/history`)
    expect(hist.status).toBe(200)
  })

  it("the served OpenAPI document and llms.txt list spec among the kinds", async () => {
    const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
      paths: Record<string, { get?: unknown }>
    }
    expect(JSON.stringify(doc.paths["/v1/entries"]?.get)).toContain('"spec"')
    const llms = await (await hq.app.request(`${BASE}/llms-full.txt`)).text()
    expect(llms).toContain("playbooks, customers, specs")
  })
})
