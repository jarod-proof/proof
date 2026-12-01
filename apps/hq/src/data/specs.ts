// Specs: a spec's identity (goal, repo, entry) is the `specs` row; its text lives in the entry's
// versions (the hybrid: kind `spec`, one entry per spec), so history, authorship and the founder
// approval of an agent's refinement are the brain's own. A body is read through `parseSpecBody`
// and written through `guardSpecBody`, unchanged.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, asc, desc, eq, inArray, max } from "drizzle-orm"

import {
  entries,
  entryVersions,
  goals,
  specItemLinks,
  specRefinements,
  specs,
  workItems,
  type EntryBody,
} from "../db/schema"
import type { RefinementStatus } from "../intent/constants"
import { type SpecFields, parseSpecBody, specBodyOf, specFieldsSchema } from "../intent/spec-body"
import { appendVersion, createEntry, getEntryHistory } from "./entries"
import { guardSpecBody } from "./spec-guard"
import { displayId, type WorkState } from "../work/machine"

export const SPEC_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SPEC_SLUG_MAX = 80
export const SPEC_TITLE_MAX = 200
export const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/

export interface SpecRow {
  id: string
  goalId: string
  entryId: string
  slug: string
  repo: string
  createdBy: string
  createdAt: Date
}

export interface SpecDetailRow {
  id: string
  entryId: string
  slug: string
  title: string
  goal: { id: string; name: string }
  repo: string
  /** The version read: the newest unless one was asked for. */
  version: number
  latestVersion: number
  refinedByAgent: boolean
  readable: boolean
  fields: SpecFields | null
  /** The steps of the version read, each with the item it became. Empty when unreadable. */
  steps: (SpecFields["steps"][number] & {
    item: { id: string; displayId: string; state: WorkState } | null
  })[]
  /** Links whose step key is not in the body read: the item stays and says so. Empty when unreadable. */
  removedLinks: { stepKey: string; displayId: string }[]
  /** Steps of the body read that have an item. */
  itemsCreated: number
  itemsPlanned: number
  refinement: {
    id: string
    status: RefinementStatus
    requestedAt: Date
    proposalId: string | null
  } | null
  createdAt: Date
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

function badRequest(message: string, hint?: string) {
  return new AppError("BAD_REQUEST", message, hint ? { hint } : undefined)
}

export async function createSpec(
  db: Database,
  input: {
    goalId: string
    slug: string
    title: string
    repo: string
    fields: SpecFields
    founderId: string
    now: Date
  },
): Promise<{ specId: string; slug: string }> {
  // Everything a CHECK, a foreign key or the guard would refuse is refused here, before any write.
  if (
    typeof input.slug !== "string" ||
    input.slug.length > SPEC_SLUG_MAX ||
    !SPEC_SLUG_PATTERN.test(input.slug)
  ) {
    throw badRequest(
      "slug must be lower-case words joined by hyphens",
      `At most ${SPEC_SLUG_MAX} characters.`,
    )
  }
  const title = input.title
  if (
    typeof title !== "string" ||
    title.trim().length === 0 ||
    title.length > SPEC_TITLE_MAX ||
    title.includes("\u0000") ||
    LONE_SURROGATE.test(title)
  ) {
    throw badRequest(`title must be text of 1 to ${SPEC_TITLE_MAX} characters`)
  }
  const repo = typeof input.repo === "string" ? input.repo.toLowerCase() : ""
  if (repo.length > 200 || !REPO_PATTERN.test(repo)) {
    throw badRequest("repo must be owner/name", "For example acme/web.")
  }
  const parsedFields = specFieldsSchema.safeParse(input.fields)
  if (!parsedFields.success) {
    throw badRequest(parsedFields.error.issues[0]?.message ?? "The spec fields are invalid.")
  }
  const body: EntryBody = { ...specBodyOf(parsedFields.data) }
  guardSpecBody("spec", body)
  const [goal] = await db.select({ id: goals.id }).from(goals).where(eq(goals.id, input.goalId))
  if (!goal) throw new AppError("NOT_FOUND", "Goal not found")

  const specId = crypto.randomUUID()
  // One transaction: a taken slug (CONFLICT from createEntry) leaves no entry, version or link.
  await db.transaction(async (tx) => {
    const entryId = await createEntry(tx, { kind: "spec", slug: input.slug, now: input.now })
    await appendVersion(tx, {
      entryId,
      version: 1,
      title,
      body,
      source: null,
      author: { type: "person", id: input.founderId },
      runId: null,
      now: input.now,
    })
    await tx.insert(specs).values({
      id: specId,
      goalId: input.goalId,
      entryId,
      repo,
      createdBy: input.founderId,
      createdAt: input.now,
    })
  })
  return { specId, slug: input.slug }
}

const specColumns = {
  id: specs.id,
  goalId: specs.goalId,
  entryId: specs.entryId,
  slug: entries.slug,
  repo: specs.repo,
  createdBy: specs.createdBy,
  createdAt: specs.createdAt,
}

/**
 * A spec by its id, else by its entry's slug (kind `spec`). NOT_FOUND otherwise. The id is looked
 * up first on its own: a slug can be spelled like another spec's id, and the id then wins, always.
 */
export async function resolveSpec(db: Database, ref: string): Promise<SpecRow> {
  const [byId] = await db
    .select(specColumns)
    .from(specs)
    .innerJoin(entries, eq(entries.id, specs.entryId))
    .where(eq(specs.id, ref))
  if (byId) return byId
  const [bySlug] = await db
    .select(specColumns)
    .from(specs)
    .innerJoin(entries, eq(entries.id, specs.entryId))
    .where(and(eq(entries.kind, "spec"), eq(entries.slug, ref)))
  if (!bySlug) throw new AppError("NOT_FOUND", "Spec not found")
  return bySlug
}

export async function readSpec(
  db: Database,
  specId: string,
  opts: { version?: number } = {},
): Promise<SpecDetailRow> {
  const [spec] = await db
    .select({ ...specColumns, goalName: goals.name })
    .from(specs)
    .innerJoin(entries, eq(entries.id, specs.entryId))
    .innerJoin(goals, eq(goals.id, specs.goalId))
    .where(eq(specs.id, specId))
  if (!spec) throw new AppError("NOT_FOUND", "Spec not found")
  const history = await getEntryHistory(db, spec.entryId)
  const latest = history.at(-1)
  if (!latest) throw new AppError("NOT_FOUND", "Spec has no version")
  const read = opts.version === undefined ? latest : history.find((v) => v.version === opts.version)
  if (!read) throw new AppError("NOT_FOUND", `Spec has no version ${opts.version}`)

  const parsed = parseSpecBody(read.body)
  const fields = parsed.ok ? parsed.fields : null
  const links = await db
    .select({
      stepKey: specItemLinks.stepKey,
      itemId: workItems.id,
      number: workItems.number,
      state: workItems.state,
    })
    .from(specItemLinks)
    .innerJoin(workItems, eq(workItems.id, specItemLinks.itemId))
    .where(eq(specItemLinks.specId, specId))
    .orderBy(asc(specItemLinks.stepKey))
  const linkOf = new Map(links.map((l) => [l.stepKey, l]))
  const steps = (fields?.steps ?? []).map((step) => {
    const link = linkOf.get(step.key)
    return {
      ...step,
      item: link ? { id: link.itemId, displayId: displayId(link.number), state: link.state } : null,
    }
  })
  const keys = new Set(fields?.steps.map((s) => s.key))
  const removedLinks = fields
    ? links
        .filter((l) => !keys.has(l.stepKey))
        .map((l) => ({ stepKey: l.stepKey, displayId: displayId(l.number) }))
    : []
  const [refinement] = await db
    .select({
      id: specRefinements.id,
      status: specRefinements.status,
      requestedAt: specRefinements.requestedAt,
      proposalId: specRefinements.proposalId,
    })
    .from(specRefinements)
    .where(eq(specRefinements.specId, specId))
    .orderBy(desc(specRefinements.requestedAt), desc(specRefinements.id))
    .limit(1)
  return {
    id: spec.id,
    entryId: spec.entryId,
    slug: spec.slug,
    title: read.title,
    goal: { id: spec.goalId, name: spec.goalName },
    repo: spec.repo,
    version: read.version,
    latestVersion: latest.version,
    refinedByAgent: history.some((v) => v.author.type === "agent"),
    readable: parsed.ok,
    fields,
    steps,
    removedLinks,
    itemsCreated: steps.filter((s) => s.item).length,
    itemsPlanned: steps.length,
    refinement: refinement ?? null,
    createdAt: spec.createdAt,
  }
}

/** The specs of each goal, oldest first, titled by the newest version of their entry. */
export async function listSpecsOfGoals(
  db: Database,
  goalIds: string[],
): Promise<Map<string, { slug: string; title: string }[]>> {
  const out = new Map<string, { slug: string; title: string }[]>()
  if (goalIds.length === 0) return out
  const newest = db
    .select({ entryId: entryVersions.entryId, version: max(entryVersions.version).as("newest") })
    .from(entryVersions)
    .groupBy(entryVersions.entryId)
    .as("newest")
  const rows = await db
    .select({ goalId: specs.goalId, slug: entries.slug, title: entryVersions.title })
    .from(specs)
    .innerJoin(entries, eq(entries.id, specs.entryId))
    .innerJoin(newest, eq(newest.entryId, specs.entryId))
    .innerJoin(
      entryVersions,
      and(eq(entryVersions.entryId, specs.entryId), eq(entryVersions.version, newest.version)),
    )
    .where(inArray(specs.goalId, goalIds))
    .orderBy(asc(specs.createdAt), asc(specs.id))
  for (const r of rows) {
    const list = out.get(r.goalId) ?? []
    list.push({ slug: r.slug, title: r.title })
    out.set(r.goalId, list)
  }
  return out
}

/**
 * Specs of an active goal whose NEWEST body has a step with no item yet. A spec whose newest body
 * does not parse is skipped, and there is no fallback to an older version that did: what a founder
 * would act on is the newest text, and `create_items_from_spec` refuses it too.
 */
export async function specsAwaitingItems(db: Database): Promise<number> {
  const newest = db
    .select({ entryId: entryVersions.entryId, version: max(entryVersions.version).as("newest") })
    .from(entryVersions)
    .groupBy(entryVersions.entryId)
    .as("newest")
  const rows = await db
    .select({ id: specs.id, body: entryVersions.body })
    .from(specs)
    .innerJoin(goals, eq(goals.id, specs.goalId))
    .innerJoin(newest, eq(newest.entryId, specs.entryId))
    .innerJoin(
      entryVersions,
      and(eq(entryVersions.entryId, specs.entryId), eq(entryVersions.version, newest.version)),
    )
    .where(eq(goals.state, "active"))
  if (rows.length === 0) return 0
  const links = await db
    .select({ specId: specItemLinks.specId, stepKey: specItemLinks.stepKey })
    .from(specItemLinks)
    .where(
      inArray(
        specItemLinks.specId,
        rows.map((r) => r.id),
      ),
    )
  const linked = new Map<string, Set<string>>()
  for (const l of links) {
    const set = linked.get(l.specId) ?? new Set<string>()
    set.add(l.stepKey)
    linked.set(l.specId, set)
  }
  let n = 0
  for (const r of rows) {
    const parsed = parseSpecBody(r.body)
    if (!parsed.ok) continue
    const have = linked.get(r.id)
    if (parsed.fields.steps.some((s) => !have?.has(s.key))) n++
  }
  return n
}
