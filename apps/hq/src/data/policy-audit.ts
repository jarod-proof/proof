// The policy audit: what the policy decided and who changed it, forever (a trigger refuses UPDATE
// and DELETE). Writers go through `appendAudit` (or `insertAuditRow` inside a transaction that is
// supposed to hold the row, as a policy save does); a refusal is written AFTER the transaction that
// threw rolled back, never inside it.
//
// `seq` orders rows for display and paging only. It is assigned at insert, not at commit, and a
// rolled-back insert uses up a value, so there are gaps and no reader may treat it as a contiguous
// high-water mark.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, desc, eq, gt, lt, type SQL, sql } from "drizzle-orm"

import { policyAudit, POLICY_AUDIT_KINDS, type PolicyAuditKind } from "../db/schema"
import type { RefusalReason, Violation } from "../policy/types"
import type { PolicyRefused } from "./policy"
import type { Tx } from "./work-items"

type Db = Database | Tx

/** An `action_refused` row for the same (actor type, subject, reason) inside this window is not written again. */
export const AUDIT_DEDUPE_SECONDS = 60
const MESSAGE_MAX = 300
const ACTOR_MAX = 200
const SUBJECT_MAX = 200
/** Violations kept on a refusal row, and what each may hold. Outside text is stored capped. */
const DETAIL_VIOLATIONS_MAX = 20
const VIOLATION_PATH_MAX = 200
const VIOLATION_MESSAGE_MAX = 300
/** What the BAD_REQUEST of a refusal says, and carries in its hint. */
const HEADLINE_PATH_MAX = 100
const HEADLINE_MESSAGE_MAX = 200
const HINT_VIOLATIONS_MAX = 50

export const capText = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, max)

export interface NewAuditRow {
  kind: PolicyAuditKind
  actorType: "founder" | "agent" | "system" | "policy"
  actorId: string
  /** A work item id or a repo. */
  subject?: string
  reason?: RefusalReason
  /** At most 300 characters; longer is cut. */
  message?: string
  detail?: Record<string, unknown>
  policyVersion?: number
  now: Date
}

const rowOf = (e: NewAuditRow) => ({
  at: e.now,
  kind: e.kind,
  actorType: e.actorType,
  actorId: capText(e.actorId, ACTOR_MAX),
  subject: e.subject === undefined ? null : capText(e.subject, SUBJECT_MAX),
  reason: e.reason ?? null,
  message: e.message === undefined ? null : capText(e.message, MESSAGE_MAX),
  detail: e.detail ?? null,
  policyVersion: e.policyVersion ?? null,
})

/** Insert one row in the caller's transaction, with no dedupe: the caller means this row to stand or fall with its own write. */
export async function insertAuditRow(tx: Db, e: NewAuditRow): Promise<void> {
  await tx.insert(policyAudit).values(rowOf(e))
}

/**
 * Append one audit row. Never call it inside a transaction that is about to fail: the row would
 * roll back with it. An `action_refused` row is skipped when the same (actor type, subject, reason)
 * was written in the last `AUDIT_DEDUPE_SECONDS`, so a refusal loop cannot flood the table; the
 * actor type is in the key, so an agent's loop never hides a founder's refusal. A NULL subject or
 * reason is a value like any other (`IS NOT DISTINCT FROM`). The check and the insert run under one
 * advisory lock, so two refusals at once write one row. The window is read from the caller's `now`,
 * not the database's clock.
 */
export async function appendAudit(db: Db, e: NewAuditRow): Promise<void> {
  if (e.kind !== "action_refused") {
    await insertAuditRow(db, e)
    return
  }
  const row = rowOf(e)
  const since = new Date(e.now.getTime() - AUDIT_DEDUPE_SECONDS * 1000)
  await (db as Database).transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq.audit.action_refused'))`)
    const [seen] = await tx
      .select({ seq: policyAudit.seq })
      .from(policyAudit)
      .where(
        and(
          eq(policyAudit.kind, "action_refused"),
          eq(policyAudit.actorType, row.actorType),
          sql`${policyAudit.subject} IS NOT DISTINCT FROM ${row.subject}::text`,
          sql`${policyAudit.reason} IS NOT DISTINCT FROM ${row.reason}::text`,
          gt(policyAudit.at, since),
        ),
      )
      .limit(1)
    if (!seen) await tx.insert(policyAudit).values(row)
  })
}

export interface AuditEvent {
  seq: number
  at: Date
  kind: PolicyAuditKind
  actorType: "founder" | "agent" | "system" | "policy"
  actorId: string
  subject: string | null
  reason: string | null
  message: string | null
  detail: Record<string, unknown> | null
}

