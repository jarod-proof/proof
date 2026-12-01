// Designs: a file a founder asked an agent to draft, in versions (one branch and one pull request
// each), with comments pinned on the preview, replies and a founder's Accept. Every query on the
// design tables lives here. Each mutation runs in one transaction that locks the design's row first
// (`for update`), so two clicks, or a click and an agent's record, are one story in some order.
//
// Accept copies Phase 4's merge approval (`approveMerge`, data/decisions.ts): it is bound to the head
// sha the founder saw, needs an open recorded pull request, is refused twice, and a recorded push, a
// close or a head change voids it. It changes nothing on GitHub and hq calls nothing: hq stays a
// passive ledger. A version whose pull request moved past the head the agent verified (`prHeadSha`
// differs from `headSha`) cannot be accepted until the agent records it again at the new head.
//
// The V8 CHECKs answer SQLSTATE 23514, which hq does not map (it would be a 500), so every value they
// guard is validated here, before the write: slug, anchors (both or neither, 0 to 100), the snapshot
// cap (in UTF-8 bytes), NUL and positive numbers. A unique violation (23505) is mapped to CONFLICT.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, ne, sql } from "drizzle-orm"

import {
  designComments,
  designReplies,
  designs,
  designVersions,
  entries,
  specs,
} from "../db/schema"
import {
  DESIGN_AUTHOR_TYPES,
  DESIGN_CONTENT_MAX_BYTES,
  DESIGN_EXTENSIONS,
  DESIGN_PR_STATES,
  DESIGN_SLUG_PATTERN,
  type DesignAuthorType,
  type DesignCommentStatus,
  type DesignExtension,
  type DesignPrState,
  designPath,
  parseDesignBranch,
} from "../design/constants"
import {
  type CommentState,
  commentState,
  type DesignFacts,
  type DesignStatus,
  designStatus,
} from "../design/status"
import { checkFounderId, checkUuid, optionalNote } from "./decisions"
import { isUniqueViolation } from "./entries"
import { checkRepo, checkText, isStorable, type Tx } from "./work-items"

// ---------------------------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------------------------

export interface DesignAuthor {
  type: DesignAuthorType
  id: string
}

export interface DesignSummaryRow {
  id: string
  slug: string
  name: string
  repo: string
  extension: DesignExtension
  /** `design/<slug>.<extension>`. */
  path: string
  status: DesignStatus
  /** How many versions the agent has recorded. */
  versions: number
  newestVersion: number | null
  /** Comments not resolved (an open one and one waiting for the founder both count). */
  openComments: number
  specSlug: string | null
  createdAt: Date
}

/** A version without its bytes: `get_design` and `list_designs` never carry the file. */
export interface DesignVersionSummary {
  number: number
  branch: string
  headSha: string
  /** The newest head a pull request event reported, null before any. */
  prHeadSha: string | null
  /** The pull request moved past the head whose files the agent checked: not acceptable. */
  moved: boolean
  summary: string
  hasContent: boolean
  sizeBytes: number
  prNumber: number | null
  prState: DesignPrState | null
  pullRequestUrl: string | null
  mergedAt: Date | null
  accepted: { by: string; at: Date; headSha: string } | null
  createdAt: Date
}

export interface DesignReplyRow {
  id: string
  body: string
  author: DesignAuthor
  inVersion: number | null
  asksFounder: boolean
  createdAt: Date
}

export interface DesignCommentRow {
  id: string
  number: number
  versionNumber: number
  anchor: { x: number; y: number } | null
  body: string
  author: DesignAuthor
  status: DesignCommentStatus
  state: CommentState
  resolvedInVersion: number | null
  resolvedAt: Date | null
  createdAt: Date
  replies: DesignReplyRow[]
}

/** `versions` is a count in the summary and the list (without bytes) here. */
export interface DesignDetailRow extends Omit<DesignSummaryRow, "versions"> {
  brief: string | null
  revisionRequestedAt: Date | null
  createdBy: string
  versions: DesignVersionSummary[]
  comments: DesignCommentRow[]
}

export interface DesignVersionRow extends DesignVersionSummary {
  designId: string
  slug: string
  repo: string
  extension: DesignExtension
  path: string
  /** The file as the agent read it from GitHub, null when none was stored. */
  content: string | null
}

export interface DesignRequestRow {
  id: string
  slug: string
  name: string
  repo: string
  extension: DesignExtension
  path: string
  brief: string | null
  specSlug: string | null
  /** The newest recorded version, null for a design with none. */
  latestVersion: number | null
  /** The number the agent's next version carries (its branch ends `-v<nextVersion>`). */
  nextVersion: number
  revisionRequestedAt: Date | null
  createdAt: Date
  openComments: {
    commentId: string
    number: number
    versionNumber: number
    anchor: { x: number; y: number } | null
    body: string
    author: DesignAuthor
    state: CommentState
    /** The newest reply of the thread, null when there is none. */
    lastReply: { body: string; author: DesignAuthor; asksFounder: boolean; createdAt: Date } | null
  }[]
}

// ---------------------------------------------------------------------------------------------
// Validation (before any write) and small helpers.
// ---------------------------------------------------------------------------------------------

const bad = (message: string, field: string, hint?: string) =>
  new AppError("BAD_REQUEST", message, { context: { field }, ...(hint ? { hint } : {}) })

