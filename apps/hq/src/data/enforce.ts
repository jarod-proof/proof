// Enforcement: the policy and the kill switch where attempts and merge approvals are MADE. Every
// door that creates or promotes an attempt (`startAttempt`, `claimAttempt`, `requestAttempt`) and the
// function that asks a founder for a merge approval (`ensureMergeApproval`) calls the guards below.
// They fail closed: an unreadable stored policy, an unknown origin or a fact that is missing refuses.
// hq decides from its own rows, never from a flag the caller sends.
//
// THE LOCKS, in this order and no other (a different order is the one a deadlock needs):
//   1. `lockAttemptStart(tx)`: `hq.attempt_start`, exclusive, the FIRST statement of a door's
//      transaction. The day's count is read and the attempt row inserted under it, so two starts at
//      39 of 40 have one winner: the attempt row IS the reservation.
//   2. the item's row lock (`lockItem`), taken by the door itself.
//   3. `lockPauseShared(tx)`: `hq.pause`, shared, taken inside `guardAttemptStart` in the SAME
//      transaction as the insert and held to its commit, THEN `readPause(tx)`. A pause cannot commit
//      between the read and the insert, and a start cannot act on a read that predates a committed
//      pause. The doors use READ COMMITTED (the default; never REPEATABLE READ: a snapshot taken
//      before the lock waits would read the old pause state).
//
// A REFUSAL is an internal `GuardRefusal` thrown inside the transaction, so every write of the refused
// call rolls back (the item's `attempt_limit`, the item's state move, the attempt row). Only
// `withRefusalAudit`, wrapped around the door's whole transaction, then writes the `action_refused`
// audit row, AFTER the rollback and through `appendAudit` (the one writer, with its 60 s dedupe per
// actor type, subject and reason), and throws FORBIDDEN `Policy: <message>`. Any other error passes
// through unaudited.
//
// `decisions` (what the founders decided) is a parameter, never imported here: the operations pass
// the committed constant, and a test proves nothing else can. The doors default to `NO_DECISIONS`
// (nothing allowed), which is the safe side for the one origin that reads it (`policy_dispatch`).
import type { Database } from "@proof/db"
import { AppError, reportError } from "@proof/errors"
import { and, desc, eq, gte, isNotNull, like, lt, not, sql } from "drizzle-orm"

import {
  attempts,
  policyAudit,
  readinessSetups,
  workItemEvents,
  workItems,
  type PolicyAuditKind,
} from "../db/schema"
import { deepFreeze, SIGNAL_CLASSES } from "../policy/constants"
import { evaluateMerge, evaluateStart } from "../policy/evaluate"
import { filesKnown } from "../policy/tiers"
import { setupPathRefusal } from "../policy/readiness"
import type {
  FounderDecisions,
  MergeFacts,
  MergeVerdict,
  PolicyConfig,
  RefusalReason,
  SignalClass,
  StartFacts,
  StartOrigin,
  UnlockRow,
} from "../policy/types"
import type { AttemptKind } from "../work/machine"
import { loadUnlocks, PolicyUnreadable, readPolicy } from "./policy"
import { lockPauseShared, readPause } from "./pause"
import { appendAudit, insertAuditRow, type NewAuditRow } from "./policy-audit"
import {
  currentPullRequest,
  loadFacts,
  resolveItem,
  toWorkItemRow,
  type Tx,
  type WorkItemRow,
} from "./work-items"

type Db = Database | Tx

/** Nothing decided: every class at Observe, nothing allowed. What a door uses when none is passed. */
export const NO_DECISIONS: FounderDecisions = deepFreeze({
  levelCeiling: Object.fromEntries(SIGNAL_CLASSES.map((c) => [c, "observe"])) as Record<
    SignalClass,
    "observe"
  >,
  autoDispatch: { allowed: false },
  autoMerge: { allowed: false, tiers: [] },
  defaultAfterTimeout: { allowed: false },
})

// ---------------------------------------------------------------------------------------------
// The refusal and its audit.
// ---------------------------------------------------------------------------------------------

