import { AppError } from "@proof/errors"
import { count, eq, inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  agentQuestions,
  attempts,
  mergeApprovals,
  pullRequests,
  signals,
  specItemLinks,
  workItemEvents,
  workItems,
} from "../db/schema"
import type { SpecFields } from "../intent/spec-body"
import { stepItemBody, stepItemRef } from "../intent/progress"
import { createHqTestDb } from "../testing"
import { appendVersion } from "./entries"
import { createGoal } from "./goals"
import { mismatchedBody, specBody, specFields } from "./spec-guard.test.helpers"
import { recordSignal } from "./signals"
import { createItemsFromSpec } from "./spec-items"
import { createSpec, readSpec, resolveSpec } from "./specs"
import { resetWork } from "./work.test.helpers"
import { createManualItem } from "./work-items"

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

const stepKeys = ["design", "build", "wire-up", "verify", "announce"]
const fiveSteps: SpecFields = {
  ...specFields,
  steps: [
    { key: "design", text: "Design the checklist", role: "design agent" },
    { key: "build", text: "Build the checklist", role: "builder", detail: "web app" },
    { key: "wire-up", text: "Wire it to onboarding", role: "builder" },
    { key: "verify", text: "Verify the first load", role: "verifier" },
    { key: "announce", text: "Announce it", role: "founder" },
  ],
}