const NAME_MAX_CHARS = 200
const BRIEF_MAX_CHARS = 10_000
const SUMMARY_MAX_CHARS = 2_000
const COMMENT_MAX_CHARS = 100_000
const BRANCH_MAX_CHARS = 300
const ID_MAX_CHARS = 200
const SLUG_MAX_CHARS = 100
const INT_MAX = 2_147_483_647
const SLUG = new RegExp(DESIGN_SLUG_PATTERN)
const HEAD_SHA = /^[0-9a-f]{7,64}$/i
// A branch prefix is one path segment: `agent/`. Dots alone ("../"), a dot pair inside, a leading
// dot or dash would walk out of a directory or read as a git option.
const BRANCH_PREFIX = /^[\w.-]+\/$/

const checkSlug = (value: unknown): string => {
  const slug = checkText("slug", value, { max: SLUG_MAX_CHARS })
  if (!SLUG.test(slug)) {
    throw bad(
      "slug must be lower-case words joined by hyphens",
      "slug",
      "For example onboarding-checklist.",
    )
  }
  return slug
}

function checkHeadSha(field: string, value: unknown): string {
  const sha = checkText(field, value, { max: 64 })
  if (!HEAD_SHA.test(sha)) throw bad(`${field} must be a commit id`, field)
  return sha.toLowerCase()
}

function checkPositiveInt(field: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > INT_MAX) {
    throw bad(`${field} must be a whole number of at least 1`, field)
  }
  return value
}

function checkAuthor(value: unknown): DesignAuthor {
  const v = value as Partial<DesignAuthor> | null | undefined
  if (!v || !DESIGN_AUTHOR_TYPES.includes(v.type as DesignAuthorType)) {
    throw bad("author.type must be person or agent", "author")
  }
  return {
    type: v.type as DesignAuthorType,
    id: checkText("author.id", v.id, { max: ID_MAX_CHARS }),
  }
}

/** Both coordinates, whole numbers from 0 to 100; no anchor is null. */
function checkAnchor(value: unknown): { x: number; y: number } | null {
  if (value === undefined || value === null) return null
  const v = value as { x?: unknown; y?: unknown }
  for (const axis of ["x", "y"] as const) {
    const n = v[axis]
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 100) {
      throw bad(`anchor.${axis} must be a whole number from 0 to 100`, "anchor")
    }
  }
  return { x: v.x as number, y: v.y as number }
}

/** The snapshot: text Postgres can store, at most the cap in UTF-8 BYTES (not characters). */
function checkContent(value: unknown): { content: string | null; sizeBytes: number } {
  if (value === null) return { content: null, sizeBytes: 0 }
  if (typeof value !== "string") throw bad("content must be text or null", "content")
  if (!isStorable(value)) throw bad("content holds a character that cannot be stored", "content")
  const sizeBytes = Buffer.byteLength(value, "utf8")
  if (sizeBytes > DESIGN_CONTENT_MAX_BYTES) {
    throw bad(
      `content is over ${DESIGN_CONTENT_MAX_BYTES} bytes`,
      "content",
      "Record the version with content null; the app links to GitHub.",
    )
  }
  return { content: value, sizeBytes }
}

function validPrefix(prefix: string): boolean {
  return (
    BRANCH_PREFIX.test(prefix) &&
    !/^\.+\/$/.test(prefix) &&
    !prefix.includes("..") &&
    !/^[-.]/.test(prefix)
  )
}

/** A new version's branch is exactly `<prefix>design-<slug>-v<next>` with a safe one-segment prefix. */
function checkBranchShape(
  branch: string,
  slug: string,
  next: number,
  configuredPrefix: string | undefined,
): void {
  const tail = `design-${slug}-v${next}`
  const expected = `<prefix>${tail}`
  if (!branch.endsWith(tail)) {
    throw bad(`branch must be ${expected}`, "branch", `The next version of ${slug} is v${next}.`)
  }
  const prefix = branch.slice(0, branch.length - tail.length)
  if (configuredPrefix !== undefined) {
    if (!validPrefix(configuredPrefix))
      throw bad("branchPrefix is not a branch prefix", "branchPrefix")
    if (prefix !== configuredPrefix) {
      throw bad(`branch must be ${configuredPrefix}${tail}`, "branch")
    }
  }
  const parsed = parseDesignBranch(branch)
  if (!validPrefix(prefix) || parsed?.slug !== slug || parsed.version !== next) {
    throw bad(
      `branch must be ${expected}`,
      "branch",
      "The prefix is one plain segment, like agent/.",
    )
  }
}

async function uniqueOrConflict<T>(
  run: () => Promise<T>,
  message: string,
  hint: string,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isUniqueViolation(error)) throw new AppError("CONFLICT", message, { hint })
    throw error
  }
}

type Q = Database | Tx
type DesignRow = typeof designs.$inferSelect
type VersionRow = typeof designVersions.$inferSelect
type CommentRow = typeof designComments.$inferSelect
type ReplyRow = typeof designReplies.$inferSelect

const notFound = (what: string) => new AppError("NOT_FOUND", `${what} not found`)

