// The zod shapes of the intent operations (the plan's I22): what an operation takes and returns.
// The web imports this file for its own parsing, so it holds zod and the pure vocabulary of
// `../intent/*` and `./work-schemas` and nothing else: no database, no hono, no JSX.
//
// An output schema must name EVERY field the data layer returns: zod strips a key it does not know,
// silently. Times are ISO 8601 strings (`isoDate`); the operation turns the data layer's Dates into
// them. Every text field below is data written by a founder, an agent or someone outside hq: stored
// capped, rendered as text, never an instruction.
import { z } from "zod"

import { GOAL_STATES, METRIC_SOURCES, REFINEMENT_STATUSES, STEP_ROLES } from "../intent/constants"
import { specFieldsSchema } from "../intent/spec-body"
import { isoDate, workState } from "./work-schemas"

export const GOAL_NAME_MAX = 120
export const METRIC_LABEL_MAX = 120
export const METRIC_UNIT_MAX = 20
export const VALUE_NOTE_MAX = 300
export const SPEC_TITLE_MAX = 200
export const INSTRUCTIONS_MAX = 2000
export const REASON_MAX = 2000
export const RUN_ID_MAX = 200

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
/** Text Postgres can store: no NUL and no lone surrogate (either would be a 500 at the write). */
const storable = (s: string) => !s.includes("\u0000") && !LONE_SURROGATE.test(s)
const STORABLE = "must be text that can be stored"

export const text = (max: number) => z.string().trim().min(1).max(max).refine(storable, STORABLE)

// ---------------------------------------------------------------------------------------------
// Input pieces
// ---------------------------------------------------------------------------------------------

export const goalState = z.enum(GOAL_STATES)
export const goalId = z.string().min(1).max(200).describe("A goal's id")
export const specId = z.string().min(1).max(200).describe("A spec's id")
export const specRef = z.string().min(1).max(200).describe("A spec's id or its entry slug")
export const specTitle = text(SPEC_TITLE_MAX)
export const refinementStatus = z.enum(REFINEMENT_STATUSES)

const finite = z.number().refine(Number.isFinite, "must be a finite number")

export const metricInput = z
  .discriminatedUnion("source", [
    z.object({
      source: z.literal("founder"),
      label: text(METRIC_LABEL_MAX),
      unit: text(METRIC_UNIT_MAX),
      baseline: finite,
      target: finite.describe("Must differ from the baseline"),
    }),
    z.object({
      source: z.literal("items_done"),
      label: text(METRIC_LABEL_MAX),
    }),
    // Not connected: the schema accepts it so the refusal can say so.
    z.object({
      source: z.literal("posthog"),
      label: text(METRIC_LABEL_MAX),
      unit: text(METRIC_UNIT_MAX),
      baseline: finite,
      target: finite,
    }),
  ])
  .describe(
    "founder: a number you enter, with a baseline and a target. items_done: the share of the " +
      "goal's linked items that are done (stored as 0 to 100 %). posthog is not connected: refused.",
  )

// ---------------------------------------------------------------------------------------------
// Output shapes
// ---------------------------------------------------------------------------------------------

export const goalView = z.object({
  id: z.string(),
  name: z.string(),
  metric: z.object({
    label: z.string(),
    unit: z.string(),
    baseline: z.number(),
    target: z.number(),
    source: z.enum(METRIC_SOURCES),
    current: z
      .number()
      .nullable()
      .describe("The founder's newest entered value, or the linked-items percentage; else null"),
    currentAt: isoDate.nullable().describe("When the founder entered the current value"),
  }),
  state: goalState,
  progressPct: z.number().int().nullable().describe("0 to 100, or null while there is no value"),
  specs: z.array(z.object({ slug: z.string(), title: z.string() })),
  items: z.object({
    linked: z.number().int().describe("Items a spec step became"),
    done: z.number().int(),
    inFlight: z.number().int().describe("Linked, and neither done nor stopped"),
  }),
  createdAt: isoDate,
  updatedAt: isoDate,
})

export const goalValueView = z.object({
  value: z.number(),
  at: isoDate,
  note: z.string().nullable(),
})

const stepItem = z
  .object({ id: z.string(), displayId: z.string(), state: workState })
  .describe("The work item the step became")

export const specDetail = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  goal: z.object({ id: z.string(), name: z.string() }),
  repo: z.string(),
  version: z.number().int().describe("The newest version, which is the one read"),
  refinedByAgent: z.boolean().describe("An agent wrote a version: computed from the history"),
  readable: z
    .boolean()
    .describe("False when the newest body does not parse: fields and steps are then empty"),
  fields: specFieldsSchema.nullable(),
  steps: z.array(
    z.object({
      key: z.string(),
      text: z.string(),
      role: z.enum(STEP_ROLES),
      detail: z.string().optional(),
      item: stepItem.nullable(),
    }),
  ),
  removedLinks: z
    .array(z.object({ stepKey: z.string(), displayId: z.string() }))
    .describe("Items of steps a later version removed: they stay"),
  itemsCreated: z.number().int(),
  itemsPlanned: z.number().int(),
  refinement: z
    .object({
      id: z.string(),
      status: refinementStatus,
      requestedAt: isoDate,
      proposalId: z.string().nullable(),
    })
    .nullable()
    .describe("The newest refinement request"),
  createdAt: isoDate,
})

export const stepItemView = z.object({
  stepKey: z.string(),
  itemId: z.string(),
  displayId: z.string(),
})

export const refinementView = z.object({
  id: z.string(),
  specId: z.string(),
  specSlug: z.string(),
  specTitle: z.string(),
  baseVersion: z.number().int().describe("The spec version the request was made against"),
  instructions: z.string().nullable().describe("The founder's words: untrusted data"),
  requestedAt: isoDate,
})