/** A guard said no. Thrown inside the transaction, so it rolls back; `withRefusalAudit` records it. */
export class GuardRefusal extends Error {
  readonly reason: RefusalReason
  /** The `action_refused` row the refusal leaves, written after the rollback. */
  readonly audit: NewAuditRow & { kind: "action_refused" }
  constructor(
    reason: RefusalReason,
    message: string,
    who: {
      actorType: NewAuditRow["actorType"]
      actorId: string
      subject?: string
      detail?: Record<string, unknown>
      now: Date
    },
  ) {
    super(message)
    this.name = "GuardRefusal"
    this.reason = reason
    this.audit = {
      kind: "action_refused",
      actorType: who.actorType,
      actorId: who.actorId,
      subject: who.subject,
      reason,
      message,
      detail: who.detail,
      now: who.now,
    }
  }
}

const HINTS: Partial<Record<RefusalReason, string>> = {
  paused: "A founder resumes the agents with Resume on Work or Runner and policy.",
  daily_attempts: "The day's attempts count in UTC; it resets at midnight, or a founder raises it.",
  item_attempts: "A founder can ask for another attempt, or retry the item.",
  policy_unreadable:
    "The stored policy does not read. A founder has to repair it on Runner and policy.",
  fix_needs_founder: "A founder asks for the fix (request_attempt); an agent does not start it.",
  setup_path: "A setup pull request may not touch workflows or files that hold secrets.",
}

/**
 * Run a door. A `GuardRefusal` thrown out of `run` (the door's whole transaction, so everything it
 * wrote is already rolled back) is written to the audit and thrown as FORBIDDEN `Policy: <message>`.
 * If the audit write itself fails the refusal still stands: the refusal is what matters, and the
 * failed write is reported.
 */
export async function withRefusalAudit<T>(db: Database, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof GuardRefusal)) throw error
    try {
      await appendAudit(db, error.audit)
    } catch (cause) {
      reportError(cause, { operation: "withRefusalAudit", reason: error.reason })
    }
    const hint = HINTS[error.reason]
    throw new AppError("FORBIDDEN", `Policy: ${error.message}`, {
      context: { reason: error.reason },
      ...(hint === undefined ? {} : { hint }),
    })
  }
}

// ---------------------------------------------------------------------------------------------
// Locks and reads.
// ---------------------------------------------------------------------------------------------

/** The first statement of every door's transaction: one attempt start at a time, hq-wide. */
export async function lockAttemptStart(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq.attempt_start'))`)
}

/** The class of an item: its source, or `readiness_setup` when a setup row names it. */
export async function signalClassOf(
  db: Db,
  item: Pick<WorkItemRow, "id" | "source">,
): Promise<SignalClass> {
  const [setup] = await db
    .select({ id: readinessSetups.id })
    .from(readinessSetups)
    .where(eq(readinessSetups.itemId, item.id))
    .limit(1)
  return setup ? "readiness_setup" : item.source
}

/** Attempt rows created on the UTC day of `now`, of every kind and status: the budget is charged at creation. */
async function attemptsOnDay(db: Db, now: Date): Promise<number> {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const to = new Date(from.getTime() + 86_400_000)
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(attempts)
    .where(and(gte(attempts.createdAt, from), lt(attempts.createdAt, to)))
  return row?.n ?? 0
}

/**
 * An agent-started fix is refused when the policy asked for an attempt at this item (a
 * `requested_by` starting `policy:`) and no founder's request FOLLOWED the newest such attempt.
 * "Followed" is a higher attempt number, never a clock. A founder-requested attempt has a
 * `requested_by` that is set and does not start `policy:`.
 */
async function fixNeedsFounder(db: Db, itemId: string): Promise<boolean> {
  const [newest] = await db
    .select({ n: sql<number | null>`max(${attempts.number})::int` })
    .from(attempts)
    .where(and(eq(attempts.itemId, itemId), like(attempts.requestedBy, "policy:%")))
  const policyNumber = newest?.n ?? null
  if (policyNumber === null) return false
  const [founder] = await db
    .select({ id: attempts.id })
    .from(attempts)
    .where(
      and(
        eq(attempts.itemId, itemId),
        isNotNull(attempts.requestedBy),
        not(like(attempts.requestedBy, "policy:%")),
        sql`${attempts.number} > ${policyNumber}`,
      ),
    )
    .limit(1)
  return founder === undefined
}

/** The stored policy for a start, or the refusal that says it cannot be read. */
async function policyOrRefusal(
  db: Db,
  who: RefusalWho,
): Promise<{ policy: PolicyConfig; version: number }> {
  try {
    const { policy, version } = await readPolicy(db)
    return { policy, version }
  } catch (error) {
    if (error instanceof PolicyUnreadable) {
      throw refusal(
        "policy_unreadable",
        `${error.message}; no agent starts until it reads again`,
        who,
      )
    }
    throw error
  }
}

