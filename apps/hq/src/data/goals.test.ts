import { AppError } from "@proof/errors"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { goals, goalValues, specItemLinks } from "../db/schema"
import { createHqTestDb } from "../testing"
import { activeGoalCount, createGoal, getGoal, listGoals, setGoalValue, updateGoal } from "./goals"
import { specFields } from "./spec-guard.test.helpers"
import { createSpec } from "./specs"
import { forceState, resetWork, seedItem } from "./work.test.helpers"

const t0 = new Date("2026-11-17T12:00:00Z")
const later = (minutes: number) => new Date(t0.getTime() + minutes * 60_000)
const founderId = "user_founder"

const activation = {
  name: "Onboarding activation",
  metric: {
    source: "founder" as const,
    label: "Activation within 7 days",
    unit: "%",
    baseline: 38,
    target: 50,
  },
  state: "active" as const,
  founderId,
  now: t0,
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error("expected a rejection")
}

describe("goals (real Postgres via PGlite)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())
  beforeEach(async () => {
    await resetWork(test.db)
    await test.db.execute(sql`truncate table "hq"."goals", "hq"."specs", "hq"."entries" cascade`)
  })

  it("createGoal stores the mock's first goal and listGoals reports progressPct 25 after a value of 41", async () => {
    const { goalId } = await createGoal(test.db, { ...activation, currentValue: 41 })
    const [goal] = await listGoals(test.db, {})
    expect(goal).toMatchObject({
      id: goalId,
      name: "Onboarding activation",
      state: "active",
      progressPct: 25,
      metric: {
        label: "Activation within 7 days",
        unit: "%",
        baseline: 38,
        target: 50,
        source: "founder",
        current: 41,
        currentAt: t0,
      },
      items: { linked: 0, done: 0, inFlight: 0 },
      specs: [],
    })
  })

  it("a goal with no entered value has no current value and no progress, never an invented one", async () => {
    await createGoal(test.db, activation)
    const [goal] = await listGoals(test.db, {})
    expect(goal?.metric.current).toBeNull()
    expect(goal?.metric.currentAt).toBeNull()
    expect(goal?.progressPct).toBeNull()
  })

  it("an items_done goal is stored 0 to 100 percent and reads 40.0 with 2 of 5 linked items done, null with none", async () => {
    const { goalId } = await createGoal(test.db, {
      name: "Ship the checklist",
      metric: { source: "items_done", label: "Items done" },
      state: "active",
      founderId,
      now: t0,
    })
    const [row] = await test.db.select().from(goals).where(eq(goals.id, goalId))
    expect(row).toMatchObject({ baseline: 0, target: 100, unit: "%", source: "items_done" })

    let [goal] = await listGoals(test.db, {})
    expect(goal?.metric.current).toBeNull()
    expect(goal?.progressPct).toBeNull()

    const { specId } = await createSpec(test.db, {
      goalId,
      slug: "checklist",
      title: "Checklist",
      repo: "acme/web",
      fields: specFields,
      founderId,
      now: t0,
    })
    const items = []
    for (let i = 0; i < 5; i++) items.push(await seedItem(test.db, { state: "triage" }))
    for (const [i, item] of items.entries()) {
      await test.db.insert(specItemLinks).values({
        specId,
        stepKey: `step-${i}`,
        itemId: item.id,
        createdBy: founderId,
        createdAt: t0,
      })
    }
    await forceState(test.db, items[0]!.id, "done", t0)
    await forceState(test.db, items[1]!.id, "done", t0)
    await forceState(test.db, items[2]!.id, "stopped", t0)
    ;[goal] = await listGoals(test.db, {})
    expect(goal?.metric.current).toBe(40)
    expect(goal?.progressPct).toBe(40)
    // done 2, stopped 1 (neither done nor in flight), the rest in flight
    expect(goal?.items).toEqual({ linked: 5, done: 2, inFlight: 2 })
    expect(goal?.specs).toEqual([{ slug: "checklist", title: "Checklist" }])
  })

  it("an items_done current rounds to one decimal", async () => {
    const { goalId } = await createGoal(test.db, {
      name: "Thirds",
      metric: { source: "items_done", label: "Items done" },
      state: "active",
      founderId,
      now: t0,
    })
    const { specId } = await createSpec(test.db, {
      goalId,
      slug: "thirds",
      title: "Thirds",
      repo: "acme/web",
      fields: specFields,
      founderId,
      now: t0,
    })
    const items = [await seedItem(test.db), await seedItem(test.db), await seedItem(test.db)]
    for (const [i, item] of items.entries()) {
      await test.db.insert(specItemLinks).values({
        specId,
        stepKey: `k${i}`,
        itemId: item.id,
        createdBy: founderId,
        createdAt: t0,
      })
    }
    await forceState(test.db, items[0]!.id, "done", t0)
    const [goal] = await listGoals(test.db, {})
    expect(goal?.metric.current).toBe(33.3)
  })

  it("posthog is refused as not connected and baseline equal to target is refused", async () => {
    const posthog = await rejection(
      createGoal(test.db, {
        ...activation,
        metric: { source: "posthog", label: "x", unit: "%", baseline: 1, target: 2 },
      }),
    )
    expect(posthog.code).toBe("BAD_REQUEST")
    expect(posthog.message).toMatch(/not connected/)
    const same = await rejection(
      createGoal(test.db, {
        ...activation,
        metric: { source: "founder", label: "x", unit: "%", baseline: 5, target: 5 },
      }),
    )
    expect(same.code).toBe("BAD_REQUEST")
    expect(await listGoals(test.db, {})).toEqual([])
  })

  it("refuses every other CHECK before the write: a non-finite number, blank or NUL text, an items_done value", async () => {
    const metric = activation.metric
    const cases: Promise<unknown>[] = [
      createGoal(test.db, { ...activation, metric: { ...metric, baseline: Number.NaN } }),
      createGoal(test.db, {
        ...activation,
        metric: { ...metric, target: Number.POSITIVE_INFINITY },
      }),
      createGoal(test.db, { ...activation, currentValue: Number.NaN }),
      createGoal(test.db, { ...activation, name: "   " }),
      createGoal(test.db, { ...activation, name: "bad\u0000name" }),
      createGoal(test.db, { ...activation, name: "x".repeat(121) }),
      createGoal(test.db, { ...activation, metric: { ...metric, unit: "y".repeat(21) } }),
      createGoal(test.db, { ...activation, state: "paused" as never }),
      createGoal(test.db, {
        ...activation,
        metric: { source: "items_done", label: "Items" },
        currentValue: 3,
      }),
    ]
    for (const c of cases) expect((await rejection(c)).code).toBe("BAD_REQUEST")
    expect(await listGoals(test.db, {})).toEqual([])
  })

  it("setGoalValue on an items_done goal is BAD_REQUEST and two values read the newest", async () => {
    const items = await createGoal(test.db, {
      name: "Items",
      metric: { source: "items_done", label: "Items done" },
      state: "active",
      founderId,
      now: t0,
    })
    const refused = await rejection(
      setGoalValue(test.db, { goalId: items.goalId, value: 3, founderId, now: t0 }),
    )
    expect(refused.code).toBe("BAD_REQUEST")
    expect(await test.db.select().from(goalValues)).toEqual([])

    const { goalId } = await createGoal(test.db, activation)
    await setGoalValue(test.db, { goalId, value: 41, note: "first", founderId, now: later(1) })
    const second = await setGoalValue(test.db, { goalId, value: 44, founderId, now: later(2) })
    expect(second).toEqual({ current: 44, at: later(2) })
    // a value entered with an older timestamp afterwards does not become the current one
    const stale = await setGoalValue(test.db, { goalId, value: 39, founderId, now: later(0) })
    expect(stale).toEqual({ current: 44, at: later(2) })
    const read = await getGoal(test.db, goalId)
    expect(read.goal.metric.current).toBe(44)
    expect(read.goal.progressPct).toBe(50)
    expect(read.values.map((v) => v.value)).toEqual([44, 41, 39])
    expect(read.values[1]?.note).toBe("first")
  })

  it("two values entered at the same instant read the one with the higher id, in whatever order they were written", async () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
    const row = (goalId: string, n: number, value: number) => ({
      id: id(n),
      goalId,
      value,
      note: null,
      enteredBy: founderId,
      at: later(5),
    })
    const first = await createGoal(test.db, activation)
    const second = await createGoal(test.db, { ...activation, name: "Second" })
    // the higher id is written last on one goal and first on the other
    await test.db.insert(goalValues).values(row(first.goalId, 1, 10))
    await test.db.insert(goalValues).values(row(first.goalId, 2, 20))
    await test.db.insert(goalValues).values(row(second.goalId, 4, 40))
    await test.db.insert(goalValues).values(row(second.goalId, 3, 30))
    expect((await getGoal(test.db, first.goalId)).goal.metric.current).toBe(20)
    expect((await getGoal(test.db, second.goalId)).goal.metric.current).toBe(40)
    const listed = await listGoals(test.db, {})
    expect(listed.map((g) => g.metric.current).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      20, 40,
    ])
  })

  it("setGoalValue refuses a non-finite value and a bad note before the write, and an unknown goal", async () => {
    const { goalId } = await createGoal(test.db, activation)
    for (const value of [Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(
        (await rejection(setGoalValue(test.db, { goalId, value, founderId, now: t0 }))).code,
      ).toBe("BAD_REQUEST")
    }
    const note = await rejection(
      setGoalValue(test.db, { goalId, value: 1, note: "a\u0000b", founderId, now: t0 }),
    )
    expect(note.code).toBe("BAD_REQUEST")
    const unknown = await rejection(
      setGoalValue(test.db, { goalId: "nope", value: 1, founderId, now: t0 }),
    )
    expect(unknown.code).toBe("NOT_FOUND")
    expect(await test.db.select().from(goalValues)).toEqual([])
  })

  it("setGoalValue caps the note at 300 characters, as I22 does: 300 is stored, 301 is BAD_REQUEST", async () => {
    const { goalId } = await createGoal(test.db, activation)
    const refused = await rejection(
      setGoalValue(test.db, { goalId, value: 1, note: "n".repeat(301), founderId, now: t0 }),
    )
    expect(refused.code).toBe("BAD_REQUEST")
    expect(await test.db.select().from(goalValues)).toEqual([])
    await setGoalValue(test.db, { goalId, value: 1, note: "n".repeat(300), founderId, now: t0 })
    expect((await test.db.select().from(goalValues))[0]?.note).toHaveLength(300)
  })

  it("updateGoal refuses a target equal to the baseline with BAD_REQUEST and writes nothing", async () => {
    const { goalId } = await createGoal(test.db, activation)
    const refused = await rejection(
      updateGoal(test.db, { goalId, name: "Renamed", target: 38, now: later(5) }),
    )
    expect(refused.code).toBe("BAD_REQUEST")
    const [row] = await test.db.select().from(goals).where(eq(goals.id, goalId))
    expect(row).toMatchObject({ name: "Onboarding activation", target: 50, updatedAt: t0 })
  })

  it("updateGoal changes the name, state, label and target and touches updatedAt", async () => {
    const { goalId } = await createGoal(test.db, activation)
    await updateGoal(test.db, {
      goalId,
      name: "Activation",
      state: "achieved",
      metricLabel: "Activated in a week",
      target: 60,
      now: later(5),
    })
    const [row] = await test.db.select().from(goals).where(eq(goals.id, goalId))
    expect(row).toMatchObject({
      name: "Activation",
      state: "achieved",
      metricLabel: "Activated in a week",
      target: 60,
      baseline: 38,
      createdAt: t0,
      updatedAt: later(5),
    })
  })

  it("updateGoal validates every field before the write and refuses an items_done target", async () => {
    const { goalId } = await createGoal(test.db, activation)
    const bad = [
      updateGoal(test.db, { goalId, target: Number.NaN, now: later(1) }),
      updateGoal(test.db, { goalId, name: "", now: later(1) }),
      updateGoal(test.db, { goalId, metricLabel: "z".repeat(121), now: later(1) }),
      updateGoal(test.db, { goalId, state: "paused" as never, now: later(1) }),
    ]
    for (const b of bad) expect((await rejection(b)).code).toBe("BAD_REQUEST")
    expect(
      (await rejection(updateGoal(test.db, { goalId: "nope", name: "x", now: t0 }))).code,
    ).toBe("NOT_FOUND")
    const items = await createGoal(test.db, {
      name: "Items",
      metric: { source: "items_done", label: "Items done" },
      state: "active",
      founderId,
      now: t0,
    })
    const refused = await rejection(
      updateGoal(test.db, { goalId: items.goalId, target: 80, now: later(1) }),
    )
    expect(refused.code).toBe("BAD_REQUEST")
    const [row] = await test.db.select().from(goals).where(eq(goals.id, goalId))
    expect(row?.updatedAt).toEqual(t0)
  })

  it("listGoals filters by state, oldest first, and activeGoalCount counts only active ones", async () => {
    const a = await createGoal(test.db, { ...activation, name: "A", now: t0 })
    const b = await createGoal(test.db, { ...activation, name: "B", state: "draft", now: later(1) })
    await createGoal(test.db, { ...activation, name: "C", now: later(2) })
    expect((await listGoals(test.db, {})).map((g) => g.name)).toEqual(["A", "B", "C"])
    expect((await listGoals(test.db, { state: "draft" })).map((g) => g.id)).toEqual([b.goalId])
    expect((await listGoals(test.db, { state: "active" })).map((g) => g.id)).toContain(a.goalId)
    expect(await activeGoalCount(test.db)).toBe(2)
  })

  it("getGoal of an unknown id is NOT_FOUND", async () => {
    expect((await rejection(getGoal(test.db, "nope"))).code).toBe("NOT_FOUND")
  })
})
