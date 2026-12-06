// The SDLC facts loader and `getSdlc`: the rows of Phase 4 (work items, events, attempts, the spend
// ledger) and Phase 5 (`auto_merge_decided` audit rows, the stored policy) read into the one
// `SdlcFacts` value `metrics/` computes from. Every query behind `get_sdlc` lives here; the
// operation holds none. Read-only: a read opens a repeatable-read, read-only transaction, so the
// current period, the previous one and the policy are one snapshot.
//
// What each fact is read from (and what is deliberately not):
//   - events: `work_item_events`, the item's FULL history up to `to` (a first merge is the first
//     ever, so a period reads history from before its own `from`; an event at or after `to` is
//     not read, so a past period is computed from what existed then). A `window_closed` event's
//     status is in `detail.status` (`reason` is null in the row): it becomes the fact's `reason`.
//     An `attempt_requested` event written by the policy's dispatch (a `founder` actor named
//     `policy:<version>`) is a `system` event, not a person's touch; no other kind is remapped.
//   - attempts: cost is the sum of the attempt's run's spend rows (`runCostsByRun`), never derived
//     from a run's end fields (a box run reports none); an attempt with no run, or a run with no
//     ledger row, has no cost (null, not 0). Investigate attempts carry no run. Only ledger rows
//     created before `to` count, so a past period's cost is the cost known then.
//   - `mergedByPolicy`: only a Phase 5 `auto_merge_decided` audit row whose `subject` is the item
//     id and written before `to` makes it true. No such row exists while auto-merge is undecided.
//   - `createdAt` is the item's own, the anchor of signal-to-merged.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, asc, eq, gte, inArray, lt, or } from "drizzle-orm"

import { policyAudit, workItemEvents, workItems, attempts } from "../db/schema"
import { computeSdlc } from "../metrics/compute"
import type { SdlcRange } from "../metrics/constants"
import { rangeBounds } from "../metrics/range"
import type { GoalView, SdlcFacts, SdlcView } from "../metrics/types"
import { guardrailsOf } from "../policy/guardrails"
import { CONNECTED_SIGNAL_SOURCES } from "../work/machine"
import { WINDOW_STATUSES } from "../work/types"
import { POLICY_REQUESTER_PREFIX } from "./attempts"
import { type GoalRow, listGoals } from "./goals"
import { readPolicy } from "./policy"
import { runCostsByRun } from "./work-board"
import type { Tx } from "./work-items"

/**
 * More items than this in ONE period is refused (the current and the previous period each have the
 * cap): the facts are read into memory. It bounds the items, not each item's event history or its
 * attempts, which are read in full up to `to`.
 */
export const FACTS_ITEM_CAP = 2000

const READ_ONLY = { isolationLevel: "repeatable read", accessMode: "read only" } as const

type Reader = Database | Tx
interface Window {
  from: Date
  to: Date
}

/** The statuses a window closes with: Phase 4's, minus `running`. */
const CLOSED_WINDOW_STATUSES: readonly string[] = WINDOW_STATUSES.filter((x) => x !== "running")

/** A goal row as the shape `list_goals` serves (dates as ISO text). */
function goalViewOf(g: GoalRow): GoalView {
  return {
    id: g.id,
    name: g.name,
    metric: {
      label: g.metric.label,
      unit: g.metric.unit,
      baseline: g.metric.baseline,
      target: g.metric.target,
      source: g.metric.source,
      current: g.metric.current,
      currentAt: g.metric.currentAt?.toISOString() ?? null,
    },
    state: g.state,
    progressPct: g.progressPct,
    specs: g.specs,
    items: g.items,
    createdAt: g.createdAt.toISOString(),
    updatedAt: g.updatedAt.toISOString(),
  }
}

const windowStatus = (detail: Record<string, unknown> | null): string | null => {
  const status = detail?.status
  return typeof status === "string" && CLOSED_WINDOW_STATUSES.includes(status) ? status : null
}

/**
 * The facts of one period, without goals: the items created in `[from, to)` or with an event in it,
 * their full event history before `to`, their attempts with cost, and which were merged by policy.
 */