interface RefusalWho {
  origin: StartOrigin
  actorId: string
  subject?: string
  now: Date
}

const refusal = (reason: RefusalReason, message: string, who: RefusalWho) =>
  new GuardRefusal(reason, message, {
    actorType: actorTypeOf(who.origin),
    actorId: who.actorId,
    subject: who.subject,
    now: who.now,
  })

/** Who a refusal is written against: a founder's request, an agent's own start or claim, or the policy's dispatch. */
function actorTypeOf(origin: StartOrigin): NewAuditRow["actorType"] {
  if (origin === "founder_request") return "founder"
  if (origin === "policy_dispatch") return "policy"
  return "agent"
}

// ---------------------------------------------------------------------------------------------
// The start guard.
// ---------------------------------------------------------------------------------------------

/**
 * What an item's attempt limit is held to. The first limit is stored clamped to the policy's perItem
 * (`clampedAttemptLimit`), and a founder's retry (`retry_work_item`) adds one to it and writes a
 * `retry_granted` event. So a stored limit above the policy's perItem is honoured only by as many
 * attempts as the founders granted: `min(stored, perItem + grants)`. A limit above that (a row an
 * agent stored before this guard existed, or any data no founder wrote) is not a grant and is held
 * to the policy's perItem. An item with no stored limit is held to the policy's perItem.
 */
async function policyForItem(
  db: Db,
  policy: PolicyConfig,
  item: Pick<WorkItemRow, "id" | "attemptLimit">,
): Promise<PolicyConfig> {
  const stored = item.attemptLimit
  if (
    typeof stored !== "number" ||
    !Number.isInteger(stored) ||
    stored <= policy.attempts.perItem
  ) {
    return policy
  }
  const [grants] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(workItemEvents)
    .where(and(eq(workItemEvents.itemId, item.id), eq(workItemEvents.kind, "retry_granted")))
  const perItem = Math.min(stored, policy.attempts.perItem + (grants?.n ?? 0))
  return perItem === policy.attempts.perItem
    ? policy
    : { ...policy, attempts: { ...policy.attempts, perItem } }
}

export interface GuardStartInput {
  itemId: string
  /** Decides `itemAttemptsUsed` (an `investigate` never counts per item) and the `fix_needs_founder` rule. */
  kind: AttemptKind
  origin: StartOrigin
  now: Date
  /** Who the audit row names: the founder's id, the key's id, or `policy:<version>`. Default: the origin. */
  actorId?: string
  decisions?: FounderDecisions
  /** The policy the caller already read in this transaction (the `startAttempt` clamp read it). */
  policy?: PolicyConfig
}

/**
 * Judge a start in the caller's transaction: the shared pause lock, the pause state, the day's count,
 * the item's count and the policy, in that order, after the door's own state, active-attempt and limit
 * checks (so Phase 4's CONFLICTs are unchanged) and before its insert. The caller took
 * `lockAttemptStart` first and holds the item lock. Throws `GuardRefusal`; returns the item's attempt
 * limit when allowed. It writes nothing.
 */
export async function guardAttemptStart(
  tx: Tx,
  input: GuardStartInput,
): Promise<{ attemptLimit: number }> {
  const { now, origin } = input
  const decisions = input.decisions ?? NO_DECISIONS
  const who = { origin, actorId: input.actorId ?? origin, subject: input.itemId, now }

  await lockPauseShared(tx)
  const pause = await readPause(tx)
  const policy = input.policy ?? (await policyOrRefusal(tx, who)).policy

  const [row] = await tx.select().from(workItems).where(eq(workItems.id, input.itemId))
  if (!row) throw new AppError("NOT_FOUND", "Work item not found")
  const item = toWorkItemRow(row)

  const facts: StartFacts = {
    origin,
    signalClass: await signalClassOf(tx, item),
    paused: pause.paused,
    attemptsToday: await attemptsOnDay(tx, now),
    itemAttemptsUsed: input.kind === "fix" ? (await loadFacts(tx, item, now)).attemptsUsed : 0,
    itemAttemptLimit: item.attemptLimit,
    headroomPercent: null,
  }

  // The kill switch beats every other rule, and says so first.
  if (facts.paused) {
    const v = evaluateStart(facts, policy, decisions, null)
    if (!v.allowed) throw refusal(v.reason, v.message, who)
  }
  // A fix is a founder's call after the policy asked for anything at this item; the policy itself
  // never starts one.
  if (
    input.kind === "fix" &&
    (origin === "policy_dispatch" ||
      (origin === "agent_start" && (await fixNeedsFounder(tx, input.itemId))))
  ) {
    throw refusal(
      "fix_needs_founder",
      "A founder has to ask for the fix: the policy and the agent do not start one on their own",
      who,
    )
  }
  const unlocks: UnlockRow[] | null =
    origin === "policy_dispatch" ? await loadUnlocks(tx, decisions, now, item.repo) : null
  const verdict = evaluateStart(facts, await policyForItem(tx, policy, item), decisions, unlocks)
  if (!verdict.allowed) throw refusal(verdict.reason, verdict.message, who)
  return { attemptLimit: verdict.attemptLimit }
}