/** A design by id, else by slug; a slug used in two repos is ambiguous and says so. */
async function resolveDesign(q: Q, ref: unknown): Promise<DesignRow> {
  const key = checkText("design", ref, { max: ID_MAX_CHARS })
  const [byId] = await q.select().from(designs).where(eq(designs.id, key))
  if (byId) return byId
  const bySlug = await q.select().from(designs).where(eq(designs.slug, key)).limit(2)
  if (bySlug.length > 1) {
    throw new AppError("CONFLICT", "More than one design has this slug", {
      hint: "Use the design's id.",
    })
  }
  if (!bySlug[0]) throw notFound("Design")
  return bySlug[0]
}

/** Lock a design's row for the rest of the transaction. Every mutation calls it first. */
async function lockDesign(tx: Tx, id: string): Promise<DesignRow> {
  const [row] = await tx.select().from(designs).where(eq(designs.id, id)).for("update")
  if (!row) throw notFound("Design")
  return row
}

const pullRequestUrl = (repo: string, number: number | null) =>
  number === null ? null : `https://github.com/${repo}/pull/${number}`

function toVersionSummary(design: Pick<DesignRow, "repo">, v: VersionRow): DesignVersionSummary {
  return {
    number: v.number,
    branch: v.branch,
    headSha: v.headSha,
    prHeadSha: v.prHeadSha,
    moved: v.prHeadSha !== null && v.prHeadSha !== v.headSha,
    summary: v.summary,
    hasContent: v.content !== null,
    sizeBytes: v.sizeBytes,
    prNumber: v.prNumber,
    prState: v.prState,
    pullRequestUrl: pullRequestUrl(design.repo, v.prNumber),
    mergedAt: v.mergedAt,
    accepted:
      v.acceptedAt && v.acceptedBy && v.acceptedHeadSha
        ? { by: v.acceptedBy, at: v.acceptedAt, headSha: v.acceptedHeadSha }
        : null,
    createdAt: v.createdAt,
  }
}

const anchorOf = (c: Pick<CommentRow, "anchorX" | "anchorY">) =>
  c.anchorX === null || c.anchorY === null ? null : { x: c.anchorX, y: c.anchorY }

/** The newest reply by (created_at, id); replies of one comment never share a created_at (see nextReplyAt). */
const lastReplyOf = (replies: readonly ReplyRow[]) => replies.at(-1) ?? null

const stateOf = (c: Pick<CommentRow, "status">, replies: readonly ReplyRow[]): CommentState => {
  const last = lastReplyOf(replies)
  return commentState({
    status: c.status,
    lastReply: last ? { author: last.authorType, asksFounder: last.asksFounder } : null,
  })
}

async function repliesOf(q: Q, commentIds: string[]): Promise<Map<string, ReplyRow[]>> {
  const out = new Map<string, ReplyRow[]>()
  if (commentIds.length === 0) return out
  const rows = await q
    .select()
    .from(designReplies)
    .where(inArray(designReplies.commentId, commentIds))
    .orderBy(asc(designReplies.createdAt), asc(designReplies.id))
  for (const r of rows) out.set(r.commentId, [...(out.get(r.commentId) ?? []), r])
  return out
}

/** A reply's time: `now`, or one millisecond after the thread's newest reply so the order is kept. */
async function nextReplyAt(tx: Tx, commentId: string, now: Date): Promise<Date> {
  const [last] = await tx
    .select({ createdAt: designReplies.createdAt })
    .from(designReplies)
    .where(eq(designReplies.commentId, commentId))
    .orderBy(desc(designReplies.createdAt))
    .limit(1)
  return last && last.createdAt.getTime() >= now.getTime()
    ? new Date(last.createdAt.getTime() + 1)
    : now
}

// ---------------------------------------------------------------------------------------------
// Facts and the derived status.
// ---------------------------------------------------------------------------------------------

interface Computed {
  facts: DesignFacts
  newestVersion: number | null
}

/** The status facts of each design, from three queries however many designs there are. */
async function computeFacts(q: Q, rows: readonly DesignRow[]): Promise<Map<string, Computed>> {
  const out = new Map<string, Computed>()
  const ids = rows.map((d) => d.id)
  if (ids.length === 0) return out
  const versionRows = await q
    .select({
      designId: designVersions.designId,
      number: designVersions.number,
      createdAt: designVersions.createdAt,
      acceptedAt: designVersions.acceptedAt,
      mergedAt: designVersions.mergedAt,
    })
    .from(designVersions)
    .where(inArray(designVersions.designId, ids))
  const openRows = await q
    .select({ designId: designComments.designId, n: sql<number>`count(*)::int` })
    .from(designComments)
    .where(and(inArray(designComments.designId, ids), eq(designComments.status, "open")))
    .groupBy(designComments.designId)
  const open = new Map(openRows.map((r) => [r.designId, r.n]))
  for (const d of rows) {
    const mine = versionRows.filter((v) => v.designId === d.id)
    const newest = mine.reduce<(typeof mine)[number] | null>(
      (a, v) => (!a || v.number > a.number ? v : a),
      null,
    )
    const accepted = mine
      .filter((v) => v.acceptedAt !== null)
      .reduce<(typeof mine)[number] | null>(
        (a, v) => (!a || (v.acceptedAt as Date) > (a.acceptedAt as Date) ? v : a),
        null,
      )
    out.set(d.id, {
      newestVersion: newest?.number ?? null,
      facts: {
        versions: mine.length,
        newestVersionAt: newest?.createdAt ?? null,
        revisionRequestedAt: d.revisionRequestedAt,
        accepted: accepted?.acceptedAt
          ? {
              versionNumber: accepted.number,
              at: accepted.acceptedAt,
              merged: accepted.mergedAt !== null,
            }
          : null,
        openComments: open.get(d.id) ?? 0,
      },
    })
  }
  return out
}

