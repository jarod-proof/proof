import { AppError } from "@proof/errors"
import { asc, eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { proposals, specRefinements } from "../db/schema"
import { renderSpecText, type SpecFields } from "../intent/spec-body"
import { createHqTestDb } from "../testing"
import { appendVersion } from "./entries"
import { createGoal } from "./goals"
import { decideProposal } from "./proposals"
import { draftRefinement, listRefinements, requestRefinement } from "./refinements"
import { specBody, specFields } from "./spec-guard.test.helpers"
import { createSpec, readSpec, resolveSpec } from "./specs"

const t0 = new Date("2026-11-17T12:00:00Z")
const later = (minutes: number) => new Date(t0.getTime() + minutes * 60_000)
const founderId = "user_founder"
const agent = { type: "agent" as const, id: "key_agent" }

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error("expected a rejection")
}

const refined: SpecFields = {
  ...specFields,
  outcome: "A new workspace sees a three item checklist on first load.",
  steps: [
    { key: "build", text: "Build the checklist", role: "builder" },
    { key: "verify", text: "Verify the first load", role: "verifier" },
  ],
}

describe("spec refinements (real Postgres via PGlite)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  let goalId: string
  let specId: string
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())
  beforeEach(async () => {
    await test.db.execute(
      sql`truncate table "hq"."goals", "hq"."specs", "hq"."entries", "hq"."proposals" cascade`,
    )
    goalId = (
      await createGoal(test.db, {
        name: "Activation",
        metric: { source: "founder", label: "Activation", unit: "%", baseline: 38, target: 50 },
        state: "active",
        founderId,
        now: t0,
      })
    ).goalId
    specId = (
      await createSpec(test.db, {
        goalId,
        slug: "checklist",
        title: "Onboarding checklist",
        repo: "acme/web",
        fields: specFields,
        founderId,
        now: t0,
      })
    ).specId
  })

  const request = (over: Partial<Parameters<typeof requestRefinement>[1]> = {}) =>
    requestRefinement(test.db, { specId, founderId, now: later(1), ...over })
  const draft = (refinementId: string, over: Partial<Parameters<typeof draftRefinement>[1]> = {}) =>
    draftRefinement(test.db, {
      refinementId,
      title: "Onboarding checklist, refined",
      fields: refined,
      reason: "The founder asked for three items.",
      runId: "run-1",
      proposer: agent,
      now: later(5),
      ...over,
    })

  it("requestRefinement takes the spec's newest version as baseVersion and stores the instructions", async () => {
    const { entryId } = await resolveSpec(test.db, specId)
    await appendVersion(test.db, {
      entryId,
      version: 2,
      title: "Onboarding checklist",
      body: specBody({ ...specFields, outcome: "Edited." }),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    const made = await request({ instructions: "Shorten it." })
    expect(made.baseVersion).toBe(2)
    const [row] = await test.db.select().from(specRefinements)
    expect(row).toMatchObject({
      id: made.refinementId,
      specId,
      baseVersion: 2,
      instructions: "Shorten it.",
      status: "requested",
      requestedBy: founderId,
      proposalId: null,
      draftedAt: null,
    })
    expect(row?.requestedAt).toEqual(later(1))
  })

  it("a second request while one is requested is CONFLICT and writes nothing; after it is drafted a new one is allowed", async () => {
    const first = await request()
    const second = await rejection(request({ instructions: "Again." }))
    expect(second.code).toBe("CONFLICT")
    expect(await test.db.select().from(specRefinements)).toHaveLength(1)
    await draft(first.refinementId)
    const third = await request()
    expect(third.baseVersion).toBe(1)
    expect(await test.db.select().from(specRefinements)).toHaveLength(2)
  })

  it("requestRefinement refuses an unknown spec (NOT_FOUND) and text the table cannot hold (BAD_REQUEST), writing nothing", async () => {
    expect((await rejection(request({ specId: "nope" }))).code).toBe("NOT_FOUND")
    for (const instructions of ["x".repeat(2001), "a\u0000b", "\ud800"]) {
      expect(
        (await rejection(request({ instructions }))).code,
        instructions.length.toString(),
      ).toBe("BAD_REQUEST")
    }
    expect(await test.db.select().from(specRefinements)).toEqual([])
    // blank instructions are no instructions
    await request({ instructions: "   " })
    expect((await test.db.select().from(specRefinements))[0]?.instructions).toBeNull()
  })

  it("listRefinements lists the requested ones oldest first with the spec's slug and newest title, and filters by status", async () => {
    const second = (
      await createSpec(test.db, {
        goalId,
        slug: "second",
        title: "Second spec",
        repo: "acme/web",
        fields: specFields,
        founderId,
        now: t0,
      })
    ).specId
    const a = await request({ now: later(2) })
    const b = await requestRefinement(test.db, {
      specId: second,
      instructions: "Be brief.",
      founderId,
      now: later(3),
    })
    expect(await listRefinements(test.db, {})).toEqual([
      {
        id: a.refinementId,
        specId,
        specSlug: "checklist",
        specTitle: "Onboarding checklist",
        baseVersion: 1,
        instructions: null,
        requestedAt: later(2),
      },
      {
        id: b.refinementId,
        specId: second,
        specSlug: "second",
        specTitle: "Second spec",
        baseVersion: 1,
        instructions: "Be brief.",
        requestedAt: later(3),
      },
    ])
    await draft(a.refinementId)
    expect((await listRefinements(test.db, {})).map((r) => r.id)).toEqual([b.refinementId])
    expect((await listRefinements(test.db, { status: "drafted" })).map((r) => r.id)).toEqual([
      a.refinementId,
    ])
    expect(await listRefinements(test.db, { status: "cancelled" })).toEqual([])
  })

  it("draftRefinement makes one pending spec proposal against the request's baseVersion and marks the request drafted", async () => {
    const { refinementId } = await request()
    const { proposalId } = await draft(refinementId)
    const stored = await test.db.select().from(proposals)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      id: proposalId,
      kind: "spec",
      slug: "checklist",
      baseVersion: 1,
      title: "Onboarding checklist, refined",
      status: "pending",
      proposedByType: "agent",
      proposedById: "key_agent",
      runId: "run-1",
      decidedBy: null,
    })
    expect(stored[0]?.entryId).not.toBeNull()
    expect(stored[0]?.body).toMatchObject({ ...refined, text: renderSpecText(refined) })
    const [row] = await test.db.select().from(specRefinements)
    expect(row).toMatchObject({ status: "drafted", proposalId })
    expect(row?.draftedAt).toEqual(later(5))
    // no entry version was written: the founder decides
    expect((await readSpec(test.db, specId)).latestVersion).toBe(1)
  })

  it("a draft with 13 steps is BAD_REQUEST, leaves the request requested and writes no proposal", async () => {
    const { refinementId } = await request()
    const steps = Array.from({ length: 13 }, (_, i) => ({
      key: `step-${i + 1}`,
      text: `Step ${i + 1}`,
      role: "builder" as const,
    }))
    const refused = await rejection(draft(refinementId, { fields: { ...refined, steps } }))
    expect(refused.code).toBe("BAD_REQUEST")
    expect(await test.db.select().from(proposals)).toEqual([])
    expect((await test.db.select().from(specRefinements))[0]?.status).toBe("requested")
    // text the table cannot hold is refused the same way
    for (const over of [{ title: "a\u0000b" }, { reason: "" }, { reason: "r".repeat(2001) }]) {
      expect((await rejection(draft(refinementId, over))).code).toBe("BAD_REQUEST")
    }
    expect(await test.db.select().from(proposals)).toEqual([])
  })

  it("a refinement is drafted once: the second draft is BAD_REQUEST, an unknown one NOT_FOUND", async () => {
    const { refinementId } = await request()
    await draft(refinementId)
    expect((await rejection(draft(refinementId))).code).toBe("BAD_REQUEST")
    expect((await rejection(draft("nope"))).code).toBe("NOT_FOUND")
    expect(await test.db.select().from(proposals)).toHaveLength(1)
  })

  it("approving the drafted proposal writes version 2 authored by the agent; approving after a founder edit is CONFLICT", async () => {
    const { refinementId } = await request()
    const { proposalId } = await draft(refinementId)
    const decided = await decideProposal(test.db, {
      proposalId,
      decision: "approve",
      decidedBy: founderId,
      now: later(9),
    })
    expect(decided).toMatchObject({ status: "approved", version: 2 })
    const spec = await readSpec(test.db, specId)
    expect(spec).toMatchObject({ version: 2, refinedByAgent: true, readable: true })
    expect(spec.fields?.steps.map((s) => s.key)).toEqual(["build", "verify"])

    // a second refinement, then the founder edits the spec before the proposal is decided
    const again = await request({ now: later(10) })
    const stale = await draft(again.refinementId)
    const { entryId } = await resolveSpec(test.db, specId)
    await appendVersion(test.db, {
      entryId,
      version: 3,
      title: "Onboarding checklist",
      body: specBody({ ...specFields, outcome: "The founder's own edit." }),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(11),
    })
    const conflict = await rejection(
      decideProposal(test.db, {
        proposalId: stale.proposalId,
        decision: "approve",
        decidedBy: founderId,
        now: later(12),
      }),
    )
    expect(conflict.code).toBe("CONFLICT")
    expect((await readSpec(test.db, specId)).latestVersion).toBe(3)
    const rows = await test.db
      .select()
      .from(specRefinements)
      .orderBy(asc(specRefinements.requestedAt))
    expect(rows.map((r) => r.status)).toEqual(["drafted", "drafted"])
    expect(rows[1]?.baseVersion).toBe(2)
    expect(
      await test.db.select().from(proposals).where(eq(proposals.id, stale.proposalId)),
    ).toHaveLength(1)
  })
})