async function loadFacts(reader: Reader, w: Window): Promise<Omit<SdlcFacts, "goals">> {
  const itemRows = await reader
    .select({
      id: workItems.id,
      number: workItems.number,
      source: workItems.source,
      createdAt: workItems.createdAt,
    })
    .from(workItems)
    .where(
      and(
        lt(workItems.createdAt, w.to),
        or(
          gte(workItems.createdAt, w.from),
          inArray(
            workItems.id,
            reader
              .select({ id: workItemEvents.itemId })
              .from(workItemEvents)
              .where(and(gte(workItemEvents.at, w.from), lt(workItemEvents.at, w.to))),
          ),
        ),
      ),
    )
    .orderBy(asc(workItems.number))
    .limit(FACTS_ITEM_CAP + 1)
  if (itemRows.length > FACTS_ITEM_CAP) {
    throw new AppError("BAD_REQUEST", "too many items for this range", {
      hint: "Choose a shorter range.",
    })
  }
  const connected = { sources: [...CONNECTED_SIGNAL_SOURCES], deploys: false }
  if (itemRows.length === 0) return { items: [], events: [], attempts: [], connected }
  const ids = itemRows.map((i) => i.id)

  const [eventRows, attemptRows, policyMerged] = await Promise.all([
    reader
      .select()
      .from(workItemEvents)
      .where(and(inArray(workItemEvents.itemId, ids), lt(workItemEvents.at, w.to)))
      .orderBy(asc(workItemEvents.at), asc(workItemEvents.id)),
    reader
      .select()
      .from(attempts)
      .where(and(inArray(attempts.itemId, ids), lt(attempts.createdAt, w.to)))
      .orderBy(asc(attempts.itemId), asc(attempts.number)),
    reader
      .selectDistinct({ subject: policyAudit.subject })
      .from(policyAudit)
      .where(
        and(
          eq(policyAudit.kind, "auto_merge_decided"),
          inArray(policyAudit.subject, ids),
          lt(policyAudit.at, w.to),
        ),
      ),
  ])
  const mergedByPolicy = new Set(policyMerged.map((r) => r.subject))

  const runIds = [...new Set(attemptRows.flatMap((a) => (a.runId ? [a.runId] : [])))]
  const costOf = await runCostsByRun(reader, runIds, w.to)

  return {
    items: itemRows.map((i) => ({
      id: i.id,
      number: i.number,
      source: i.source,
      createdAt: i.createdAt,
      mergedByPolicy: mergedByPolicy.has(i.id),
    })),
    events: eventRows.map((e) => ({
      itemId: e.itemId,
      at: e.at,
      kind: e.kind,
      fromState: e.fromState,
      toState: e.toState,
      // The policy's own dispatch writes `attempt_requested` as a founder named `policy:<version>`
      // (data/attempts.ts): not a person. Another kind of event keeps its stored actor.
      actor:
        e.kind === "attempt_requested" &&
        e.actorType === "founder" &&
        e.actorId.startsWith(POLICY_REQUESTER_PREFIX)
          ? ("system" as const)
          : e.actorType,
      reason: e.kind === "window_closed" ? windowStatus(e.detail) : e.reason,
    })),
    attempts: attemptRows.map((a) => {
      const cost = a.runId ? costOf.get(a.runId) : undefined
      return {
        id: a.id,
        itemId: a.itemId,
        kind: a.kind,
        result: a.result,
        number: a.number,
        startedAt: a.startedAt,
        finishedAt: a.finishedAt,
        reviewerVerdict: a.reviewerVerdict,
        costUnits: cost?.units ?? null,
        costEstimated: cost?.estimated ?? false,
      }
    }),
    connected,
  }
}

/** The active goals, as the facts carry them. */
async function loadGoals(db: Database): Promise<GoalView[]> {
  return (await listGoals(db, { state: "active" })).map(goalViewOf)
}

/**
 * The facts of `[from, to)`: the items created in it or with an event in it (at most
 * `FACTS_ITEM_CAP`: more is BAD_REQUEST), their event history up to `to`, their attempts with the
 * cost of each attempt's run, which of them were merged by policy, and the active goals.
 */
export async function loadSdlcFacts(db: Database, w: Window): Promise<SdlcFacts> {
  const facts = await db.transaction((tx) => loadFacts(tx, w), READ_ONLY)
  // Goals are read outside the snapshot, as in `getSdlc`.
  return { ...facts, goals: await loadGoals(db) }
}

/**
 * The SDLC view of a range: the facts of the current period and of the previous one (the same
 * number of whole buckets before it, with the full history of its items), with the guardrails of
 * the stored policy. Throws `PolicyUnreadable` when the stored policy does not read.
 */
export async function getSdlc(
  db: Database,
  input: { range: SdlcRange; now: Date },
): Promise<SdlcView> {
  const bounds = rangeBounds(input.range, input.now)
  const { current, previous, policy } = await db.transaction(async (tx) => {
    const policy = await readPolicy(tx)
    const current = await loadFacts(tx, { from: bounds.from, to: bounds.to })
    const previous = await loadFacts(tx, { from: bounds.prevFrom, to: bounds.prevTo })
    return { current, previous, policy }
  }, READ_ONLY)
  // Goals are read outside the snapshot (`listGoals` takes a Database, not a transaction): a goal
  // edited meanwhile may show its newer value, which no metric depends on.
  const goals = await loadGoals(db)
  return computeSdlc(
    { ...current, goals },
    {
      range: input.range,
      now: input.now,
      guardrails: guardrailsOf(policy.policy),
      prevFacts: { ...previous, goals: [] },
    },
  )
}
