// Goals: a founder's metric with a baseline and a target, and the honest current value. `current` is
// never stored on the goal: it is the founder's newest `goal_values` row, or for `items_done` the
// percentage of linked items that are done, else null ("Not reported" on screen). Every CHECK of
// the table is validated here BEFORE the write: hq maps only SQLSTATE 23505, so a 23514 would be a 500.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { asc, count, desc, eq, inArray, sql } from "drizzle-orm"

import { goals, goalValues, specItemLinks, specs, workItems } from "../db/schema"
import {
  CONNECTED_METRIC_SOURCES,
  GOAL_STATES,
  type GoalState,
  type MetricSource,
} from "../intent/constants"
import { goalProgress } from "../intent/progress"
import { listSpecsOfGoals } from "./specs"

export const GOAL_NAME_MAX = 120
export const METRIC_LABEL_MAX = 120
export const METRIC_UNIT_MAX = 20
export const VALUE_NOTE_MAX = 300

export type MetricInput =
  | { source: "founder"; label: string; unit: string; baseline: number; target: number }
  | { source: "items_done"; label: string }
  | { source: "posthog"; label: string; unit: string; baseline: number; target: number }

export interface GoalRow {
  id: string
  name: string
  metric: {
    label: string
    unit: string
    baseline: number
    target: number
    source: MetricSource
    current: number | null
    currentAt: Date | null
  }
  state: GoalState
  progressPct: number | null
  specs: { slug: string; title: string }[]
  /** `linked` is every item a spec step became; `inFlight` is linked and neither done nor stopped. */
  items: { linked: number; done: number; inFlight: number }
  createdAt: Date
  updatedAt: Date
}

const badRequest = (message: string, hint?: string) =>
  new AppError("BAD_REQUEST", message, hint ? { hint } : undefined)

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

/** A non-blank text of at most `max` characters that Postgres can store (no NUL, no lone surrogate). */
function checkText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`${field} must not be blank`)
  }
  if (value.length > max) throw badRequest(`${field} is at most ${max} characters`)
  if (value.includes("\u0000") || LONE_SURROGATE.test(value)) {
    throw badRequest(`${field} must be text that can be stored`)
  }
  return value
}

/** A finite number: NaN and infinity would poison the progress (the CHECK would be a 500). */
function checkNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`${field} must be a finite number`)
  }
  return value
}

function checkState(value: unknown): GoalState {
  if (!GOAL_STATES.some((s) => s === value)) {
    throw badRequest(`state must be one of ${GOAL_STATES.join(", ")}`)
  }
  return value as GoalState
}

export async function createGoal(
  db: Database,
  input: {
    name: string
    metric: MetricInput
    state: GoalState
    currentValue?: number
    founderId: string
    now: Date
  },
): Promise<{ goalId: string }> {
  const name = checkText(input.name, "name", GOAL_NAME_MAX)
  const state = checkState(input.state)
  const { metric } = input
  if (!CONNECTED_METRIC_SOURCES.some((s) => s === metric.source)) {
    throw badRequest(
      "metric source not connected",
      "PostHog is not connected: use a number you enter, or the share of linked items done.",
    )
  }
  const label = checkText(metric.label, "metric label", METRIC_LABEL_MAX)
  let unit = "%"
  let baseline = 0
  let target = 100
  if (metric.source === "founder") {
    unit = checkText(metric.unit, "unit", METRIC_UNIT_MAX)
    baseline = checkNumber(metric.baseline, "baseline")
    target = checkNumber(metric.target, "target")
    if (baseline === target) {
      throw badRequest("baseline and target must differ", "A goal needs a distance to cover.")
    }
  }
  let currentValue: number | undefined
  if (input.currentValue !== undefined) {
    if (metric.source === "items_done") {
      throw badRequest(
        "an items_done goal has no entered value",
        "Its current value is computed from the linked items.",
      )
    }
    currentValue = checkNumber(input.currentValue, "currentValue")
  }
  const id = crypto.randomUUID()
  await db.transaction(async (tx) => {
    await tx.insert(goals).values({
      id,
      name,
      metricLabel: label,
      unit,
      baseline,
      target,
      source: metric.source,
      state,
      createdBy: input.founderId,
      createdAt: input.now,
      updatedAt: input.now,
    })
    if (currentValue !== undefined) {
      await tx.insert(goalValues).values({
        id: crypto.randomUUID(),
        goalId: id,
        value: currentValue,
        note: null,
        enteredBy: input.founderId,
        at: input.now,
      })
    }
  })
  return { goalId: id }
}

async function loadGoal(db: Database, goalId: string) {
  const [goal] = await db.select().from(goals).where(eq(goals.id, goalId))
  if (!goal) throw new AppError("NOT_FOUND", "Goal not found")
  return goal
}

export async function updateGoal(
  db: Database,
  input: {
    goalId: string
    name?: string
    state?: GoalState
    metricLabel?: string
    target?: number
    now: Date
  },
): Promise<void> {
  const goal = await loadGoal(db, input.goalId)
  const set: Partial<typeof goals.$inferInsert> = {}
  if (input.name !== undefined) set.name = checkText(input.name, "name", GOAL_NAME_MAX)
  if (input.state !== undefined) set.state = checkState(input.state)
  if (input.metricLabel !== undefined) {
    set.metricLabel = checkText(input.metricLabel, "metric label", METRIC_LABEL_MAX)
  }
  if (input.target !== undefined) {
    const target = checkNumber(input.target, "target")
    if (goal.source === "items_done") {
      throw badRequest("an items_done goal's target is 100", "It is a percentage of linked items.")
    }
    // The CHECK (baseline <> target) would surface as SQLSTATE 23514, a 500: refuse it first.
    if (target === goal.baseline) {
      throw badRequest("target must differ from the baseline", "A goal needs a distance to cover.")
    }
    set.target = target
  }
  if (Object.keys(set).length === 0) return
  await db
    .update(goals)
    .set({ ...set, updatedAt: input.now })
    .where(eq(goals.id, goal.id))
}