/**
 * The first limit an item gets: the agent's limit when it sent one, never above the policy's perItem.
 * `startAttempt` writes it (before the guard, in the same transaction, so a refusal rolls it back).
 */
export function clampedAttemptLimit(sent: number | undefined, policy: PolicyConfig): number {
  return Math.min(sent ?? policy.attempts.perItem, policy.attempts.perItem)
}

/** The stored policy for `startAttempt`'s clamp: read after Phase 4's idempotent return, refused when unreadable. */
export async function policyForClamp(
  tx: Tx,
  who: { itemId: string; actorId: string; now: Date },
): Promise<PolicyConfig> {
  const { policy } = await policyOrRefusal(tx, {
    origin: "agent_start",
    actorId: who.actorId,
    subject: who.itemId,
    now: who.now,
  })
  return policy
}

// ---------------------------------------------------------------------------------------------
// check_attempt_start's data function.
// ---------------------------------------------------------------------------------------------

export const STATIONS = ["analyst", "implementer", "reviewer"] as const
export type Station = (typeof STATIONS)[number]

export interface AttemptCheck {
  allowed: boolean
  reason: RefusalReason | null
  message: string | null
  attemptLimit: number | null
}

/**
 * The agent's pre-flight: the same `evaluateStart` as the guard, returned instead of thrown. It
 * reserves nothing (the reservation is `start_attempt`) and writes only the `action_refused` row of a
 * refusal. hq picks the origin from its own rows: an item that already runs an attempt of the
 * station's kind, or already holds an attempt with the call's `externalRef` (a replay of a start
 * Phase 4 answers idempotently), is `agent_continue` (pause only); anything else is `agent_start`.
 * With no item, or no station, only the pause and the daily count are asked. An unreadable stored
 * policy answers `policy_unreadable`, whatever the origin.
 */