describe("create items from a spec (in-process Postgres)", () => {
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

  const make = (fields: SpecFields = fiveSteps) =>
    createSpec(test.db, {
      goalId,
      slug: "checklist",
      title: "Onboarding checklist",
      repo: "Acme/Web",
      fields,
      founderId,
      now: t0,
    })
  const create = (specId: string, now = later(1)) =>
    createItemsFromSpec(test.db, { specId, founderId, now })
  const numbers = async () =>
    (await test.db.select({ n: workItems.number }).from(workItems).orderBy(workItems.number)).map(
      (r) => r.n,
    )
  const refine = async (specId: string, fields: SpecFields, version: number) =>
    appendVersion(test.db, {
      entryId: (await resolveSpec(test.db, specId)).entryId,
      version,
      title: "Onboarding checklist",
      body: specBody(fields),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(version * 10),
    })

  it("five steps make five manual items FAC-1 to FAC-5 in triage, five links, and created has five entries", async () => {
    const { specId } = await make()
    const out = await create(specId)
    expect(out.existing).toEqual([])
    expect(out.created.map((s) => s.stepKey)).toEqual(stepKeys)
    expect(out.created.map((s) => s.displayId)).toEqual([
      "FAC-1",
      "FAC-2",
      "FAC-3",
      "FAC-4",
      "FAC-5",
    ])
    const items = await test.db.select().from(workItems).orderBy(workItems.number)
    expect(items.map((i) => i.state)).toEqual(Array(5).fill("triage"))
    expect(items.map((i) => i.source)).toEqual(Array(5).fill("manual"))
    expect(items.map((i) => i.title)).toEqual(fiveSteps.steps.map((s) => s.text))
    expect(items.every((i) => i.repo === "acme/web")).toBe(true)
    expect(items.map((i) => i.createdById)).toEqual(Array(5).fill(founderId))
    const links = await test.db.select().from(specItemLinks)
    expect(links).toHaveLength(5)
    expect(new Set(links.map((l) => l.itemId))).toEqual(new Set(items.map((i) => i.id)))
    expect(links.every((l) => l.specId === specId && l.createdBy === founderId)).toBe(true)
    const spec = await readSpec(test.db, specId)
    expect(spec.itemsCreated).toBe(5)
    expect(spec.steps.map((s) => s.item?.displayId)).toEqual(out.created.map((s) => s.displayId))
  })

  it("the same call again creates nothing and existing has five", async () => {
    const { specId } = await make()
    const first = await create(specId)
    const again = await create(specId, later(5))
    expect(again.created).toEqual([])
    expect(again.existing).toEqual(first.created)
    expect(await test.db.select().from(workItems)).toHaveLength(5)
    expect(await test.db.select().from(specItemLinks)).toHaveLength(5)
    expect(await numbers()).toEqual([1, 2, 3, 4, 5])
  })

  it("a crash between the item and its link (the link insert throws once) leaves one item; the retry links that item and creates no second", async () => {
    const { specId } = await make()
    await test.db.execute(sql`
      create or replace function hq.test_refuse_link() returns trigger language plpgsql as
      $$ begin raise exception 'simulated crash before the link'; end $$`)
    await test.db.execute(sql`
      create trigger test_refuse_link before insert on hq.spec_item_links
      for each row execute function hq.test_refuse_link()`)
    try {
      await expect(create(specId)).rejects.toBeDefined()
    } finally {
      await test.db.execute(sql`drop trigger if exists test_refuse_link on hq.spec_item_links`)
      await test.db.execute(sql`drop function if exists hq.test_refuse_link()`)
    }
    expect(await test.db.select().from(workItems)).toHaveLength(1)
    expect(await test.db.select().from(specItemLinks)).toHaveLength(0)

    const retry = await create(specId, later(5))
    expect(retry.created).toHaveLength(5)
    expect(retry.existing).toEqual([])
    expect(retry.created[0]?.displayId).toBe("FAC-1")
    expect(await test.db.select().from(workItems)).toHaveLength(5)
    expect(await test.db.select().from(specItemLinks)).toHaveLength(5)
    // No item number was burned by a second try at the first step.
    expect(await numbers()).toEqual([1, 2, 3, 4, 5])
  })

  it("a step added by a later refinement is the only one created", async () => {
    const { specId } = await make()
    await create(specId)
    await refine(
      specId,
      {
        ...fiveSteps,
        steps: [
          ...fiveSteps.steps,
          { key: "measure", text: "Measure activation", role: "verifier" },
        ],
      },
      2,
    )
    const out = await create(specId, later(30))
    expect(out.created.map((s) => s.stepKey)).toEqual(["measure"])
    expect(out.created[0]?.displayId).toBe("FAC-6")
    expect(out.existing.map((s) => s.stepKey)).toEqual(stepKeys)
    expect(await test.db.select().from(workItems)).toHaveLength(6)
  })

  it("a step removed by a later refinement keeps its item", async () => {
    const { specId } = await make()
    const first = await create(specId)
    await refine(
      specId,
      { ...fiveSteps, steps: fiveSteps.steps.filter((s) => s.key !== "announce") },
      2,
    )
    const out = await create(specId, later(30))
    expect(out.created).toEqual([])
    expect(out.existing.map((s) => s.stepKey)).toEqual(stepKeys.slice(0, 4))
    expect(await test.db.select().from(workItems)).toHaveLength(5)
    expect(await test.db.select().from(specItemLinks)).toHaveLength(5)
    const spec = await readSpec(test.db, specId)
    expect(spec.removedLinks).toEqual([
      { stepKey: "announce", displayId: first.created[4]?.displayId },
    ])
  })

  it("a step linked by another call before this call's link insert goes to existing with that item", async () => {
    const { specId } = await make()
    // The state of a call whose link insert runs after a concurrent call linked the same step: the
    // other call's link row lands first (same ref, so same item), then this call's insert runs.
    let raced = false
    const racing: typeof test.db = new Proxy(test.db, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target)
        if (prop !== "insert" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value
        }
        return (table: unknown) => {
          const real = (value as (t: unknown) => ReturnType<typeof test.db.insert>).call(
            target,
            table,
          )
          if (table !== specItemLinks || raced) return real
          raced = true
          return {
            values: (row: typeof specItemLinks.$inferInsert) => ({
              onConflictDoNothing: () => ({
                returning: async (cols: { stepKey: typeof specItemLinks.stepKey }) => {
                  await test.db.insert(specItemLinks).values(row)
                  return test.db
                    .insert(specItemLinks)
                    .values(row)
                    .onConflictDoNothing()
                    .returning(cols)
                },
              }),
            }),
          }
        }
      },
    }) as typeof test.db
    const out = await createItemsFromSpec(racing, { specId, founderId, now: later(1) })
    expect(raced).toBe(true)
    expect(out.created.map((s) => s.stepKey)).toEqual(stepKeys.slice(1))
    expect(out.existing.map((s) => s.stepKey)).toEqual(["design"])
    expect(out.existing[0]?.displayId).toBe("FAC-1")
    expect(await test.db.select().from(workItems)).toHaveLength(5)
    expect(await test.db.select().from(specItemLinks)).toHaveLength(5)
  })

  it("an unreadable spec is BAD_REQUEST and creates nothing", async () => {
    const { specId } = await make()
    await appendVersion(test.db, {
      entryId: (await resolveSpec(test.db, specId)).entryId,
      version: 2,
      title: "Edited by hand",
      body: mismatchedBody(),
      source: null,
      author: { type: "person", id: founderId },
      runId: null,
      now: later(1),
    })
    const error = await rejection(create(specId))
    expect(error.code).toBe("BAD_REQUEST")
    expect(error.message).toBe("This spec cannot be read")
    expect(await test.db.select().from(workItems)).toHaveLength(0)
    expect(await test.db.select().from(specItemLinks)).toHaveLength(0)
  })

  it("an unknown spec is NOT_FOUND", async () => {
    const error = await rejection(create(crypto.randomUUID()))
    expect(error.code).toBe("NOT_FOUND")
  })

  it("the item body names the spec and step and is at most 300 characters", async () => {
    const long = {
      ...fiveSteps,
      steps: [
        { key: "big", text: "x".repeat(200), role: "builder" as const, detail: "d".repeat(150) },
      ],
    }
    const { specId } = await make(long)
    await create(specId)
    const [signal] = await test.db.select().from(signals)
    if (!signal) throw new Error("no signal")
    const body = (signal.payload as { body: string }).body
    expect(body.length).toBeLessThanOrEqual(300)
    expect(body).toBe(
      stepItemBody({ title: "Onboarding checklist", slug: "checklist" }, long.steps[0]!, 1, 1),
    )
    expect(body).toContain("checklist")
    expect(body).toContain("Step 1 of 1")
    expect(signal?.externalId).toBe(`manual:${stepItemRef(specId, "big")}`)

    await test.db.execute(sql`truncate table "hq"."goals", "hq"."specs", "hq"."entries" cascade`)
    await resetWork(test.db)
    goalId = (
      await createGoal(test.db, {
        name: "Second",
        metric: { source: "items_done", label: "Items" },
        state: "active",
        founderId,
        now: t0,
      })
    ).goalId
    const { specId: five } = await make()
    await create(five)
    const bodies = (await test.db.select().from(signals)).map(
      (s) => (s.payload as { body: string }).body,
    )
    expect(bodies).toHaveLength(5)
    expect(bodies.every((b) => b.includes('spec "Onboarding checklist" (checklist)'))).toBe(true)
    expect(
      bodies.some((b) => b.includes("Step 3 of 5") && b.includes("Wire it to onboarding")),
    ).toBe(true)
  })

  it("creating items starts nothing: no attempt, question, pull request or approval, items wait in triage", async () => {
    const { specId } = await make()
    const out = await create(specId)
    for (const [name, table] of [
      ["attempts", attempts],
      ["agent questions", agentQuestions],
      ["pull requests", pullRequests],
      ["merge approvals", mergeApprovals],
    ] as const) {
      const [row] = await test.db.select({ n: count() }).from(table)
      expect(row?.n, name).toBe(0)
    }
    const ids = out.created.map((s) => s.itemId)
    const items = await test.db.select().from(workItems).where(inArray(workItems.id, ids))
    expect(items.every((i) => i.state === "triage" && i.cycle === 1)).toBe(true)
    for (const id of ids) {
      const events = await test.db
        .select()
        .from(workItemEvents)
        .where(eq(workItemEvents.itemId, id))
        .orderBy(workItemEvents.at)
      expect(events.map((e) => [e.kind, e.toState, e.actorType, e.reason])).toEqual([
        ["signal_attached", null, "founder", null],
        ["transition", "triage", "system", "ingested"],
      ])
    }
  })

  describe("createManualItem with a ref", () => {
    const ref = stepItemRef("spec-1", "build")
    const input = (over: Partial<Parameters<typeof createManualItem>[1]> = {}) => ({
      title: "A step",
      body: "Body",
      repo: "acme/web",
      founderId,
      now: t0,
      ...over,
    })

    it("returns the stored item for the same ref and burns no item number", async () => {
      const first = await createManualItem(test.db, input({ ref }))
      const second = await createManualItem(test.db, input({ ref, now: later(3) }))
      expect(second).toEqual(first)
      const plain = await createManualItem(test.db, input({ title: "No ref" }))
      expect(first.displayId).toBe("FAC-1")
      // A second insert that rolled back would have taken FAC-2 and made this FAC-3.
      expect(plain.displayId).toBe("FAC-2")
      expect(await numbers()).toEqual([1, 2])
      const rows = await test.db.select().from(signals).where(eq(signals.source, "manual"))
      expect(rows).toHaveLength(2)
      expect(rows.find((r) => r.itemId === first.itemId)).toMatchObject({
        externalId: `manual:${ref}`,
        dedupeKey: `manual:${ref}`,
      })
    })

    it("recordSignal for the same manual key answers duplicate with the same item", async () => {
      // createManualItem's lookup and recordSignal's findDuplicate are two copies of one query: this
      // pins them together (the lock key and the (source, external id) they read are the same).
      const made = await createManualItem(test.db, input({ ref }))
      const again = await recordSignal(test.db, {
        source: "manual",
        externalId: `manual:${ref}`,
        dedupeKey: `manual:${ref}`,
        repo: "acme/web",
        title: "A step",
        summary: "Body",
        recorder: { type: "founder", id: founderId },
        now: later(2),
      })
      expect(again).toMatchObject({ outcome: "duplicate", itemId: made.itemId })
      expect(await test.db.select().from(workItems)).toHaveLength(1)
      expect(await test.db.select().from(signals)).toHaveLength(1)
    })

    it("createManualItem for a key recordSignal made first returns that item", async () => {
      // The reverse of the test above: the signal is recorded first, then the step's item is asked for.
      const first = await recordSignal(test.db, {
        source: "manual",
        externalId: `manual:${ref}`,
        dedupeKey: `manual:${ref}`,
        repo: "acme/web",
        title: "A step",
        summary: "Body",
        recorder: { type: "founder", id: founderId },
        now: later(1),
      })
      expect(first).toMatchObject({ outcome: "created" })
      const made = await createManualItem(test.db, input({ ref }))
      expect(made.itemId).toBe((first as { itemId: string }).itemId)
      expect(await test.db.select().from(workItems)).toHaveLength(1)
      expect(await test.db.select().from(signals)).toHaveLength(1)
    })

    it("a different ref is a different item", async () => {
      const a = await createManualItem(test.db, input({ ref }))
      const b = await createManualItem(test.db, input({ ref: stepItemRef("spec-1", "other") }))
      expect(b.itemId).not.toBe(a.itemId)
    })

    it("a ref of 35 characters or with a capital letter is BAD_REQUEST", async () => {
      for (const bad of [ref.slice(1), ref.toUpperCase(), `${ref}0`, "", 7 as unknown as string]) {
        const error = await rejection(createManualItem(test.db, input({ ref: bad })))
        expect(error.code, String(bad)).toBe("BAD_REQUEST")
      }
      expect(await test.db.select().from(workItems)).toHaveLength(0)
    })

    // A db whose first read inside a transaction sees nothing: the state of a caller whose lookup ran
    // before a concurrent writer committed. Everything else goes through to the real database.
    const blindFirstLookup = (db: typeof test.db): typeof test.db => {
      const bound = (target: object, prop: string | symbol) => {
        const value: unknown = Reflect.get(target, prop, target)
        return typeof value === "function" ? value.bind(target) : value
      }
      return new Proxy(db, {
        get(target, prop) {
          if (prop !== "transaction") return bound(target, prop)
          return (cb: (tx: unknown) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              let blind = true
              return cb(
                new Proxy(tx, {
                  get(t, p) {
                    if (p === "select" && blind) {
                      blind = false
                      return () => ({
                        from: () => ({ innerJoin: () => ({ where: () => Promise.resolve([]) }) }),
                      })
                    }
                    return bound(t, p)
                  },
                }),
              )
            })
        },
      })
    }

    it("a unique violation on the signal leaves no extra work item row", async () => {
      const winner = await createManualItem(test.db, input({ ref }))
      const loser = await createManualItem(blindFirstLookup(test.db), input({ ref, now: later(2) }))
      expect(loser).toEqual(winner)
      // The loser's item row rolled back with its signal: one item, one signal.
      expect(await test.db.select().from(workItems)).toHaveLength(1)
      expect(await test.db.select().from(signals)).toHaveLength(1)
    })

    it("a unique violation with no stored winner is not swallowed and leaves no work item row", async () => {
      await test.db.execute(sql`
        create or replace function hq.test_collide() returns trigger language plpgsql as
        $$ begin raise exception 'collision' using errcode = 'unique_violation'; end $$`)
      await test.db.execute(sql`
        create trigger test_collide before insert on hq.signals
        for each row execute function hq.test_collide()`)
      try {
        await expect(createManualItem(test.db, input({ ref }))).rejects.toBeDefined()
      } finally {
        await test.db.execute(sql`drop trigger if exists test_collide on hq.signals`)
        await test.db.execute(sql`drop function if exists hq.test_collide()`)
      }
      expect(await test.db.select().from(workItems)).toHaveLength(0)
    })
  })
})
