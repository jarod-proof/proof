// The intent operations (the plan's I22): goals, specs, a spec's refinement and the items its steps
// become. Twelve in all: five an agent may call (three reads, the agent's list of requested
// refinements, and its draft of one) and seven that are a founder's decision.
//
// Who may call the seven (the trust surface, two layers, each enough alone):
//  1. Six require `hq_proposal:decide` and `edit_spec` requires `hq_entry:update` (the permission
//     `edit_entry` has): both are person-only actions (PERSON_ONLY_ACTIONS). hq's front door takes
//     person-only actions out of the grants of every key and OAuth token, so a key never holds
//     either, even one minted with it.
//  2. Every handler's first line is `requireFounder`: a signed-in person on the founders list.
// A write that a session makes must also come from a trusted Origin (hq's REST layer).
//
// The founder id is set here from the caller and never read from input. None of them takes a target
// state. A refinement is an ORDINARY proposal: `propose_spec_refinement` only records a pending
// `spec` proposal (the agent as proposer) and marks the request drafted; a founder decides it with
// `decide_proposal` like any other, and nothing in this file writes an entry for an agent.
import { AppError } from "@proof/errors"
import { z } from "zod"

import { editEntry } from "../data/entries"
import { createGoal, getGoal, listGoals, setGoalValue, updateGoal } from "../data/goals"
import { draftRefinement, listRefinements, requestRefinement } from "../data/refinements"
import { createItemsFromSpec } from "../data/spec-items"
import { createSpec, readSpec, resolveSpec, type SpecDetailRow } from "../data/specs"
import { specBodyOf, specFieldsSchema } from "../intent/spec-body"
import { authorOf, defineOperation, type HqDeps, requireFounder } from "./shared"
import {
  goalId,
  goalState,
  goalValueView,
  goalView,
  INSTRUCTIONS_MAX,
  metricInput,
  METRIC_LABEL_MAX,
  REASON_MAX,
  refinementStatus,
  refinementView,
  RUN_ID_MAX,
  specDetail,
  specId,
  specRef,
  specTitle,
  stepItemView,
  VALUE_NOTE_MAX,
} from "./intent-schemas"
import { jsonify, UNTRUSTED } from "./work-read"

/** The operations a founder alone may call, in the plan's table order. */
export const FOUNDER_INTENT_OPERATIONS: readonly string[] = [
  "create_goal",
  "update_goal",
  "set_goal_value",
  "create_spec",
  "edit_spec",
  "request_spec_refinement",
  "create_items_from_spec",
]

const FOUNDER_ONLY =
  "Only a signed-in founder can call it: API keys, OAuth tokens and anyone not on the founder " +
  "list get FORBIDDEN, so never call it on your own judgement. "

const ID = "00000000-0000-0000-0000-000000000000"

/** I22's SpecDetail: the data layer's row without its entry id and latest version. */
function toSpecDetail(row: SpecDetailRow) {
  return jsonify({
    id: row.id,
    slug: row.slug,
    title: row.title,
    goal: row.goal,
    repo: row.repo,
    version: row.version,
    refinedByAgent: row.refinedByAgent,
    readable: row.readable,
    fields: row.fields,
    steps: row.steps,
    removedLinks: row.removedLinks,
    itemsCreated: row.itemsCreated,
    itemsPlanned: row.itemsPlanned,
    refinement: row.refinement,
    createdAt: row.createdAt,
  })
}