async function specSlugs(q: Q, rows: readonly DesignRow[]): Promise<Map<string, string>> {
  const specIds = rows.map((d) => d.specId).filter((id): id is string => id !== null)
  if (specIds.length === 0) return new Map()
  const found = await q
    .select({ specId: specs.id, slug: entries.slug })
    .from(specs)
    .innerJoin(entries, eq(specs.entryId, entries.id))
    .where(inArray(specs.id, specIds))
  return new Map(found.map((r) => [r.specId, r.slug]))
}

async function summaries(q: Q, rows: readonly DesignRow[]): Promise<DesignSummaryRow[]> {
  const [facts, slugs] = await Promise.all([computeFacts(q, rows), specSlugs(q, rows)])
  return rows.map((d) => {
    const c = facts.get(d.id) as Computed
    return {
      id: d.id,
      slug: d.slug,
      name: d.name,
      repo: d.repo,
      extension: d.extension,
      path: designPath(d.slug, d.extension),
      status: designStatus(c.facts),
      versions: c.facts.versions,
      newestVersion: c.newestVersion,
      openComments: c.facts.openComments,
      specSlug: d.specId ? (slugs.get(d.specId) ?? null) : null,
      createdAt: d.createdAt,
    }
  })
}

const allDesigns = (q: Q) =>
  q.select().from(designs).orderBy(asc(designs.createdAt), asc(designs.slug), asc(designs.id))

// ---------------------------------------------------------------------------------------------
// Requests and reads.
// ---------------------------------------------------------------------------------------------

/** A founder asks for a design: it starts `agent drafting v1`. */
export async function requestDesign(
  db: Database,
  input: {
    name: string
    slug: string
    extension: DesignExtension
    repo: string
    brief?: string
    specSlug?: string
    founderId: string
    now: Date
  },
): Promise<{ designId: string }> {
  const name = checkText("name", input.name, { max: NAME_MAX_CHARS }).trim()
  const slug = checkSlug(input.slug)
  if (!DESIGN_EXTENSIONS.includes(input.extension)) {
    throw bad(`extension must be one of ${DESIGN_EXTENSIONS.join(", ")}`, "extension")
  }
  const repo = checkRepo(input.repo)
  const brief =
    input.brief === undefined || input.brief === null
      ? null
      : checkText("brief", input.brief, { max: BRIEF_MAX_CHARS, allowEmpty: true }).trim() || null
  const specSlug =
    input.specSlug === undefined
      ? null
      : checkText("specSlug", input.specSlug, { max: ID_MAX_CHARS })
  const founderId = checkFounderId(input.founderId)
  return db.transaction(async (tx) => {
    let specId: string | null = null
    if (specSlug !== null) {
      const [spec] = await tx
        .select({ id: specs.id })
        .from(specs)
        .innerJoin(entries, eq(specs.entryId, entries.id))
        .where(eq(entries.slug, specSlug))
      if (!spec) throw notFound("Spec")
      specId = spec.id
    }
    const designId = crypto.randomUUID()
    await uniqueOrConflict(
      () =>
        tx.insert(designs).values({
          id: designId,
          slug,
          repo,
          name,
          extension: input.extension,
          brief,
          specId,
          revisionRequestedAt: null,
          createdBy: founderId,
          createdAt: input.now,
        }),
      "A design with this slug already exists in this repo",
      "Open the existing design, or pick another slug.",
    )
    return { designId }
  })
}

export async function listDesigns(db: Database, _now: Date): Promise<DesignSummaryRow[]> {
  return summaries(db, await allDesigns(db))
}

/** A design by id or slug, with its versions (no bytes) and its comment threads. */
export async function getDesign(db: Database, ref: string, _now: Date): Promise<DesignDetailRow> {
  const design = await resolveDesign(db, ref)
  const [summary] = await summaries(db, [design])
  const versionRows = await db
    .select()
    .from(designVersions)
    .where(eq(designVersions.designId, design.id))
    .orderBy(asc(designVersions.number))
  const commentRows = await db
    .select()
    .from(designComments)
    .where(eq(designComments.designId, design.id))
    .orderBy(asc(designComments.number))
  const replies = await repliesOf(
    db,
    commentRows.map((c) => c.id),
  )
  return {
    ...(summary as DesignSummaryRow),
    brief: design.brief,
    revisionRequestedAt: design.revisionRequestedAt,
    createdBy: design.createdBy,
    versions: versionRows.map((v) => toVersionSummary(design, v)),
    comments: commentRows.map((c) => {
      const mine = replies.get(c.id) ?? []
      return {
        id: c.id,
        number: c.number,
        versionNumber: c.versionNumber,
        anchor: anchorOf(c),
        body: c.body,
        author: { type: c.authorType, id: c.authorId },
        status: c.status,
        state: stateOf(c, mine),
        resolvedInVersion: c.resolvedInVersion,
        resolvedAt: c.resolvedAt,
        createdAt: c.createdAt,
        replies: mine.map((r) => ({
          id: r.id,
          body: r.body,
          author: { type: r.authorType, id: r.authorId },
          inVersion: r.inVersion,
          asksFounder: r.asksFounder,
          createdAt: r.createdAt,
        })),
      }
    }),
  }
}