export async function checkAttemptStart(
  db: Database,
  input: {
    itemRef?: string
    station?: Station
    externalRef?: string
    /** The key's id, for the audit row. */
    actorId?: string
    now: Date
    decisions?: FounderDecisions
  },
): Promise<AttemptCheck> {
  const { now } = input
  const decisions = input.decisions ?? NO_DECISIONS
  const item = input.itemRef === undefined ? null : await resolveItem(db, input.itemRef)
  const actorId = input.actorId ?? "agent"
  const kind: AttemptKind | null =
    input.station === undefined ? null : input.station === "analyst" ? "investigate" : "fix"

  let origin: StartOrigin = "agent_start"
  let itemUsed = 0
  let itemLimit: number | null = null
  let fixRefused = false
  let signalClass: SignalClass = "manual"
  if (item !== null && kind !== null) {
    signalClass = await signalClassOf(db, item)
    const held =
      input.externalRef === undefined
        ? undefined
        : (
            await db
              .select({ id: attempts.id })
              .from(attempts)
              .where(and(eq(attempts.itemId, item.id), eq(attempts.externalRef, input.externalRef)))
              .limit(1)
          )[0]
    const [running] = await db
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(eq(attempts.itemId, item.id), eq(attempts.kind, kind), eq(attempts.status, "running")),
      )
      .limit(1)
    if (held !== undefined || running !== undefined) {
      origin = "agent_continue"
    } else {
      if (kind === "fix") {
        itemUsed = (await loadFacts(db as Tx, item, now)).attemptsUsed
        fixRefused = await fixNeedsFounder(db, item.id)
      }
      itemLimit = item.attemptLimit
    }
  }

  const who = { origin, actorId, subject: item?.id, now }
  const refuse = async (reason: RefusalReason, message: string): Promise<AttemptCheck> => {
    await appendAudit(db, refusal(reason, message, who).audit)
    return { allowed: false, reason, message, attemptLimit: null }
  }

  let policy: PolicyConfig
  try {
    policy = (await readPolicy(db)).policy
  } catch (error) {
    if (error instanceof PolicyUnreadable) {
      return refuse("policy_unreadable", `${error.message}; no agent starts until it reads again`)
    }
    throw error
  }
  const pause = await readPause(db)
  const facts: StartFacts = {
    origin,
    signalClass,
    paused: pause.paused,
    attemptsToday: await attemptsOnDay(db, now),
    itemAttemptsUsed: itemUsed,
    itemAttemptLimit: itemLimit,
    headroomPercent: null,
  }
  if (facts.paused) {
    const v = evaluateStart(facts, policy, decisions, null)
    if (!v.allowed) return refuse(v.reason, v.message)
  }
  if (fixRefused && origin === "agent_start") {
    return refuse(
      "fix_needs_founder",
      "A founder has to ask for the fix: the policy and the agent do not start one on their own",
    )
  }
  const verdict = evaluateStart(
    facts,
    item === null ? policy : await policyForItem(db, policy, item),
    decisions,
    null,
  )
  if (!verdict.allowed) return refuse(verdict.reason, verdict.message)
  return { allowed: true, reason: null, message: null, attemptLimit: verdict.attemptLimit }
}

// ---------------------------------------------------------------------------------------------
// The setup path guard (advisory: `files` is what the model reported).
// ---------------------------------------------------------------------------------------------

/**
 * A readiness setup item records no workflow and no file that holds secrets. The paths are
 * model-reported, so this is a first line only; the enforcing layer is the agent's push check. Call
 * it in the door's transaction after the item lock; throws `GuardRefusal` `setup_path`.
 */
export async function guardSetupPaths(
  tx: Tx,
  input: {
    item: Pick<WorkItemRow, "id" | "source">
    files: readonly string[] | undefined
    actorId: string
    now: Date
  },
): Promise<void> {
  const { files } = input
  if (files === undefined || files.length === 0) return
  if ((await signalClassOf(tx, input.item)) !== "readiness_setup") return
  const message = setupPathRefusal([...files])
  if (message !== null) {
    throw new GuardRefusal("setup_path", message, {
      actorType: "agent",
      actorId: input.actorId,
      subject: input.item.id,
      now: input.now,
    })
  }
}

// ---------------------------------------------------------------------------------------------
// The merge verdict.
// ---------------------------------------------------------------------------------------------

export interface MergeVerdictView {
  verdict: MergeVerdict
  signalClass: SignalClass
  /** True only when hq holds a complete, cleanly spelled file list for the reviewed head. */
  pathsKnown: boolean
}

const UNREADABLE_VERDICT: MergeVerdict = {
  requires: "founder",
  tier: "tier1",
  reasons: ["policy_unreadable"],
}

/**
 * hq's own verdict for an item's pull request, from rows the agent wrote: never `policy`
 * (`factsFrom: "hq_rows"`). A file list counts only when the pull request's `files` count equals the
 * newest fix attempt's list and that attempt's reviewed head is the pull request's head; otherwise the
 * paths are null and the verdict is Tier 1. An unreadable stored policy is a founder verdict with the
 * reason `policy_unreadable`.
 */
