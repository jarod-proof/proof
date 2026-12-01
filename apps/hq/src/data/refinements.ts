// Spec refinements: a founder asks the planner agent to rework a spec, and the agent's answer is an
// ORDINARY proposal (kind `spec`, the spec's entry, the request's `baseVersion`) that a founder
// decides like any other: nothing here writes an entry version. The request is only the
// bookkeeping: one open request per spec (a partial unique index), drafted once.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, asc, desc, eq, max } from "drizzle-orm"

import { entries, type EntryBody, entryVersions, specRefinements, specs } from "../db/schema"
import type { RefinementStatus } from "../intent/constants"
import { type SpecFields, specBodyOf, specFieldsSchema } from "../intent/spec-body"
import { type Author, isUniqueViolation, latestVersionNumber } from "./entries"
import { createProposal } from "./proposals"
import { SPEC_TITLE_MAX } from "./specs"

export const REFINEMENT_INSTRUCTIONS_MAX = 2000
export const REFINEMENT_REASON_MAX = 2000
export const REFINEMENT_RUN_ID_MAX = 200
/** The most requests one read returns (each spec has at most one open). */
export const REFINEMENTS_MAX = 100

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

const badRequest = (message: string, hint?: string) =>
  new AppError("BAD_REQUEST", message, hint ? { hint } : undefined)

/** Text Postgres can store (no NUL, no lone surrogate) of at most `max` characters, else BAD_REQUEST. */
function storable(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw badRequest(`${field} must be text`)
  if (value.length > maxLength) throw badRequest(`${field} is at most ${maxLength} characters`)
  if (value.includes("\u0000") || LONE_SURROGATE.test(value)) {
    throw badRequest(`${field} must be text that can be stored`)
  }
  return value
}

export interface RefinementRow {
  id: string
  specId: string
  specSlug: string
  /** The newest version's title. */
  specTitle: string
  baseVersion: number
  instructions: string | null
  requestedAt: Date
}

/**
 * A founder's request to refine a spec, against the spec's newest version at this moment. CONFLICT
 * while another request of the spec is still `requested` (the unique index decides, so two
 * simultaneous requests leave one). The request starts nothing: the agent picks it up.
 */
export async function requestRefinement(
  db: Database,
  input: { specId: string; instructions?: string; founderId: string; now: Date },
): Promise<{ refinementId: string; baseVersion: number }> {
  const instructions =
    input.instructions === undefined
      ? null
      : storable(input.instructions, "instructions", REFINEMENT_INSTRUCTIONS_MAX).trim() || null
  const [spec] = await db
    .select({ id: specs.id, entryId: specs.entryId })
    .from(specs)
    .where(eq(specs.id, input.specId))
  if (!spec) throw new AppError("NOT_FOUND", "Spec not found")
  const baseVersion = await latestVersionNumber(db, spec.entryId)
  if (baseVersion < 1) throw new AppError("NOT_FOUND", "Spec has no version")
  const refinementId = crypto.randomUUID()
  try {
    await db.insert(specRefinements).values({
      id: refinementId,
      specId: spec.id,
      baseVersion,
      instructions,
      status: "requested",
      requestedBy: input.founderId,
      requestedAt: input.now,
    })
  } catch (error) {
    // spec_refinements_one_requested_idx: a request of this spec is already waiting for the agent.
    if (!isUniqueViolation(error)) throw error
    throw new AppError("CONFLICT", "A refinement of this spec is already requested", {
      hint: "Wait for the agent to draft it, then decide the proposal in Approvals.",
    })
  }
  return { refinementId, baseVersion }
}

/**
 * The requests with this status (default `requested`) with their spec's slug and title: the
 * requested ones oldest first (the order to answer them), any other status newest first.
 */
export async function listRefinements(
  db: Database,
  input: { status?: RefinementStatus },
): Promise<RefinementRow[]> {
  const newest = db
    .select({ entryId: entryVersions.entryId, version: max(entryVersions.version).as("newest") })
    .from(entryVersions)
    .groupBy(entryVersions.entryId)
    .as("newest")
  const status = input.status ?? "requested"
  return db
    .select({
      id: specRefinements.id,
      specId: specRefinements.specId,
      specSlug: entries.slug,
      specTitle: entryVersions.title,
      baseVersion: specRefinements.baseVersion,
      instructions: specRefinements.instructions,
      requestedAt: specRefinements.requestedAt,
    })
    .from(specRefinements)
    .innerJoin(specs, eq(specs.id, specRefinements.specId))
    .innerJoin(entries, eq(entries.id, specs.entryId))
    .innerJoin(newest, eq(newest.entryId, specs.entryId))
    .innerJoin(
      entryVersions,
      and(eq(entryVersions.entryId, specs.entryId), eq(entryVersions.version, newest.version)),
    )
    .where(eq(specRefinements.status, status))
    .orderBy(
      ...(status === "requested"
        ? [asc(specRefinements.requestedAt), asc(specRefinements.id)]
        : [desc(specRefinements.requestedAt), desc(specRefinements.id)]),
    )
    .limit(REFINEMENTS_MAX)
}

/**
 * The agent's answer to a request, in one transaction: the request must be `requested` (else
 * BAD_REQUEST: a request is drafted once), then an ordinary pending `spec` proposal against the
 * request's `baseVersion`, then the request becomes `drafted` and points at it. Approving the
 * proposal is the existing decision: CONFLICT when the spec moved on since `baseVersion`. A draft
 * the guard refuses (steps over the limit, text that does not render) leaves the request requested.
 */
export async function draftRefinement(
  db: Database,
  input: {
    refinementId: string
    title: string
    fields: SpecFields
    reason: string
    runId?: string
    proposer: Author
    now: Date
  },
): Promise<{ proposalId: string }> {
  const parsed = specFieldsSchema.safeParse(input.fields)
  if (!parsed.success) {
    throw badRequest(parsed.error.issues[0]?.message ?? "The spec fields are invalid.")
  }
  const title = storable(input.title, "title", SPEC_TITLE_MAX)
  if (title.trim().length === 0) throw badRequest("title must not be blank")
  const reason = storable(input.reason, "reason", REFINEMENT_REASON_MAX)
  if (reason.trim().length === 0) throw badRequest("reason must not be blank")
  const runId =
    input.runId === undefined ? undefined : storable(input.runId, "runId", REFINEMENT_RUN_ID_MAX)
  const body: EntryBody = { ...specBodyOf(parsed.data) }
  return db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(specRefinements)
      .where(eq(specRefinements.id, input.refinementId))
      .for("update")
    if (!request) throw new AppError("NOT_FOUND", "Refinement request not found")
    if (request.status !== "requested") {
      throw badRequest(
        `This refinement was already ${request.status}`,
        "A request is drafted once.",
      )
    }
    const [spec] = await tx
      .select({ slug: entries.slug })
      .from(specs)
      .innerJoin(entries, eq(entries.id, specs.entryId))
      .where(eq(specs.id, request.specId))
    if (!spec) throw new AppError("NOT_FOUND", "Spec not found")
    const proposal = await createProposal(tx, {
      kind: "spec",
      slug: spec.slug,
      title,
      body,
      reason,
      baseVersion: request.baseVersion,
      runId,
      proposer: input.proposer,
      now: input.now,
    })
    await tx
      .update(specRefinements)
      .set({ status: "drafted", proposalId: proposal.id, draftedAt: input.now })
      .where(eq(specRefinements.id, request.id))
    return { proposalId: proposal.id }
  })
}