const badCursor = () =>
  new AppError("BAD_REQUEST", "That cursor is not one this list gave", {
    hint: "Pass the nextCursor of the previous page unchanged.",
  })

/** A page cursor is a positive whole number printed in decimal; anything else is not ours. */
export function parseCursor(cursor: string | undefined): number | null {
  if (cursor === undefined) return null
  if (!/^[1-9]\d{0,15}$/.test(cursor)) throw badCursor()
  return Number(cursor)
}

/** Newest first by `seq`; `kind` filters; `cursor` is the last `seq` of the previous page. */
export async function listAudit(
  db: Db,
  input: { kind?: PolicyAuditKind; cursor?: string; limit?: number },
): Promise<{ events: AuditEvent[]; nextCursor: string | null }> {
  if (input.kind !== undefined && !POLICY_AUDIT_KINDS.includes(input.kind)) {
    throw new AppError("BAD_REQUEST", "That is not an audit kind")
  }
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100)
  const before = parseCursor(input.cursor)
  const where: SQL[] = []
  if (input.kind !== undefined) where.push(eq(policyAudit.kind, input.kind))
  if (before !== null) where.push(lt(policyAudit.seq, before))
  const rows = await db
    .select()
    .from(policyAudit)
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(desc(policyAudit.seq))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    events: page.map((r) => ({
      seq: r.seq,
      at: r.at,
      kind: r.kind,
      actorType: r.actorType,
      actorId: r.actorId,
      subject: r.subject,
      reason: r.reason,
      message: r.message,
      detail: r.detail,
    })),
    nextCursor: rows.length > limit && last ? String(last.seq) : null,
  }
}

/**
 * A3's name for the pause read, kept so its tests and callers still resolve: the one reader is
 * `readPause` in pause.ts, which owns the kill switch's reads, writes and lock.
 */
export { readPause as readPauseState, type PauseState } from "./pause"

/** A violation as stored and shown: path and message cut, the rule as is. */
const storedViolation = (v: Violation) => ({
  path: capText(v.path, VIOLATION_PATH_MAX),
  rule: v.rule,
  message: capText(v.message, VIOLATION_MESSAGE_MAX),
})

const headlineOf = (e: PolicyRefused): string => {
  const first = e.violations[0]
  if (!first) return `Policy refused: ${e.reason ?? "refused"}`
  const more = e.violations.length - 1
  return (
    `Policy refused: ${capText(first.path, HEADLINE_PATH_MAX)}: ` +
    `${capText(first.message, HEADLINE_MESSAGE_MAX)}${more > 0 ? ` (+${more} more)` : ""}`
  )
}

/**
 * Write the `policy_refused` row of a refused save, AFTER the transaction that threw rolled back,
 * and throw BAD_REQUEST `Policy refused: <path>: <message> (+n more)` with every violation (capped)
 * in the hint. It always throws. A founder's save and Phase 7's sweep both end here: `actor` says
 * who, `opts.subject` is stored on the row (the sweep records the experiment id) and `opts.now`
 * is its time (default: the clock at the call). The row keeps at most 20 violations with their
 * paths and messages cut, and the total; never the body that was refused. A refusal row is never
 * deduped: each refused save leaves its own record.
 */
export async function auditPolicyRefusal(
  db: Db,
  e: PolicyRefused,
  actor: { type: "founder" | "system"; id: string },
  opts: { now?: Date; subject?: string } = {},
): Promise<never> {
  const headline = headlineOf(e)
  await appendAudit(db, {
    kind: "policy_refused",
    actorType: actor.type,
    actorId: actor.id,
    subject: opts.subject,
    reason: e.reason ?? undefined,
    message: headline,
    detail: {
      violations: e.violations.slice(0, DETAIL_VIOLATIONS_MAX).map(storedViolation),
      total: e.violations.length,
    },
    policyVersion: e.version ?? undefined,
    now: opts.now ?? new Date(),
  })
  const lines = e.violations
    .slice(0, HINT_VIOLATIONS_MAX)
    .map(
      (v) => `${capText(v.path, HEADLINE_PATH_MAX)}: ${capText(v.message, HEADLINE_MESSAGE_MAX)}`,
    )
  if (e.violations.length > HINT_VIOLATIONS_MAX) {
    lines.push(`(+${e.violations.length - HINT_VIOLATIONS_MAX} more)`)
  }
  throw new AppError("BAD_REQUEST", headline, {
    hint:
      lines.length > 0
        ? lines.join("\n")
        : "The stored policy has to be repaired before it can be saved over.",
  })
}