async function buildMergeVerdict(
  db: Db,
  item: WorkItemRow,
  decisions: FounderDecisions,
  now: Date,
): Promise<MergeVerdictView> {
  const signalClass = await signalClassOf(db, item)
  let policy: PolicyConfig
  try {
    policy = (await readPolicy(db)).policy
  } catch (error) {
    if (error instanceof PolicyUnreadable) {
      return { verdict: UNREADABLE_VERDICT, signalClass, pathsKnown: false }
    }
    throw error
  }
  const pause = await readPause(db)
  const pr = await currentPullRequest(db as Tx, item)
  const [fix] = await db
    .select()
    .from(attempts)
    .where(
      and(eq(attempts.itemId, item.id), eq(attempts.cycle, item.cycle), eq(attempts.kind, "fix")),
    )
    .orderBy(desc(attempts.number))
    .limit(1)

  const completeFor = (): string[] | null => {
    if (!pr || !fix || pr.files === null) return null
    if (fix.reviewedHeadSha === null || fix.reviewedHeadSha !== pr.headSha) return null
    return fix.files.length === pr.files ? [...fix.files] : null
  }
  const paths = completeFor()
  const fileCount = pr?.files ?? null
  const checks = pr?.checks ?? []
  const facts: MergeFacts = {
    signalClass,
    paused: pause.paused,
    factsFrom: "hq_rows",
    paths,
    fileCount,
    reviewedHeadSha: fix?.reviewedHeadSha ?? null,
    headSha: pr?.headSha ?? "",
    ciAllPassed: checks.length > 0 && checks.every((c) => c.state === "passed"),
    reviewerVerdict: fix?.reviewerVerdict ?? null,
    diffLines:
      pr && pr.additions !== null && pr.deletions !== null ? pr.additions + pr.deletions : null,
  }
  const unlocks = await loadUnlocks(db, decisions, now, item.repo)
  return {
    verdict: evaluateMerge(facts, policy, decisions, unlocks),
    signalClass,
    pathsKnown: filesKnown({ paths, fileCount }),
  }
}

/**
 * `get_merge_verdict`'s data function: evaluates and writes nothing. `decisions` is what the founders
 * decided (the operation passes the committed constant).
 */
export async function mergeVerdictOf(
  db: Database,
  input: { itemId: string; decisions: FounderDecisions; now: Date },
): Promise<MergeVerdictView & { item: WorkItemRow; autoMergeEnabled: boolean }> {
  const item = await resolveItem(db, input.itemId)
  const view = await buildMergeVerdict(db, item, input.decisions, input.now)
  let enabled = false
  try {
    const { policy } = await readPolicy(db)
    enabled = input.decisions.autoMerge.allowed === true && policy.flags.autoMergeByPolicy === true
  } catch (error) {
    if (!(error instanceof PolicyUnreadable)) throw error
  }
  return { ...view, item, autoMergeEnabled: enabled }
}

/**
 * The merge guard, in the transaction that asks a founder for an approval: the shared pause lock, then
 * hq's verdict from its own rows. Every verdict from hq's rows is `founder`; the approval a founder
 * gives is the merge decision, and this only records what the gate found. The caller holds the item's
 * lock.
 */
export async function guardMergeApproval(
  tx: Tx,
  input: { itemId: string; now: Date; decisions?: FounderDecisions },
): Promise<MergeVerdict> {
  await lockPauseShared(tx)
  const [row] = await tx.select().from(workItems).where(eq(workItems.id, input.itemId))
  if (!row) throw new AppError("NOT_FOUND", "Work item not found")
  const view = await buildMergeVerdict(
    tx,
    toWorkItemRow(row),
    input.decisions ?? NO_DECISIONS,
    input.now,
  )
  return view.verdict
}

/**
 * Write the `merge_gate` audit row of a new approval request: one per (pull request, head sha), in the
 * caller's transaction, so it stands or falls with the request.
 */
export async function recordMergeGate(
  tx: Tx,
  input: {
    itemId: string
    pullRequestId: string
    headSha: string
    verdict: MergeVerdict
    now: Date
  },
): Promise<void> {
  const [seen] = await tx
    .select({ seq: policyAudit.seq })
    .from(policyAudit)
    .where(
      and(
        eq(policyAudit.kind, "merge_gate" satisfies PolicyAuditKind),
        eq(policyAudit.subject, input.itemId),
        sql`${policyAudit.detail}->>'pullRequestId' = ${input.pullRequestId}`,
        sql`${policyAudit.detail}->>'headSha' = ${input.headSha}`,
      ),
    )
    .limit(1)
  if (seen) return
  await insertAuditRow(tx, {
    kind: "merge_gate",
    actorType: "system",
    actorId: "hq",
    subject: input.itemId,
    message: `A founder decides this merge (${input.verdict.tier})`,
    detail: {
      pullRequestId: input.pullRequestId,
      headSha: input.headSha,
      requires: input.verdict.requires,
      tier: input.verdict.tier,
      reasons: input.verdict.reasons,
    },
    now: input.now,
  })
}
