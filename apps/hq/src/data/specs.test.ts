import { AppError } from "@proof/errors"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { entries, entryVersions, specItemLinks, specRefinements, specs } from "../db/schema"
import { renderSpecText } from "../intent/spec-body"
import { createHqTestDb } from "../testing"
import { appendVersion } from "./entries"
import { createGoal } from "./goals"
import { mismatchedBody, specBody, specFields } from "./spec-guard.test.helpers"
import { createSpec, readSpec, resolveSpec, specsAwaitingItems } from "./specs"
import { resetWork, seedItem } from "./work.test.helpers"

const t0 = new Date("2026-11-17T12:00:00Z")
const later = (minutes: number) => new Date(t0.getTime() + minutes * 60_000)
const founderId = "user_founder"

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error("expected a rejection")
}

const twoSteps = {
  ...specFields,
  steps: [
    { key: "build", text: "Build the checklist", role: "builder" as const },
    { key: "verify", text: "Verify it", role: "verifier" as const },
  ],
}

describe("specs (real Postgres via PGlite)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  let goalId: string
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())
  beforeEach(async () => {
    await resetWork(test.db)
    await test.db.execute(sql`truncate table "hq"."goals", "hq"."specs", "hq"."entries" cascade`)
    goalId = (
      await createGoal(test.db, {
        name: "Activation",
        metric: { source: "founder", label: "Activation", unit: "%", baseline: 38, target: 50 },
        state: "active",
        founderId,
        now: t0,
      })
    ).goalId
  })

  const make = (over: Partial<Parameters<typeof createSpec>[1]> = {}) =>
    createSpec(test.db, {
      goalId,
      slug: "checklist",
      title: "Onboarding checklist",
      repo: "acme/web",
      fields: twoSteps,
      founderId,
      now: t0,
      ...over,
    })

  const link = (specId: string, stepKey: string, itemId: string) =>
    test.db
      .insert(specItemLinks)
      .values({ specId, stepKey, itemId, createdBy: founderId, createdAt: t0 })

  it("createSpec writes entry spec/<slug> version 1 authored by the founder, one specs row and a body whose text is renderSpecText", async () => {
    const { specId, slug } = await make()
    expect(slug).toBe("checklist")
    const [entry] = await test.db.select().from(entries)
    expect(entry).toMatchObject({ kind: "spec", slug: "checklist" })
    const versions = await test.db.select().from(entryVersions)
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({
      entryId: entry?.id,
      version: 1,
      title: "Onboarding checklist",
      source: null,
      authorType: "person",
      authorId: founderId,
    })
    const body = versions[0]?.body as { text: string } | undefined
    expect(body?.text).toBe(renderSpecText(twoSteps))
    const rows = await test.db.select().from(specs)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: specId, goalId, entryId: entry?.id, createdBy: founderId })
  })

  it("a slug taken by another spec entry is CONFLICT and writes no goal link", async () => {
    const other = (
      await createGoal(test.db, {
        name: "Other",
        metric: { source: "items_done", label: "Items" },
        state: "active",
        founderId,
        now: t0,
      })
    ).goalId
    await make()
    const taken = await rejection(make({ goalId: other, title: "Second" }))
    expect(taken.code).toBe("CONFLICT")
    expect(await test.db.select().from(specs)).toHaveLength(1)
    expect(await test.db.select().from(entries)).toHaveLength(1)
    expect(await test.db.select().from(entryVersions)).toHaveLength(1)
  })

  it("refuses what a CHECK, a foreign key or the guard would refuse, before any write", async () => {
    const cases = [
      make({ slug: "Not A Slug" }),
      make({ slug: "x".repeat(81) }),
      make({ title: "  " }),
      make({ title: "a\u0000b" }),
      make({ repo: "not-a-repo" }),
      make({ repo: "a b/c" }),
      make({ fields: { ...twoSteps, steps: [] } }),
      make({ fields: { ...twoSteps, outcome: "bad\u0000" } }),
    ]
    for (const c of cases) expect((await rejection(c)).code).toBe("BAD_REQUEST")
    expect((await rejection(make({ goalId: "nope" }))).code).toBe("NOT_FOUND")
    expect(await test.db.select().from(entries)).toEqual([])
    expect(await test.db.select().from(specs)).toEqual([])
  })

  it("resolveSpec by slug and by id", async () => {
    const { specId } = await make()
    const bySlug = await resolveSpec(test.db, "checklist")
    const byId = await resolveSpec(test.db, specId)
    expect(bySlug).toEqual(byId)
    expect(bySlug).toMatchObject({ id: specId, goalId, slug: "checklist", repo: "acme/web" })
    expect((await rejection(resolveSpec(test.db, "missing"))).code).toBe("NOT_FOUND")
  })

  it("resolveSpec does not resolve a slug of another entry kind", async () => {
    await test.db
      .insert(entries)
      .values({ id: "e-fact", kind: "fact", slug: "pricing", createdAt: t0 })
    expect((await rejection(resolveSpec(test.db, "pricing"))).code).toBe("NOT_FOUND")
  })

  it("resolveSpec looks up the id first: a slug spelled like another spec's id never wins", async () => {
    const wanted = "11111111-2222-4333-8444-555555555555"
    // The spec whose SLUG is the id is written first, so an unordered `id or slug` scan meets it first.
    const impostor = await make({ slug: wanted })
    const real = await make({ slug: "real" })
    await test.db.update(specs).set({ id: wanted }).where(eq(specs.id, real.specId))
    expect((await resolveSpec(test.db, wanted)).slug).toBe("real")
    // ... and the impostor is still found by its slug when no id matches
    const bySlugOnly = await make({ slug: "22222222-2222-4333-8444-555555555555" })
    expect((await resolveSpec(test.db, "22222222-2222-4333-8444-555555555555")).id).toBe(
      bySlugOnly.specId,
    )
    expect(impostor.slug).toBe(wanted)
  })

  it("repo Acme/Web is stored as acme/web", async () => {
    const { specId } = await make({ repo: "Acme/Web" })
    const [row] = await test.db.select().from(specs).where(eq(specs.id, specId))
    expect(row?.repo).toBe("acme/web")
    expect((await readSpec(test.db, specId)).repo).toBe("acme/web")
  })

  it("readSpec reads the newest version from the entry, with its title, fields and steps", async () => {
    const { specId } = await make()
    await appendVersion(test.db, {
      entryId: (await resolveSpec(test.db, specId)).entryId,
      version: 2,
      title: "Onboarding checklist v2",
      body: specBody({ ...twoSteps, outcome: "A second outcome." }),
      source: "proposal:p1",
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    const spec = await readSpec(test.db, specId)
    expect(spec).toMatchObject({
      id: specId,
      slug: "checklist",
      title: "Onboarding checklist v2",
      goal: { id: goalId, name: "Activation" },
      version: 2,
      latestVersion: 2,
      readable: true,
      refinedByAgent: false,
      itemsCreated: 0,
      itemsPlanned: 2,
      refinement: null,
    })
    expect(spec.fields?.outcome).toBe("A second outcome.")
    expect(spec.steps.map((s) => [s.key, s.item])).toEqual([
      ["build", null],
      ["verify", null],
    ])
    const first = await readSpec(test.db, specId, { version: 1 })
    expect(first).toMatchObject({ version: 1, latestVersion: 2, title: "Onboarding checklist" })
    expect(first.fields?.outcome).toBe(twoSteps.outcome)
    expect((await rejection(readSpec(test.db, specId, { version: 9 }))).code).toBe("NOT_FOUND")
    expect((await rejection(readSpec(test.db, "nope"))).code).toBe("NOT_FOUND")
  })

  it("readSpec of a body edited into a malformed one reports readable false and does not throw", async () => {
    const { specId } = await make()
    const { entryId } = await resolveSpec(test.db, specId)
    await appendVersion(test.db, {
      entryId,
      version: 2,
      title: "Edited by hand",
      body: mismatchedBody(),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    const spec = await readSpec(test.db, specId)
    expect(spec).toMatchObject({
      readable: false,
      fields: null,
      steps: [],
      removedLinks: [],
      itemsPlanned: 0,
      itemsCreated: 0,
      title: "Edited by hand",
    })
  })

  it("refinedByAgent is true only when a version was authored by an agent", async () => {
    const { specId } = await make()
    expect((await readSpec(test.db, specId)).refinedByAgent).toBe(false)
    const { entryId } = await resolveSpec(test.db, specId)
    await appendVersion(test.db, {
      entryId,
      version: 2,
      title: "Refined",
      body: specBody(twoSteps),
      source: "proposal:p1",
      author: { type: "agent", id: "key_1" },
      runId: null,
      now: later(1),
    })
    expect((await readSpec(test.db, specId)).refinedByAgent).toBe(true)
    // the old version read still answers for the whole history
    expect((await readSpec(test.db, specId, { version: 1 })).refinedByAgent).toBe(true)
  })

  it("a link whose step key is gone from the newest body is reported in removedLinks and not in steps", async () => {
    const { specId } = await make()
    const first = await seedItem(test.db, { state: "triage" })
    const second = await seedItem(test.db, { state: "done" })
    await link(specId, "build", first.id)
    await link(specId, "verify", second.id)
    const { entryId } = await resolveSpec(test.db, specId)
    await appendVersion(test.db, {
      entryId,
      version: 2,
      title: "Onboarding checklist",
      body: specBody({ ...twoSteps, steps: [twoSteps.steps[0]!] }),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    const spec = await readSpec(test.db, specId)
    expect(spec.steps.map((s) => s.key)).toEqual(["build"])
    expect(spec.steps[0]?.item).toEqual({
      id: first.id,
      displayId: first.displayId,
      state: "triage",
    })
    expect(spec.removedLinks).toEqual([{ stepKey: "verify", displayId: second.displayId }])
    expect(spec).toMatchObject({ itemsCreated: 1, itemsPlanned: 1 })
  })

  it("readSpec reports the newest refinement request", async () => {
    const { specId } = await make()
    await test.db.insert(specRefinements).values({
      id: "r1",
      specId,
      baseVersion: 1,
      instructions: null,
      status: "requested",
      requestedBy: founderId,
      requestedAt: later(3),
    })
    expect((await readSpec(test.db, specId)).refinement).toEqual({
      id: "r1",
      status: "requested",
      requestedAt: later(3),
      proposalId: null,
    })
  })

  it("specsAwaitingItems skips a spec whose newest body does not parse and does not fall back to an older one", async () => {
    const spec = await make({ slug: "was-fine" })
    expect(await specsAwaitingItems(test.db)).toBe(1)
    const { entryId } = await resolveSpec(test.db, spec.specId)
    await appendVersion(test.db, {
      entryId,
      version: 2,
      title: "Hand edited",
      body: mismatchedBody(),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    // version 1 still parses and has unlinked steps; the newest does not: the spec is not counted
    expect(await specsAwaitingItems(test.db)).toBe(0)
  })

  it("specsAwaitingItems counts specs of active goals with an unlinked step and not a fully linked one", async () => {
    expect(await specsAwaitingItems(test.db)).toBe(0)
    const open = await make({ slug: "open" })
    const full = await make({ slug: "full", fields: specFields })
    const draftGoal = (
      await createGoal(test.db, {
        name: "Draft",
        metric: { source: "items_done", label: "Items" },
        state: "draft",
        founderId,
        now: t0,
      })
    ).goalId
    await make({ slug: "on-draft", goalId: draftGoal })
    const broken = await make({ slug: "broken" })
    const { entryId } = await resolveSpec(test.db, broken.specId)
    await appendVersion(test.db, {
      entryId,
      version: 2,
      title: "Broken",
      body: mismatchedBody(),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    await link(full.specId, "build", (await seedItem(test.db)).id)
    // one of the open spec's two steps linked: still waiting
    await link(open.specId, "build", (await seedItem(test.db)).id)
    expect(await specsAwaitingItems(test.db)).toBe(1)
    await link(open.specId, "verify", (await seedItem(test.db)).id)
    expect(await specsAwaitingItems(test.db)).toBe(0)
  })
})
