import { z } from "zod"

import { CONNECTED_METRIC_SOURCES, GOAL_STATES } from "../../../src/intent/constants"
import { goalProgress, stepItemBody } from "../../../src/intent/progress"
import { specFieldsSchema } from "../../../src/intent/spec-body"
import {
  goalId as goalIdInput,
  goalState,
  INSTRUCTIONS_MAX,
  METRIC_LABEL_MAX,
  metricInput,
  specId as specIdInput,
  specRef as specRefInput,
  specTitle,
  VALUE_NOTE_MAX,
} from "../../../src/operations/intent-schemas"
import type { GoalView, SpecDetail } from "../api/schemas"
import {
  createdGoalSchema,
  createdSpecSchema,
  goalViewSchema,
  goalsReplySchema,
  goalValueReplySchema,
  itemsFromSpecSchema,
  refinementRequestedSchema,
  specDetailSchema,
} from "../api/schemas"
import type { FakeHqState } from "./fake-hq"
import { keySet, strictOf } from "./strict"

// The intent half of the fake of hq: the six routes the app calls (the goals, one spec, and the five
// founder decisions of hq's operations/intent.ts), with hq's own order of refusals, hq's own input
// checks (the same zod pieces) and the data layer's own words, and the coherent change each
// decision makes to the goals, the specs, the board and the status counts. Every value a decision
// sets was read from a real hq (web-contract.test.ts compares them row by row), not guessed.
//
// The other intent operations are NOT here: `get_goal`, `update_goal`, `edit_spec` and the agent's
// refinement pair have no client method, so a call to one is a 404 and a violation, like any path
// the app has no business calling.
//
// A goal's item counts (`items.linked`, `done`, `inFlight`) move on create-items ONLY. A later change
// to a work item's state (a stop, a merge) does not move them, and the spec's step still names the
// old state, so the next read raises a FakeHqError that blames the spec ("steps[...].item
// disagrees with state.workItems"), not the goal: a test that moves items after creating them
// builds the specs and the goals together.

type Env = {
  state: FakeHqState
  json: (status: number, body: unknown) => Response
  appError: (status: number, code: string, message: string, hint?: string) => Response
  /** A fixture or a call hq would never see: a FakeHqError, recorded when `record` (a request in flight). */
  fail: (message: string, record: boolean) => never
  /** hq's clock: ISO time, one second later on every call. */
  clock: () => string
  /** The work fake's own create route: a step becomes a manual item in triage, as hq makes one. */
  createItem: (body: Record<string, unknown>) => Response
  /** Every count the status carries, after a change. */
  sync: () => void
}

export interface IntentRoute {
  write: boolean
  run: (search: URLSearchParams, body: Record<string, unknown>) => Response
}

/** The paths hq serves for an intent operation the app has no client method for. */
const UNROUTED: [string, RegExp][] = [
  ["GET", /^\/v1\/goals\/[^/]+$/],
  ["POST", /^\/v1\/goals\/[^/]+$/],
  ["POST", /^\/v1\/specs\/[^/]+\/versions$/],
  ["GET", /^\/v1\/spec-refinements$/],
  ["POST", /^\/v1\/spec-refinements\/[^/]+\/proposal$/],
]
export const isUnroutedIntentPath = (method: string, path: string): boolean =>
  UNROUTED.some(([m, re]) => m === method && re.test(path))

// ---- the strict shapes hq answers, key for key -------------------------------------------------
export const goalsStrict = strictOf(goalsReplySchema)
export const specStrict = strictOf(specDetailSchema)
export const createdGoalStrict = strictOf(createdGoalSchema)
export const valueStrict = strictOf(goalValueReplySchema)
export const createdSpecStrict = strictOf(createdSpecSchema)
export const refinementStrict = strictOf(refinementRequestedSchema)
export const itemsStrict = strictOf(itemsFromSpecSchema)

