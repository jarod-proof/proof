import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ENTRY_KINDS, entries, proposals } from "../db/schema"
import { createHqTestDb } from "../testing"
import { appendVersion, createEntry, editEntry, getEntry } from "./entries"
import { createProposal, decideProposal, getProposal } from "./proposals"
import { guardSpecBody } from "./spec-guard"
import { mismatchedBody, specBody, specFields } from "./spec-guard.test.helpers"

const agent = { type: "agent", id: "key_1" } as const
const founder = { type: "person", id: "user_founder" } as const
const t0 = new Date("2026-11-17T12:00:00Z")

describe("the entry kinds", () => {
  it("are exactly these six, in this order (a spec is a kind, the rest are unchanged)", () => {
    expect([...ENTRY_KINDS]).toEqual(["fact", "voice", "decision", "playbook", "customer", "spec"])
  })
})

describe("guardSpecBody", () => {
  it("throws BAD_REQUEST with the parse reason for a spec whose body is not ok", () => {
    expect(() => guardSpecBody("spec", mismatchedBody())).toThrowError(
      expect.objectContaining({ code: "BAD_REQUEST", message: expect.stringContaining("match") }),
    )
    expect(() => guardSpecBody("spec", { text: "prose" })).toThrowError(
      expect.objectContaining({ code: "BAD_REQUEST" }),
    )
    expect(() => guardSpecBody("spec", null)).toThrowError(
      expect.objectContaining({ code: "BAD_REQUEST" }),
    )
  })
  it("passes a rendered spec body", () => {
    expect(() => guardSpecBody("spec", specBody())).not.toThrow()
  })
  it("every other kind passes untouched, whatever the body", () => {
    for (const kind of ENTRY_KINDS.filter((k) => k !== "spec")) {
      expect(() => guardSpecBody(kind, { text: "anything" })).not.toThrow()
      expect(() => guardSpecBody(kind, null)).not.toThrow()
    }
  })
})

describe("the spec guard in the data functions (real Postgres via PGlite)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  const propose = (slug: string, body: { text: string }, kind: "spec" | "fact" = "spec") =>
    createProposal(test.db, {
      kind,
      slug,
      title: slug,
      body,
      reason: "because",
      proposer: agent,
      now: t0,
    })
  /** A proposal written straight into the table, the way a bug or an older hq could leave one. */
  async function seed(slug: string, body: unknown) {
    const id = crypto.randomUUID()
    await test.db.insert(proposals).values({
      id,
      entryId: null,
      kind: "spec",
      slug,
      baseVersion: null,
      title: slug,
      body: body as { text: string },
      reason: "seeded",
      status: "pending",
      proposedByType: "agent",
      proposedById: agent.id,
      runId: null,
      createdAt: t0,
    })
    return id
  }
  const decide = (proposalId: string) =>
    decideProposal(test.db, { proposalId, decision: "approve", decidedBy: founder.id, now: t0 })

  it("createProposal of kind spec with a mismatched text throws and with a rendered body is pending", async () => {
    await expect(propose("bad-one", mismatchedBody())).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    const rows = await test.db.select().from(proposals).where(eq(proposals.slug, "bad-one"))
    expect(rows).toHaveLength(0)

    const ok = await propose("good-one", specBody())
    expect(ok.status).toBe("pending")
    expect(ok.kind).toBe("spec")
  })

  it("approving a stored malformed spec proposal is BAD_REQUEST and the proposal is still pending", async () => {
    const id = await seed("stored-bad", mismatchedBody())
    await expect(decide(id)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await getProposal(test.db, id)).status).toBe("pending")
    const made = await test.db.select().from(entries).where(eq(entries.slug, "stored-bad"))
    expect(made).toHaveLength(0)
    // The founder can still reject it.
    await decideProposal(test.db, {
      proposalId: id,
      decision: "reject",
      decidedBy: founder.id,
      now: t0,
    })
    expect((await getProposal(test.db, id)).status).toBe("rejected")
  })

  it("approving a valid spec proposal writes the entry", async () => {
    const p = await propose("approvable", specBody())
    const decision = await decide(p.id)
    expect(decision.status).toBe("approved")
  })

  it("editEntry on a spec entry runs the same guard", async () => {
    const p = await propose("editable", specBody())
    const { entryId } = await decide(p.id)
    const id = entryId ?? ""
    await expect(
      editEntry(test.db, {
        id,
        title: "t",
        body: mismatchedBody(),
        baseVersion: 1,
        author: founder,
        now: t0,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    const edited = await editEntry(test.db, {
      id,
      title: "t",
      body: specBody({ ...specFields, outcome: "A changed outcome." }),
      baseVersion: 1,
      author: founder,
      now: t0,
    })
    expect(edited.version).toBe(2)
  })

  it("every other kind passes untouched", async () => {
    const p = await propose("plain", { text: "Not a spec at all." }, "fact")
    const { entryId } = await decide(p.id)
    const edited = await editEntry(test.db, {
      id: entryId ?? "",
      title: "t",
      body: { text: "still prose" },
      baseVersion: 1,
      author: founder,
      now: t0,
    })
    expect(edited.version).toBe(2)
    // And a fact entry given a spec-shaped but mismatched body is not guarded either.
    const id = await createEntry(test.db, { kind: "fact", slug: "other", now: t0 })
    await appendVersion(test.db, {
      entryId: id,
      version: 1,
      title: "t",
      body: mismatchedBody(),
      source: null,
      author: founder,
      runId: null,
      now: t0,
    })
    expect(await getEntry(test.db, id, 1)).toMatchObject({
      kind: "fact",
      version: 1,
      body: { text: "Edited by hand." },
    })
  })
})