/** One version of a design with its bytes: the only read that carries the file. */
export async function getDesignVersion(
  db: Database,
  ref: string,
  number: number,
): Promise<DesignVersionRow> {
  const n = checkPositiveInt("number", number)
  const design = await resolveDesign(db, ref)
  const [v] = await db
    .select()
    .from(designVersions)
    .where(and(eq(designVersions.designId, design.id), eq(designVersions.number, n)))
  if (!v) throw notFound("Version")
  return {
    ...toVersionSummary(design, v),
    designId: design.id,
    slug: design.slug,
    repo: design.repo,
    extension: design.extension,
    path: designPath(design.slug, design.extension),
    content: v.content,
  }
}

// ---------------------------------------------------------------------------------------------
// The agent records a version and the pull request's events.
// ---------------------------------------------------------------------------------------------

/**
 * Record a version the agent checked on GitHub. A new branch must be `<prefix>design-<slug>-v<next>`
 * for the design's slug and the next number (the prefix, when `branchPrefix` is given, is exactly
 * that one; hq has no setting of its own); the same branch at the same head returns its number and
 * changes nothing; the same branch at a NEW head (the agent re-read GitHub after a push) replaces
 * head, summary and snapshot, sets `pr_head_sha` to it and clears an acceptance. A merged version is
 * not rewritten. Content over the cap, with a NUL byte, or with a lone surrogate is BAD_REQUEST.
 */
export async function recordVersion(
  db: Database,
  input: {
    designRef: string
    branch: string
    headSha: string
    summary: string
    content: string | null
    now: Date
    /** The factory's branch prefix when the caller knows it; without it any safe prefix is shaped right. */
    branchPrefix?: string
  },
): Promise<{ versionNumber: number }> {
  const branch = checkText("branch", input.branch, { max: BRANCH_MAX_CHARS })
  const headSha = checkHeadSha("headSha", input.headSha)
  const summary = checkText("summary", input.summary, { max: SUMMARY_MAX_CHARS }).trim()
  const { content, sizeBytes } = checkContent(input.content)
  return db.transaction(async (tx) => {
    const found = await resolveDesign(tx, input.designRef)
    const design = await lockDesign(tx, found.id)
    const [existing] = await tx
      .select()
      .from(designVersions)
      .where(eq(designVersions.branch, branch))
    if (existing) {
      if (existing.designId !== design.id) {
        throw new AppError("CONFLICT", "This branch belongs to another design", {
          hint: "Branches are unique across repos; use the design's own branch.",
        })
      }
      if (existing.headSha === headSha) return { versionNumber: existing.number }
      if (existing.prState === "merged") {
        throw new AppError("CONFLICT", `The pull request of v${existing.number} is merged`, {
          hint: "A merged version is not rewritten; record a new version.",
        })
      }
      await tx
        .update(designVersions)
        .set({
          headSha,
          prHeadSha: headSha,
          summary,
          content,
          sizeBytes,
          acceptedBy: null,
          acceptedAt: null,
          acceptedHeadSha: null,
        })
        .where(eq(designVersions.id, existing.id))
      return { versionNumber: existing.number }
    }
    const [latest] = await tx
      .select({ n: max(designVersions.number) })
      .from(designVersions)
      .where(eq(designVersions.designId, design.id))
    const next = (latest?.n ?? 0) + 1
    checkBranchShape(branch, design.slug, next, input.branchPrefix)
    await uniqueOrConflict(
      () =>
        tx.insert(designVersions).values({
          id: crypto.randomUUID(),
          designId: design.id,
          number: next,
          branch,
          headSha,
          prHeadSha: null,
          summary,
          content,
          sizeBytes,
          createdAt: input.now,
        }),
      "This branch or version number is already recorded",
      "Read the design again and record the next version.",
    )
    return { versionNumber: next }
  })
}

/**
 * A pull request event on a design branch (the design recorder, Phase 6 Task 11b, calls this). It
 * matches `design_versions.branch` and sets the number and state (`merged` also sets `merged_at`).
 * A `headSha` sets `pr_head_sha` only, never `head_sha` (only `recordVersion` moves that, after the
 * agent's GitHub check); a push to another head (a `merged` event at a head the founder never
 * accepted included), a close, or another pull request number voids an acceptance that is not
 * merged yet. A version already merged keeps its state and acceptance against any later event.
 */
export async function recordDesignPullRequest(
  db: Database,
  input: { branch: string; number: number; state: DesignPrState; headSha?: string; now: Date },
): Promise<{ matched: boolean }> {
  const branch = checkText("branch", input.branch, { max: BRANCH_MAX_CHARS })
  const number = checkPositiveInt("number", input.number)
  if (!DESIGN_PR_STATES.includes(input.state)) {
    throw bad(`state must be one of ${DESIGN_PR_STATES.join(", ")}`, "state")
  }
  const headSha = input.headSha === undefined ? null : checkHeadSha("headSha", input.headSha)
  const { state, now } = input
  return db.transaction(async (tx) => {
    const [found] = await tx.select().from(designVersions).where(eq(designVersions.branch, branch))
    if (!found) return { matched: false }
    await lockDesign(tx, found.designId)
    const [v] = await tx.select().from(designVersions).where(eq(designVersions.id, found.id))
    if (!v) return { matched: false }
    if (v.prState === "merged" && state !== "merged") return { matched: true }
    const voids =
      v.acceptedAt !== null &&
      v.mergedAt === null &&
      (state === "closed" ||
        (headSha !== null && headSha !== v.headSha) ||
        (v.prNumber !== null && v.prNumber !== number))
    await tx
      .update(designVersions)
      .set({
        prNumber: number,
        prState: state,
        ...(state === "merged" ? { mergedAt: v.mergedAt ?? now } : {}),
        ...(headSha !== null ? { prHeadSha: headSha } : {}),
        ...(voids ? { acceptedBy: null, acceptedAt: null, acceptedHeadSha: null } : {}),
      })
      .where(eq(designVersions.id, v.id))
    return { matched: true }
  })
}