/** The founder's newest value by `(at, id)`, as the goal's current value. */
async function newestValue(db: Database, goalId: string) {
  const [row] = await db
    .select({ value: goalValues.value, at: goalValues.at })
    .from(goalValues)
    .where(eq(goalValues.goalId, goalId))
    .orderBy(desc(goalValues.at), desc(goalValues.id))
    .limit(1)
  return row ?? null
}

export async function setGoalValue(
  db: Database,
  input: { goalId: string; value: number; note?: string; founderId: string; now: Date },
): Promise<{ current: number; at: Date }> {
  const goal = await loadGoal(db, input.goalId)
  if (goal.source !== "founder") {
    throw badRequest(
      "this goal's value is not entered by hand",
      "An items_done goal reads the share of its linked items that are done.",
    )
  }
  const value = checkNumber(input.value, "value")
  const note = input.note === undefined ? null : checkText(input.note, "note", VALUE_NOTE_MAX)
  await db.insert(goalValues).values({
    id: crypto.randomUUID(),
    goalId: goal.id,
    value,
    note,
    enteredBy: input.founderId,
    at: input.now,
  })
  const newest = await newestValue(db, goal.id)
  if (!newest) throw new AppError("INTERNAL", "A goal value was written and not found")
  return { current: newest.value, at: newest.at }
}

/** `linked`, `done` and `inFlight` per goal, over the items the goal's specs made. */
async function itemCounts(db: Database, goalIds: string[]) {
  const rows = await db
    .select({
      goalId: specs.goalId,
      linked: count(),
      done: sql<number>`count(*) filter (where ${workItems.state} = 'done')`.mapWith(Number),
      inFlight:
        sql<number>`count(*) filter (where ${workItems.state} not in ('done', 'stopped'))`.mapWith(
          Number,
        ),
    })
    .from(specItemLinks)
    .innerJoin(specs, eq(specs.id, specItemLinks.specId))
    .innerJoin(workItems, eq(workItems.id, specItemLinks.itemId))
    .where(inArray(specs.goalId, goalIds))
    .groupBy(specs.goalId)
  return new Map(rows.map((r) => [r.goalId, r]))
}

async function newestValues(db: Database, goalIds: string[]) {
  const rows = await db
    .selectDistinctOn([goalValues.goalId], {
      goalId: goalValues.goalId,
      value: goalValues.value,
      at: goalValues.at,
    })
    .from(goalValues)
    .where(inArray(goalValues.goalId, goalIds))
    .orderBy(goalValues.goalId, desc(goalValues.at), desc(goalValues.id))
  return new Map(rows.map((r) => [r.goalId, r]))
}

async function toGoalRows(db: Database, rows: (typeof goals.$inferSelect)[]): Promise<GoalRow[]> {
  if (rows.length === 0) return []
  const ids = rows.map((g) => g.id)
  const [counts, values, specsByGoal] = await Promise.all([
    itemCounts(db, ids),
    newestValues(db, ids),
    listSpecsOfGoals(db, ids),
  ])
  return rows.map((g) => {
    const c = counts.get(g.id)
    const items = { linked: c?.linked ?? 0, done: c?.done ?? 0, inFlight: c?.inFlight ?? 0 }
    let current: number | null = null
    let currentAt: Date | null = null
    if (g.source === "founder") {
      const v = values.get(g.id)
      current = v?.value ?? null
      currentAt = v?.at ?? null
    } else if (g.source === "items_done" && items.linked > 0) {
      current = Math.round((1000 * items.done) / items.linked) / 10
    }
    return {
      id: g.id,
      name: g.name,
      metric: {
        label: g.metricLabel,
        unit: g.unit,
        baseline: g.baseline,
        target: g.target,
        source: g.source,
        current,
        currentAt,
      },
      state: g.state,
      progressPct: goalProgress({ baseline: g.baseline, target: g.target, current }),
      specs: specsByGoal.get(g.id) ?? [],
      items,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    }
  })
}

export async function listGoals(db: Database, input: { state?: GoalState }): Promise<GoalRow[]> {
  const rows = await db
    .select()
    .from(goals)
    .where(input.state ? eq(goals.state, input.state) : undefined)
    .orderBy(asc(goals.createdAt), asc(goals.id))
  return toGoalRows(db, rows)
}

/** One goal and its entered values, newest 100 first. */
export async function getGoal(
  db: Database,
  goalId: string,
): Promise<{ goal: GoalRow; values: { value: number; at: Date; note: string | null }[] }> {
  const row = await loadGoal(db, goalId)
  const [goal] = await toGoalRows(db, [row])
  const values = await db
    .select({ value: goalValues.value, at: goalValues.at, note: goalValues.note })
    .from(goalValues)
    .where(eq(goalValues.goalId, goalId))
    .orderBy(desc(goalValues.at), desc(goalValues.id))
    .limit(100)
  if (!goal) throw new AppError("INTERNAL", "A goal was found and not built")
  return { goal, values }
}

export async function activeGoalCount(db: Database): Promise<number> {
  const [row] = await db.select({ n: count() }).from(goals).where(eq(goals.state, "active"))
  return row?.n ?? 0
}