/** The counts get_factory_status carries for intent, from the goals and specs as they stand. */
export function intentCountsOf(
  goals: readonly GoalView[],
  specs: readonly SpecDetail[],
): { activeGoals: number; specsAwaitingItems: number } {
  const active = new Set(goals.filter((g) => g.state === "active").map((g) => g.id))
  return {
    activeGoals: active.size,
    // hq's own rule: a spec of an active goal whose newest body reads and has a step with no item
    specsAwaitingItems: specs.filter(
      (s) => active.has(s.goal.id) && s.readable && s.steps.some((step) => step.item === null),
    ).length,
  }
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const storable = (text: string) => !text.includes("\u0000") && !LONE_SURROGATE.test(text)
const SPEC_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** hq's limits (data/goals.ts, data/specs.ts): the data layer's checks run after the input's. */
const inputs = {
  list: z.object({ state: goalState.optional() }),
  get: z.object({ specRef: specRefInput }),
  createGoal: z.object({
    name: z.string().trim().min(1).max(120),
    metric: metricInput,
    state: goalState.default("active"),
    currentValue: z.number().optional(),
  }),
  setValue: z.object({
    goalId: goalIdInput,
    value: z.number(),
    note: z.string().trim().min(1).max(VALUE_NOTE_MAX).optional(),
  }),
  createSpec: z.object({
    goalId: goalIdInput,
    slug: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lower-case letters, digits and hyphens")
      .max(80),
    title: specTitle,
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/name")
      .max(200),
    fields: specFieldsSchema,
  }),
  refine: z.object({
    specId: specIdInput,
    instructions: z.string().trim().min(1).max(INSTRUCTIONS_MAX).optional(),
  }),
  items: z.object({ specId: specIdInput }),
}

export function intentRoutes(env: Env) {
  const { state, json, appError } = env
  let seq = 0
  const uuid = () => `00000000-0000-4000-a000-${(0xf00000000000 + ++seq).toString(16)}`
  const invalid = (error: z.ZodError) => appError(400, "BAD_REQUEST", z.prettifyError(error))
  const bad = (message: string, hint?: string) => appError(400, "BAD_REQUEST", message, hint)
  const notFound = (what: string) => appError(404, "NOT_FOUND", `${what} not found`)

  /** The fixtures the fake serves must be what hq returns: the shared schema, and no extra key. */
  function strict(record: boolean) {
    const fail = (message: string): never => env.fail(message, record)
    const goalIds = new Set<string>()
    for (const goal of state.goals) {
      const parsed = goalViewParse(goal)
      if (!parsed.success) fail(`goals[${goal.id}] is not what hq returns: ${parsed.message}`)
      if (goalIds.has(goal.id)) fail(`goals holds ${goal.id} twice`)
      goalIds.add(goal.id)
      const { metric } = goal
      if (
        metric.source === "items_done" &&
        (metric.unit !== "%" || metric.baseline !== 0 || metric.target !== 100)
      ) {
        fail(`goals[${goal.id}]: an items_done goal is 0 to 100 percent`)
      }
      if (metric.baseline === metric.target) fail(`goals[${goal.id}]: baseline equals target`)
      if (
        metric.source === "founder" &&
        (metric.current === null) !== (metric.currentAt === null)
      ) {
        fail(`goals[${goal.id}]: a founder's value has a time and a missing one has none`)
      }
      if (metric.source === "items_done" && metric.currentAt !== null) {
        fail(`goals[${goal.id}]: a linked-items value has no time`)
      }
      if (
        goal.progressPct !==
        goalProgress({ baseline: metric.baseline, target: metric.target, current: metric.current })
      ) {
        fail(`goals[${goal.id}].progressPct is not the progress toward the target`)
      }
      for (const listed of goal.specs) {
        const spec = state.specs.find((s) => s.slug === listed.slug)
        if (!spec || spec.goal.id !== goal.id || spec.title !== listed.title) {
          fail(`goals[${goal.id}] lists the spec ${listed.slug}, which state.specs does not hold`)
        }
      }
    }
    const specIds = new Set<string>()
    for (const spec of state.specs) {
      const parsed = specStrictParse(spec)
      if (!parsed.success) fail(`specs[${spec.slug}] is not what hq returns: ${parsed.message}`)
      if (specIds.has(spec.id) || state.specs.filter((s) => s.slug === spec.slug).length > 1) {
        fail(`specs holds ${spec.slug} twice`)
      }
      specIds.add(spec.id)
      const goal = state.goals.find((g) => g.id === spec.goal.id)
      if (!goal || goal.name !== spec.goal.name)
        fail(`specs[${spec.slug}] names a goal not in state.goals`)
      else if (!goal.specs.some((s) => s.slug === spec.slug)) {
        fail(`specs[${spec.slug}]: its goal does not list it`)
      }
      if (spec.readable) {
        if (!spec.fields) fail(`specs[${spec.slug}] reads and has no fields`)
        const planned = spec.fields?.steps ?? []
        if (
          spec.steps.length !== planned.length ||
          spec.steps.some((step, i) => {
            const field = planned[i]
            return (
              !field ||
              step.key !== field.key ||
              step.text !== field.text ||
              step.role !== field.role ||
              step.detail !== field.detail
            )
          })
        ) {
          fail(`specs[${spec.slug}].steps are not the planned steps of its fields`)
        }
        if (spec.itemsPlanned !== spec.steps.length) fail(`specs[${spec.slug}].itemsPlanned`)
        if (spec.itemsCreated !== spec.steps.filter((s) => s.item).length) {
          fail(`specs[${spec.slug}].itemsCreated`)
        }
      } else if (
        spec.fields !== null ||
        spec.steps.length > 0 ||
        spec.removedLinks.length > 0 ||
        spec.itemsCreated !== 0 ||
        spec.itemsPlanned !== 0
      ) {
        fail(`specs[${spec.slug}] does not read, so it has no fields, steps or items`)
      }
      for (const step of spec.steps) {
        const item = step.item && state.workItems[step.item.id]
        if (item && (item.state !== step.item?.state || item.displayId !== step.item?.displayId)) {
          fail(`specs[${spec.slug}].steps[${step.key}].item disagrees with state.workItems`)
        }
      }
    }
  }

  const goalViewParse = (goal: GoalView) => parseStrict(goalViewSchema, goal)
  const specStrictParse = (spec: SpecDetail) => parseStrict(specDetailSchema, spec)
  function parseStrict(
    schema: z.ZodType,
    value: unknown,
  ): { success: true } | { success: false; message: string } {
    const parsed = schema.safeParse(value)
    if (!parsed.success) return { success: false, message: parsed.error.message }
    if (keySet(parsed.data) !== keySet(value)) {
      return { success: false, message: "carries a key hq does not send" }
    }
    return { success: true }
  }

  const findSpec = (ref: string) =>
    state.specs.find((s) => s.id === ref) ?? state.specs.find((s) => s.slug === ref)

  // ---- reads ---------------------------------------------------------------------------------
  function listGoals(search: URLSearchParams): Response {
    const parsed = inputs.list.safeParse(Object.fromEntries(search))
    if (!parsed.success) return invalid(parsed.error)
    const goals = state.goals.filter(
      (g) => parsed.data.state === undefined || g.state === parsed.data.state,
    )
    return json(200, { goals })
  }

  function getSpec(specRef: string): Response {
    const parsed = inputs.get.safeParse({ specRef })
    if (!parsed.success) return invalid(parsed.error)
    const spec = findSpec(parsed.data.specRef)
    return spec ? json(200, spec) : notFound("Spec")
  }

  // ---- the founder's decisions -----------------------------------------------------------------
  function createGoal(body: Record<string, unknown>): Response {
    const parsed = inputs.createGoal.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    const { name, metric, state: goalStateValue, currentValue } = parsed.data
    if (!GOAL_STATES.some((s) => s === goalStateValue)) return bad("state is not a state")
    if (!CONNECTED_METRIC_SOURCES.some((s) => s === metric.source)) {
      return bad(
        "metric source not connected",
        "PostHog is not connected: use a number you enter, or the share of linked items done.",
      )
    }
    if (metric.label.length > METRIC_LABEL_MAX) return bad("metric label is too long")
    let unit = "%"
    let baseline = 0
    let target = 100
    if (metric.source === "founder") {
      unit = metric.unit
      baseline = metric.baseline
      target = metric.target
      if (baseline === target) {
        return bad("baseline and target must differ", "A goal needs a distance to cover.")
      }
    }
    if (currentValue !== undefined && metric.source === "items_done") {
      return bad(
        "an items_done goal has no entered value",
        "Its current value is computed from the linked items.",
      )
    }
    // hq words each refusal by its field (data/goals.ts checkText); name, label and unit are checked in
    // this order there too (the note is checked in setGoalValue, after the value).
    for (const [field, text] of [
      ["name", name],
      ["metric label", metric.label],
      ["unit", unit],
    ] as const) {
      if (!storable(text)) {
        return bad(`${field} must be text that can be stored`)
      }
    }
    const at = env.clock()
    const current = currentValue ?? null
    const goal: GoalView = {
      id: uuid(),
      name,
      metric: {
        label: metric.label,
        unit,
        baseline,
        target,
        source: metric.source as GoalView["metric"]["source"],
        current,
        currentAt: current === null ? null : at,
      },
      state: goalStateValue,
      progressPct: goalProgress({ baseline, target, current }),
      specs: [],
      items: { linked: 0, done: 0, inFlight: 0 },
      createdAt: at,
      updatedAt: at,
    }
    state.goals.push(goal)
    env.sync()
    return json(200, { goalId: goal.id })
  }

  function setGoalValue(body: Record<string, unknown>, goalId: string): Response {
    const parsed = inputs.setValue.safeParse({ ...body, goalId })
    if (!parsed.success) return invalid(parsed.error)
    const goal = state.goals.find((g) => g.id === parsed.data.goalId)
    if (!goal) return notFound("Goal")
    if (goal.metric.source !== "founder") {
      return bad(
        "this goal's value is not entered by hand",
        "An items_done goal reads the share of its linked items that are done.",
      )
    }
    if (parsed.data.note !== undefined && !storable(parsed.data.note)) {
      return bad("note must be text that can be stored")
    }
    const at = env.clock()
    goal.metric.current = parsed.data.value
    goal.metric.currentAt = at
    goal.progressPct = goalProgress({
      baseline: goal.metric.baseline,
      target: goal.metric.target,
      current: parsed.data.value,
    })
    return json(200, { current: parsed.data.value, at })
  }

  function createSpec(body: Record<string, unknown>): Response {
    const parsed = inputs.createSpec.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    const { goalId, slug, title, fields } = parsed.data
    if (!SPEC_SLUG.test(slug)) return bad("slug must be lower-case words joined by hyphens")
    const repo = parsed.data.repo.toLowerCase()
    const goal = state.goals.find((g) => g.id === goalId)
    if (!goal) return notFound("Goal")
    if (state.specs.some((s) => s.slug === slug)) {
      return appError(
        409,
        "CONFLICT",
        `A spec entry "${slug}" already exists`,
        "Propose a change to the existing entry with its current baseVersion instead.",
      )
    }
    const spec: SpecDetail = {
      id: uuid(),
      slug,
      title,
      goal: { id: goal.id, name: goal.name },
      repo,
      version: 1,
      refinedByAgent: false,
      readable: true,
      fields,
      steps: fields.steps.map((step) => ({ ...step, item: null })),
      removedLinks: [],
      itemsCreated: 0,
      itemsPlanned: fields.steps.length,
      refinement: null,
      createdAt: env.clock(),
    }
    state.specs.push(spec)
    goal.specs.push({ slug, title })
    env.sync()
    return json(200, { specId: spec.id, slug, version: 1 })
  }

  function requestRefinement(body: Record<string, unknown>, specId: string): Response {
    const parsed = inputs.refine.safeParse({ ...body, specId })
    if (!parsed.success) return invalid(parsed.error)
    const { instructions } = parsed.data
    if (instructions !== undefined && !storable(instructions)) {
      return bad("instructions must be text that can be stored")
    }
    const spec = state.specs.find((s) => s.id === parsed.data.specId)
    if (!spec) return notFound("Spec")
    if (spec.refinement?.status === "requested") {
      return appError(
        409,
        "CONFLICT",
        "A refinement of this spec is already requested",
        "Wait for the agent to draft it, then decide the proposal in Approvals.",
      )
    }
    const refinement = {
      id: uuid(),
      status: "requested" as const,
      requestedAt: env.clock(),
      proposalId: null,
    }
    spec.refinement = refinement
    return json(200, {
      refinementId: refinement.id,
      status: "requested",
      baseVersion: spec.version,
    })
  }

  function createItems(body: Record<string, unknown>, specId: string): Response {
    const parsed = inputs.items.safeParse({ ...body, specId })
    if (!parsed.success) return invalid(parsed.error)
    const spec = state.specs.find((s) => s.id === parsed.data.specId)
    if (!spec) return notFound("Spec")
    if (!spec.readable || !spec.fields) {
      return bad("This spec cannot be read", "Fix the spec text, then create its items.")
    }
    const created: { stepKey: string; itemId: string; displayId: string }[] = []
    const existing: { stepKey: string; itemId: string; displayId: string }[] = []
    const total = spec.fields.steps.length
    for (const [index, step] of spec.fields.steps.entries()) {
      const linked = spec.steps.find((s) => s.key === step.key)?.item
      if (linked) {
        existing.push({ stepKey: step.key, itemId: linked.id, displayId: linked.displayId })
        continue
      }
      const made = env.createItem({
        title: step.text,
        body: stepItemBody({ title: spec.title, slug: spec.slug }, step, index + 1, total),
        repo: spec.repo,
      })
      if (made.status !== 200) return made
      // The work fake adds the item to its own state; it is the newest one, in triage.
      const newest = Object.values(state.workItems).reduce((a, b) => (b.number > a.number ? b : a))
      const reply = { itemId: newest.id, displayId: newest.displayId }
      const target = spec.steps.find((s) => s.key === step.key)
      if (target) target.item = { id: reply.itemId, displayId: reply.displayId, state: "triage" }
      spec.itemsCreated += 1
      const goal = state.goals.find((g) => g.id === spec.goal.id)
      if (goal) {
        goal.items.linked += 1
        goal.items.inFlight += 1
        if (goal.metric.source === "items_done") {
          goal.metric.current = Math.round((1000 * goal.items.done) / goal.items.linked) / 10
          goal.progressPct = goalProgress({
            baseline: goal.metric.baseline,
            target: goal.metric.target,
            current: goal.metric.current,
          })
        }
      }
      created.push({ stepKey: step.key, itemId: reply.itemId, displayId: reply.displayId })
    }
    env.sync()
    return json(200, { created, existing })
  }

  function match(method: string, path: string): IntentRoute | null {
    const id = "([^/]+)"
    const dec = (value: string | undefined) => decodeURIComponent(value ?? "")
    let m: RegExpExecArray | null
    if (method === "GET") {
      if (path === "/v1/goals") {
        return { write: false, run: (search) => (strict(true), listGoals(search)) }
      }
      if ((m = new RegExp(`^/v1/specs/${id}$`).exec(path))) {
        const ref = dec(m[1])
        return { write: false, run: () => (strict(true), getSpec(ref)) }
      }
      return null
    }
    if (method !== "POST") return null
    if (path === "/v1/goals")
      return { write: true, run: (_s, body) => (strict(true), createGoal(body)) }
    if (path === "/v1/specs")
      return { write: true, run: (_s, body) => (strict(true), createSpec(body)) }
    if ((m = new RegExp(`^/v1/goals/${id}/values$`).exec(path))) {
      const goalId = dec(m[1])
      return { write: true, run: (_s, body) => (strict(true), setGoalValue(body, goalId)) }
    }
    if ((m = new RegExp(`^/v1/specs/${id}/refinements$`).exec(path))) {
      const specId = dec(m[1])
      return { write: true, run: (_s, body) => (strict(true), requestRefinement(body, specId)) }
    }
    if ((m = new RegExp(`^/v1/specs/${id}/items$`).exec(path))) {
      const specId = dec(m[1])
      return { write: true, run: (_s, body) => (strict(true), createItems(body, specId)) }
    }
    return null
  }

  return { match, strict }
}