// ---------------------------------------------------------------------------------------------
// Comments, replies, resolving.
// ---------------------------------------------------------------------------------------------

/**
 * A comment (pinned on a version when `anchor` is given) or, with `replyToCommentId`, a reply in
 * that comment's thread. A person's comment or reply sets the design's `revision_requested_at`: the
 * agent has more to do. Comments are numbered per design from 1.
 */
export async function addComment(
  db: Database,
  input: {
    designId: string
    body: string
    anchor?: { x: number; y: number }
    versionNumber?: number
    replyToCommentId?: string
    author: DesignAuthor
    now: Date
  },
): Promise<{ commentId: string | null; number: number | null; replyId: string | null }> {
  const designId = checkUuid("designId", input.designId)
  const body = checkText("body", input.body, { max: COMMENT_MAX_CHARS })
  const author = checkAuthor(input.author)
  const anchor = checkAnchor(input.anchor)
  const versionNumber =
    input.versionNumber === undefined
      ? null
      : checkPositiveInt("versionNumber", input.versionNumber)
  const replyTo =
    input.replyToCommentId === undefined
      ? null
      : checkUuid("replyToCommentId", input.replyToCommentId)
  if (replyTo !== null && (anchor !== null || versionNumber !== null)) {
    throw bad("A reply takes no anchor and no version", "replyToCommentId")
  }
  const { now } = input
  return db.transaction(async (tx) => {
    const design = await lockDesign(tx, designId)
    let result: { commentId: string | null; number: number | null; replyId: string | null }
    if (replyTo !== null) {
      const [parent] = await tx
        .select({ id: designComments.id })
        .from(designComments)
        .where(and(eq(designComments.id, replyTo), eq(designComments.designId, design.id)))
      if (!parent) throw notFound("Comment")
      const replyId = crypto.randomUUID()
      await tx.insert(designReplies).values({
        id: replyId,
        commentId: parent.id,
        body,
        authorType: author.type,
        authorId: author.id,
        inVersion: null,
        asksFounder: false,
        createdAt: await nextReplyAt(tx, parent.id, now),
      })
      result = { commentId: null, number: null, replyId }
    } else {
      const [newest] = await tx
        .select({ n: max(designVersions.number) })
        .from(designVersions)
        .where(eq(designVersions.designId, design.id))
      const target = versionNumber ?? newest?.n ?? null
      if (target === null) {
        throw bad("This design has no version to comment on yet", "versionNumber")
      }
      if (versionNumber !== null) {
        const [exists] = await tx
          .select({ n: designVersions.number })
          .from(designVersions)
          .where(and(eq(designVersions.designId, design.id), eq(designVersions.number, target)))
        if (!exists) throw notFound("Version")
      }
      const [last] = await tx
        .select({ n: max(designComments.number) })
        .from(designComments)
        .where(eq(designComments.designId, design.id))
      const number = (last?.n ?? 0) + 1
      const commentId = crypto.randomUUID()
      await uniqueOrConflict(
        () =>
          tx.insert(designComments).values({
            id: commentId,
            designId: design.id,
            number,
            versionNumber: target,
            anchorX: anchor?.x ?? null,
            anchorY: anchor?.y ?? null,
            body,
            authorType: author.type,
            authorId: author.id,
            status: "open",
            resolvedInVersion: null,
            resolvedAt: null,
            createdAt: now,
          }),
        "This comment number is already taken",
        "Read the design again and retry.",
      )
      result = { commentId, number, replyId: null }
    }
    if (author.type === "person") {
      await tx.update(designs).set({ revisionRequestedAt: now }).where(eq(designs.id, design.id))
    }
    return result
  })
}

/** Lock the design that owns a comment, then read the comment again under the lock. */
async function lockComment(tx: Tx, commentId: string): Promise<CommentRow> {
  const [first] = await tx
    .select({ designId: designComments.designId })
    .from(designComments)
    .where(eq(designComments.id, commentId))
  if (!first) throw notFound("Comment")
  await lockDesign(tx, first.designId)
  const [row] = await tx.select().from(designComments).where(eq(designComments.id, commentId))
  if (!row) throw notFound("Comment")
  return row
}

/**
 * The agent's reply. `resolves` marks the comment resolved (in `inVersion` when given); `asksFounder`
 * leaves it open and waiting for the founder. Both together is BAD_REQUEST: an answer is one or the other.
 */