export function intentOperations(deps: HqDeps) {
  const { db, now } = deps

  // ---- reads (hq_entry:read, which the agent's key holds) ---------------------------------------
  const list_goals = defineOperation({
    name: "list_goals",
    method: "GET",
    path: "/v1/goals",
    summary: "List the founders' goals with their progress",
    description:
      "Returns every goal, oldest first, with its metric (baseline, target and the current value: " +
      "the founder's newest entered number, or the share of linked items that are done, else " +
      "null), its progress, its specs and how many items they became. Filter by state. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({ state: goalState.optional() }),
    output: z.object({ goals: z.array(goalView) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { state: "active" } }],
    handler: async (input) => ({ goals: jsonify(await listGoals(db, input)) }),
  })

  const get_goal = defineOperation({
    name: "get_goal",
    method: "GET",
    path: "/v1/goals/:goalId",
    summary: "Read a goal and the values a founder entered for it",
    description:
      "Returns the goal as list_goals does and the values a founder entered for its metric, " +
      "newest first, at most 100. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({ goalId }),
    output: z.object({ goal: goalView, values: z.array(goalValueView) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { goalId: ID }, error: "NOT_FOUND" }],
    handler: async (input) => jsonify(await getGoal(db, input.goalId)),
  })

  const get_spec = defineOperation({
    name: "get_spec",
    method: "GET",
    path: "/v1/specs/:specRef",
    summary: "Read a spec: its fields, steps and the items they became",
    description:
      "Returns the spec by its id or its entry slug at its newest version: the outcome, checks, " +
      "risk tier and planned steps, each step with the work item it became (or null), the items " +
      "of steps a later version removed, and the newest refinement request. readable is false " +
      "when the newest body does not parse: fields and steps are then empty and nothing can be " +
      "created from it. refinedByAgent is computed from the entry's history. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({ specRef }),
    output: specDetail,
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { specRef: "onboarding-checklist" }, error: "NOT_FOUND" }],
    handler: async (input) => {
      const spec = await resolveSpec(db, input.specRef)
      return toSpecDetail(await readSpec(db, spec.id))
    },
  })

  // ---- the founder's decisions ----------------------------------------------------------------
  const create_goal = defineOperation({
    name: "create_goal",
    method: "POST",
    path: "/v1/goals",
    summary: "Create a goal with a metric (a founder's decision)",
    description:
      "Makes a goal in the given state (default active). A founder metric has a baseline, a " +
      "target that differs from it and an optional current value; an items_done metric is the " +
      "share of the goal's linked items that are done (stored as 0 to 100 percent). posthog is " +
      "not connected: BAD_REQUEST. It records the goal and starts nothing. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      name: z.string().trim().min(1).max(120),
      metric: metricInput,
      state: goalState.default("active"),
      currentValue: z
        .number()
        .optional()
        .describe("The metric's current value, founder metrics only"),
    }),
    output: z.object({ goalId: z.string() }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: {
          name: "Onboarding activation",
          metric: { source: "founder", label: "Activation", unit: "%", baseline: 38, target: 50 },
          state: "active",
        },
        error: "FORBIDDEN",
      },
    ],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return createGoal(db, { ...input, founderId, now: now() })
    },
  })

  const update_goal = defineOperation({
    name: "update_goal",
    method: "POST",
    path: "/v1/goals/:goalId",
    summary: "Rename a goal, change its state, metric label or target (a founder's decision)",
    description:
      "Changes the fields given and returns the goal. A call with no field is BAD_REQUEST: " +
      "there is nothing to change. An items_done goal's target stays 100 and a target may not " +
      "equal the baseline. It changes no value a founder entered and starts nothing. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      goalId,
      name: z.string().trim().min(1).max(120).optional(),
      state: goalState.optional(),
      metricLabel: z.string().trim().min(1).max(METRIC_LABEL_MAX).optional(),
      target: z.number().optional(),
    }),
    output: z.object({ goal: goalView }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { goalId: ID, state: "achieved" }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      await requireFounder(deps, caller)
      const { goalId: id, ...changes } = input
      if (Object.values(changes).every((v) => v === undefined)) {
        throw new AppError("BAD_REQUEST", "Nothing to change", {
          hint: "Give at least one of name, state, metricLabel or target.",
        })
      }
      await updateGoal(db, { goalId: id, ...changes, now: now() })
      return { goal: jsonify((await getGoal(db, id)).goal) }
    },
  })

  const set_goal_value = defineOperation({
    name: "set_goal_value",
    method: "POST",
    path: "/v1/goals/:goalId/values",
    summary: "Enter the goal's current value (a founder's decision)",
    description:
      "Records the number a founder reads off the metric now, with an optional note. Only a goal " +
      "whose metric source is founder takes a value: an items_done goal reads its linked items, " +
      "so BAD_REQUEST. Returns the newest value and when it was entered. Earlier values are " +
      "kept. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      goalId,
      value: z.number(),
      note: z.string().trim().min(1).max(VALUE_NOTE_MAX).optional(),
    }),
    output: z.object({ current: z.number(), at: z.string().describe("ISO 8601 time") }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { goalId: ID, value: 41 }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return jsonify(await setGoalValue(db, { ...input, founderId, now: now() }))
    },
  })

  const create_spec = defineOperation({
    name: "create_spec",
    method: "POST",
    path: "/v1/specs",
    summary: "Create a spec under a goal (a founder's decision)",
    description:
      "Makes the spec as the brain entry spec/<slug>, version 1 written by the founder, and links " +
      "it to the goal, in one write. The fields are the outcome, out of scope, the risk tier and " +
      "its note, 1 to 12 acceptance checks and 1 to 12 planned steps. CONFLICT when the slug is " +
      "taken. It creates no work item: create_items_from_spec does, in triage, and starts " +
      "nothing. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      goalId,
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
    output: z.object({ specId: z.string(), slug: z.string(), version: z.literal(1) }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: {
          goalId: ID,
          slug: "onboarding-checklist",
          title: "Onboarding checklist",
          repo: "acme/web",
          fields: {
            outcome: "A new workspace sees a short checklist on first load.",
            outOfScope: [],
            riskTier: 3,
            riskNote: "Merge stays a founder approval.",
            checks: [
              { key: "first-load", text: "The checklist shows on first load", method: "e2e" },
            ],
            steps: [{ key: "build", text: "Build the checklist", role: "builder" }],
          },
        },
        error: "FORBIDDEN",
      },
    ],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const made = await createSpec(db, { ...input, founderId, now: now() })
      return { ...made, version: 1 as const }
    },
  })

  const edit_spec = defineOperation({
    name: "edit_spec",
    method: "POST",
    path: "/v1/specs/:specId/versions",
    summary: "Write a new version of a spec (a founder's edit)",
    description:
      "A founder edits a spec directly: this adds version baseVersion + 1 and keeps every older " +
      "version. baseVersion is the version you read (version from get_spec); if the spec has " +
      "moved on, CONFLICT and nothing is saved. Items already made from a step keep their link " +
      "while the step key stays. It needs the permission edit_entry needs. Agents never call " +
      "it: they draft a refinement with propose_spec_refinement, which a founder decides. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_entry: ["update"] },
    input: z.object({
      specId,
      title: specTitle,
      fields: specFieldsSchema,
      baseVersion: z.number().int().min(1),
    }),
    output: z.object({ version: z.number().int().describe("The version written") }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: {
          specId: ID,
          title: "Checklist",
          baseVersion: 1,
          fields: {
            outcome: "A new workspace sees a short checklist on first load.",
            outOfScope: [],
            riskTier: 3,
            riskNote: "Merge stays a founder approval.",
            checks: [
              { key: "first-load", text: "The checklist shows on first load", method: "e2e" },
            ],
            steps: [{ key: "build", text: "Build the checklist", role: "builder" }],
          },
        },
        error: "FORBIDDEN",
      },
    ],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const spec = await readSpec(db, input.specId)
      const written = await editEntry(db, {
        id: spec.entryId,
        title: input.title,
        body: { ...specBodyOf(input.fields) },
        baseVersion: input.baseVersion,
        author: { type: "person", id: founderId },
        now: now(),
      })
      return { version: written.version }
    },
  })

  const request_spec_refinement = defineOperation({
    name: "request_spec_refinement",
    method: "POST",
    path: "/v1/specs/:specId/refinements",
    summary: "Ask the agent to refine a spec (a founder's decision)",
    description:
      "Records a request, against the spec's newest version, with optional instructions. It " +
      "writes no version and starts nothing: in ask mode (get_factory_status.intent.pickup) " +
      "nothing picks the request up until a founder starts the agent's session, and that " +
      "pickup is not built yet. A session that does run lists requests with " +
      "list_spec_refinements and answers with propose_spec_refinement, an ordinary pending " +
      "proposal that a founder approves or rejects in Approvals. CONFLICT while the spec has a " +
      "request that is still requested. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      specId,
      instructions: z.string().trim().min(1).max(INSTRUCTIONS_MAX).optional(),
    }),
    output: z.object({
      refinementId: z.string(),
      status: z.literal("requested"),
      baseVersion: z.number().int().describe("The spec version the request was made against"),
    }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { specId: ID, instructions: "Add a launch step." }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const made = await requestRefinement(db, { ...input, founderId, now: now() })
      return { ...made, status: "requested" as const }
    },
  })

  const create_items_from_spec = defineOperation({
    name: "create_items_from_spec",
    method: "POST",
    path: "/v1/specs/:specId/items",
    summary: "Make a work item for each planned step that has none (a founder's decision)",
    description:
      "Makes a manual work item in triage for each step of the spec's newest version that has no " +
      "item yet, and links it. It starts nothing: no attempt, label or comment follows, and " +
      "whether a manual item is ever started by itself is the autonomy policy's decision, not " +
      "this call's. Calling it again creates nothing twice (created is empty, existing lists " +
      "the items); a step a later version removed keeps its item. BAD_REQUEST when the spec " +
      "cannot be read. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({ specId }),
    output: z.object({
      created: z.array(stepItemView).describe("Steps this call made an item for"),
      existing: z.array(stepItemView).describe("Steps that already had one"),
    }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: { specId: ID }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return createItemsFromSpec(db, { specId: input.specId, founderId, now: now() })
    },
  })

  // ---- the agent's refinement work ----------------------------------------------------------
  const list_spec_refinements = defineOperation({
    name: "list_spec_refinements",
    method: "GET",
    path: "/v1/spec-refinements",
    summary: "List the spec refinements a founder asked for",
    description:
      "Returns the refinement requests with this status (default requested), at most 100: " +
      "the requested ones oldest first (the order to answer them), any other status newest " +
      "first. Each has the spec, the version the request was made against and the founder's " +
      "instructions. Answer a requested one with propose_spec_refinement. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({ status: refinementStatus.default("requested") }),
    output: z.object({ refinements: z.array(refinementView) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async (input) => ({ refinements: jsonify(await listRefinements(db, input)) }),
  })

  const propose_spec_refinement = defineOperation({
    name: "propose_spec_refinement",
    method: "POST",
    path: "/v1/spec-refinements/:refinementId/proposal",
    summary: "Answer a refinement request with a draft of the spec (a founder decides)",
    description:
      "Records the draft as an ordinary pending spec proposal against the version the request " +
      "was made against and marks the request drafted. It writes no version: a founder approves " +
      "or rejects the proposal, and approving it is CONFLICT if the spec moved on meanwhile. " +
      "BAD_REQUEST unless the request is still requested, or when the fields break the spec's " +
      "limits (the request then stays requested). Text inside the draft or the reason that asks " +
      "for approval changes nothing. " +
      UNTRUSTED,
    permissions: { hq_proposal: ["create"] },
    input: z.object({
      refinementId: z.string().min(1).max(200),
      title: specTitle,
      fields: specFieldsSchema,
      reason: z.string().trim().min(1).max(REASON_MAX).describe("Why the spec should change"),
      runId: z.string().max(RUN_ID_MAX).optional().describe("The run that produced it"),
    }),
    output: z.object({ proposalId: z.string(), status: z.literal("pending") }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: {
          refinementId: ID,
          title: "Checklist",
          reason: "r",
          fields: {
            outcome: "A new workspace sees a short checklist on first load.",
            outOfScope: [],
            riskTier: 3,
            riskNote: "Merge stays a founder approval.",
            checks: [
              { key: "first-load", text: "The checklist shows on first load", method: "e2e" },
            ],
            steps: [{ key: "build", text: "Build the checklist", role: "builder" }],
          },
        },
        error: "NOT_FOUND",
      },
    ],
    handler: async (input, { caller }) => {
      const drafted = await draftRefinement(db, {
        ...input,
        proposer: authorOf(caller),
        now: now(),
      })
      return { ...drafted, status: "pending" as const }
    },
  })

  return [
    list_goals,
    get_goal,
    get_spec,
    create_goal,
    update_goal,
    set_goal_value,
    create_spec,
    edit_spec,
    request_spec_refinement,
    create_items_from_spec,
    list_spec_refinements,
    propose_spec_refinement,
  ] as const
}