export async function addAgentReply(
  db: Database,
  input: {
    commentId: string
    body: string
    inVersion?: number
    resolves: boolean
    asksFounder: boolean
    agentId: string
    now: Date
  },
): Promise<{ replyId: string; state: CommentState }> {
  const commentId = checkUuid("commentId", input.commentId)
  const body = checkText("body", input.body, { max: COMMENT_MAX_CHARS })
  const agentId = checkText("agentId", input.agentId, { max: ID_MAX_CHARS })
  if (typeof input.resolves !== "boolean" || typeof input.asksFounder !== "boolean") {
    throw bad("resolves and asksFounder must be true or false", "resolves")
  }
  if (input.resolves && input.asksFounder) {
    throw bad("A reply either resolves the comment or asks the founder, not both", "resolves")
  }
  const inVersion =
    input.inVersion === undefined ? null : checkPositiveInt("inVersion", input.inVersion)
  const { now } = input
  return db.transaction(async (tx) => {
    const comment = await lockComment(tx, commentId)
    if (inVersion !== null) {
      const [exists] = await tx
        .select({ n: designVersions.number })
        .from(designVersions)
        .where(
          and(eq(designVersions.designId, comment.designId), eq(designVersions.number, inVersion)),
        )
      if (!exists) throw bad(`This design has no v${inVersion}`, "inVersion")
    }
    const replyId = crypto.randomUUID()
    await tx.insert(designReplies).values({
      id: replyId,
      commentId,
      body,
      authorType: "agent",
      authorId: agentId,
      inVersion,
      asksFounder: input.asksFounder,
      createdAt: await nextReplyAt(tx, commentId, now),
    })
    let status: DesignCommentStatus = comment.status
    if (input.resolves && comment.status === "open") {
      status = "resolved"
      await tx
        .update(designComments)
        .set({ status, resolvedInVersion: inVersion, resolvedAt: now })
        .where(eq(designComments.id, commentId))
    }
    return {
      replyId,
      state: commentState({
        status,
        lastReply: { author: "agent", asksFounder: input.asksFounder },
      }),
    }
  })
}

/** A founder resolves a comment, or reopens it (which forgets the version it was resolved in). */
export async function setCommentResolved(
  db: Database,
  input: { commentId: string; resolved: boolean; founderId: string; now: Date },
): Promise<{ state: CommentState }> {
  const commentId = checkUuid("commentId", input.commentId)
  if (typeof input.resolved !== "boolean") throw bad("resolved must be true or false", "resolved")
  checkFounderId(input.founderId)
  const { now } = input
  return db.transaction(async (tx) => {
    const comment = await lockComment(tx, commentId)
    let status = comment.status
    if (input.resolved && comment.status === "open") {
      status = "resolved"
      await tx
        .update(designComments)
        .set({ status, resolvedInVersion: null, resolvedAt: now })
        .where(eq(designComments.id, commentId))
    } else if (!input.resolved && comment.status === "resolved") {
      status = "open"
      await tx
        .update(designComments)
        .set({ status, resolvedInVersion: null, resolvedAt: null })
        .where(eq(designComments.id, commentId))
    }
    const replies = (await repliesOf(tx, [commentId])).get(commentId) ?? []
    return { state: stateOf({ status }, replies) }
  })
}

// ---------------------------------------------------------------------------------------------
// Accept.
// ---------------------------------------------------------------------------------------------

/**
 * A founder's go-ahead for one version at one head sha. It changes nothing on GitHub. The checks, in
 * order, each a CONFLICT that writes nothing: the version exists (NOT_FOUND); the sha the founder saw
 * is the version's `head_sha` now; its pull request has not moved past that head (`pr_head_sha` null
 * or the same: the files and bytes of another head were never checked); the recorded pull request is
 * open; the version is not already accepted; no other version of the design is accepted and not
 * merged. `note` is checked and not stored (the design tables hold no note).
 */
export async function acceptVersion(
  db: Database,
  input: {
    designId: string
    versionNumber: number
    headSha: string
    note?: string
    founderId: string
    now: Date
  },
): Promise<{ versionNumber: number; headSha: string; pullRequestUrl: string }> {
  const designId = checkUuid("designId", input.designId)
  const versionNumber = checkPositiveInt("versionNumber", input.versionNumber)
  const sha = checkHeadSha("headSha", input.headSha)
  // The note is checked and NOT stored: the design tables hold no column for it, and the
  // operation's description and OpenAPI say "note: not stored".
  optionalNote("note", input.note)
  const founderId = checkFounderId(input.founderId)
  const { now } = input
  return db.transaction(async (tx) => {
    const design = await lockDesign(tx, designId)
    const [v] = await tx
      .select()
      .from(designVersions)
      .where(and(eq(designVersions.designId, design.id), eq(designVersions.number, versionNumber)))
    if (!v) throw notFound("Version")
    if (v.headSha !== sha) {
      throw new AppError("CONFLICT", "The version changed since you looked", {
        hint: "Read the design again and accept the head it shows now.",
      })
    }
    if (v.prHeadSha !== null && v.prHeadSha !== v.headSha) {
      throw new AppError(
        "CONFLICT",
        "The pull request moved since this version was recorded; ask the agent to record it again",
        { hint: "The files at the new head were not checked yet." },
      )
    }
    if (v.prState !== "open" || v.prNumber === null) {
      throw new AppError("CONFLICT", "No open pull request is recorded for this version", {
        hint: "Wait for the agent's pull request, then read the design again.",
      })
    }
    if (v.acceptedAt !== null) {
      throw new AppError("CONFLICT", `v${v.number} is already accepted`)
    }
    const [other] = await tx
      .select({ number: designVersions.number })
      .from(designVersions)
      .where(
        and(
          eq(designVersions.designId, design.id),
          ne(designVersions.number, v.number),
          isNotNull(designVersions.acceptedAt),
          isNull(designVersions.mergedAt),
        ),
      )
      .orderBy(asc(designVersions.number))
      .limit(1)
    if (other) {
      throw new AppError("CONFLICT", `Merge or close the pull request of v${other.number} first`)
    }
    const [done] = await tx
      .update(designVersions)
      .set({ acceptedBy: founderId, acceptedAt: now, acceptedHeadSha: sha })
      .where(and(eq(designVersions.id, v.id), isNull(designVersions.acceptedAt)))
      .returning({ id: designVersions.id })
    if (!done) throw new AppError("CONFLICT", "This version was accepted first")
    return {
      versionNumber: v.number,
      headSha: sha,
      pullRequestUrl: `https://github.com/${design.repo}/pull/${v.prNumber}`,
    }
  })
}

// ---------------------------------------------------------------------------------------------
// What the agent has to do, and what waits for a founder.
// ---------------------------------------------------------------------------------------------

/** Designs whose status is `drafting`: no version yet, or a founder asked for more since the newest. */
export async function listDesignRequests(db: Database, _now: Date): Promise<DesignRequestRow[]> {
  const rows = await allDesigns(db)
  const all = await summaries(db, rows)
  const drafting = all.filter((s) => s.status.state === "drafting")
  const byId = new Map(rows.map((d) => [d.id, d]))
  const ids = drafting.map((s) => s.id)
  const commentRows =
    ids.length === 0
      ? []
      : await db
          .select()
          .from(designComments)
          .where(and(inArray(designComments.designId, ids), eq(designComments.status, "open")))
          .orderBy(asc(designComments.designId), asc(designComments.number))
  const replies = await repliesOf(
    db,
    commentRows.map((c) => c.id),
  )
  return drafting
    .map((s) => {
      const d = byId.get(s.id) as DesignRow
      return {
        id: s.id,
        slug: s.slug,
        name: s.name,
        repo: s.repo,
        extension: s.extension,
        path: s.path,
        brief: d.brief,
        specSlug: s.specSlug,
        latestVersion: s.newestVersion,
        nextVersion: (s.newestVersion ?? 0) + 1,
        revisionRequestedAt: d.revisionRequestedAt,
        createdAt: d.createdAt,
        openComments: commentRows
          .filter((c) => c.designId === s.id)
          .map((c) => {
            const last = lastReplyOf(replies.get(c.id) ?? [])
            return {
              commentId: c.id,
              number: c.number,
              versionNumber: c.versionNumber,
              anchor: anchorOf(c),
              body: c.body,
              author: { type: c.authorType, id: c.authorId },
              state: stateOf(c, replies.get(c.id) ?? []),
              lastReply: last
                ? {
                    body: last.body,
                    author: { type: last.authorType, id: last.authorId },
                    asksFounder: last.asksFounder,
                    createdAt: last.createdAt,
                  }
                : null,
            }
          }),
      }
    })
    .sort(
      (a, b) =>
        (a.revisionRequestedAt ?? a.createdAt).getTime() -
          (b.revisionRequestedAt ?? b.createdAt).getTime() || a.slug.localeCompare(b.slug),
    )
}

/**
 * How many designs wait for a founder: `in_review`, except a design whose newest version was merged
 * without acceptance (never accepted, or its acceptance voided by a merge at another head). Its status stays `in_review` (nothing was accepted, so nothing is accepted), but
 * there is no pull request left to accept: it waits for the founder only while an open thread the
 * agent asked about does. A design in review with no pull request recorded yet, a closed one or a moved
 * version still counts: the founder can comment or ask for a new version.
 */
export async function designWaitingCount(db: Database, _now: Date): Promise<number> {
  const review = (await summaries(db, await allDesigns(db))).filter(
    (s) => s.status.state === "in_review",
  )
  if (review.length === 0) return 0
  const ids = review.map((s) => s.id)
  const versionRows = await db
    .select({
      designId: designVersions.designId,
      number: designVersions.number,
      acceptedAt: designVersions.acceptedAt,
      mergedAt: designVersions.mergedAt,
    })
    .from(designVersions)
    .where(inArray(designVersions.designId, ids))
  const mergedUnaccepted = review.filter((s) =>
    versionRows.some(
      (v) =>
        v.designId === s.id &&
        v.number === s.newestVersion &&
        v.mergedAt !== null &&
        v.acceptedAt === null,
    ),
  )
  if (mergedUnaccepted.length === 0) return review.length
  const open = await db
    .select()
    .from(designComments)
    .where(
      and(
        inArray(
          designComments.designId,
          mergedUnaccepted.map((s) => s.id),
        ),
        eq(designComments.status, "open"),
      ),
    )
  const replies = await repliesOf(
    db,
    open.map((c) => c.id),
  )
  const asked = new Set(
    open
      .filter((c) => stateOf(c, replies.get(c.id) ?? []) === "waiting_for_you")
      .map((c) => c.designId),
  )
  return review.length - mergedUnaccepted.filter((s) => !asked.has(s.id)).length
}
