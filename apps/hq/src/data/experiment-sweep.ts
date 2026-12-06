// The experiment sweep: what the schedule's key runs. It evaluates every live experiment, oldest
// first, and can only NARROW or RESTORE: it ends a trial by putting the founder's earlier value
// back, never by keeping a widening (only a founder keeps one) and never by saving a value of its
// own. Every policy version it makes is the system form of the policy save, which builds its own
// config, names the experiment and is checked against the stored versions AND the experiment's
// live row (data/policy.ts). Founder decisions arrive as a parameter, never imported.
//
// Each experiment runs in its own transaction under `hq.experiment:<id>` (taken before the policy
// lock, as a founder's decision takes it) and re-reads its status INSIDE that lock, so a founder's
// revert and a sweep never overwrite each other. What needs the database's own transaction
// (measuring the facts) is read BEFORE the lock, because PGlite has one connection.
//
// A refused restore (the stored policy changed, a ceiling was lowered, readiness was lost) is
// caught inside the transaction: the experiment becomes `revert_failed` (it stays live and holds
// its paths, a founder decides), the event commits with it, and only after the commit the refusal
// is audited as the system, whose BAD_REQUEST is expected and swallowed.
import type { Database } from "@proof/db"
import { AppError, reportError } from "@proof/errors"
import { and, asc, desc, eq, inArray } from "drizzle-orm"

import { experimentEvents, experiments } from "../db/schema"
import type { SignalClass } from "../policy/constants"
import { guardrailsOf } from "../policy/guardrails"
import type { FounderDecisions } from "../policy/types"
import { classifyChange } from "../policy/widening"
import {
  DEMOTE,
  ITEMS_WINDOW_MAX_DAYS,
  LIVE_EXPERIMENT_STATUSES,
  WIDENING_TTL_DAYS,
  type ExperimentDecision,
  type ExperimentStatus,
} from "../tuning/constants"
import { evaluateExperiment } from "../tuning/evaluate"
import type { EvalResult } from "../tuning/types"
import {
  lockExperiment,
  lockStart,
  measureExperiment,
  SYSTEM_ACTOR_DECISION,
  type Baseline,
} from "./experiments"
import { ladderFor } from "./ladder"
import { PolicyRefused, policyPathHistory, readPolicy, savePolicy } from "./policy"
import { auditPolicyRefusal } from "./policy-audit"
import type { Tx } from "./work-items"

const SYSTEM = { type: "system", id: "system:tuning" } as const
const DAY_MS = 86_400_000

/** I29's `run_experiment_sweep` output: what this sweep changed (ids; `demoted` holds classes). */
export interface SweepResult {
  /** The live experiments looked at (still live once the lock was held). */
  evaluated: number
  reverted: string[]
  kept: string[]
  awaitingFounder: string[]
  superseded: string[]
  revertFailed: string[]
  demoted: SignalClass[]
}

interface Ctx {
  db: Database
  now: Date
  decisions: FounderDecisions
  systemActor: "allow" | "no"
}

type Row = typeof experiments.$inferSelect
type Done = "none" | "kept" | "reverted" | "awaiting" | "superseded" | "revert_failed"
interface Outcome {
  done: Done
  /** A refused restore: audited AFTER the commit, with the experiment id as its subject. */
  refusal?: PolicyRefused
}

export async function runExperimentSweep(
  db: Database,
  input: {
    now: Date
    decisions: FounderDecisions
    /** Task 0's SYSTEM_ACTOR_DECISION; the default is the constant. No operation passes it. */
    systemActor?: "allow" | "no"
  },
): Promise<SweepResult> {
  const ctx: Ctx = {
    db,
    now: input.now,
    decisions: input.decisions,
    systemActor: input.systemActor ?? SYSTEM_ACTOR_DECISION,
  }
  const result: SweepResult = {
    evaluated: 0,
    reverted: [],
    kept: [],
    awaitingFounder: [],
    superseded: [],
    revertFailed: [],
    demoted: [],
  }

  // Oldest first; the list is read once, so an experiment started during the sweep waits.
  const live = await db
    .select({ id: experiments.id })
    .from(experiments)
    .where(inArray(experiments.status, [...LIVE_EXPERIMENT_STATUSES]))
    .orderBy(asc(experiments.number))
  for (const { id } of live) {
    try {
      await sweepOne(ctx, id, result)
    } catch (error) {
      // One experiment's failure (a facts cap, an unreadable policy) never stops the others.
      reportError(error, { rule: "experiment_sweep", experimentId: id })
    }
  }

  if (ctx.systemActor === "allow") {
    try {
      await demoteClasses(ctx, result)
    } catch (error) {
      reportError(error, { rule: "experiment_sweep_demotion" })
    }
  }
  return result
}

const isLive = (status: ExperimentStatus): boolean =>
  LIVE_EXPERIMENT_STATUSES.some((s) => s === status)

/** Whether a window has run its course by the clock alone (what an unmeasurable experiment has). */
function windowEnded(exp: Row, now: Date): boolean {
  const elapsed = now.getTime() - exp.startedAt.getTime()
  const days = exp.windowKind === "days" ? exp.windowN : ITEMS_WINDOW_MAX_DAYS
  return elapsed >= days * DAY_MS
}

async function sweepOne(ctx: Ctx, id: string, result: SweepResult): Promise<void> {
  const { db, now } = ctx
  const [first] = await db.select().from(experiments).where(eq(experiments.id, id))
  if (!first || !isLive(first.status)) return

  // Measured before the lock and outside any transaction: the facts load opens its own.
  let measured: Awaited<ReturnType<typeof measureExperiment>> | null = null
  let unmeasured = false
  if (first.status === "running") {
    try {
      measured = await measureExperiment(db, first, now)
    } catch (error) {
      // Only the facts cap (a window with more items than can be loaded, BAD_REQUEST) leaves an
      // experiment unmeasurable. Anything else is a fault: it propagates for THIS experiment, which
      // `runExperimentSweep` records as an error for it while it goes on with the others.
      if (!(error instanceof AppError && error.code === "BAD_REQUEST")) throw error
      unmeasured = true
      reportError(error, { rule: "experiment_measure", experimentId: id })
    }
  }

  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    await lockExperiment(tx, id)
    // The status is read again INSIDE the lock: what the first read saw may be a founder's now.
    const [exp] = await tx.select().from(experiments).where(eq(experiments.id, id))
    if (!exp || !isLive(exp.status)) return { done: "none" }
    result.evaluated += 1
    return decide(ctx, tx, exp, { measured, unmeasured })
  })

  switch (outcome.done) {
    case "kept":
      result.kept.push(id)
      break
    case "reverted":
      result.reverted.push(id)
      break
    case "awaiting":
      result.awaitingFounder.push(id)
      break
    case "superseded":
      result.superseded.push(id)
      break
    case "revert_failed":
      result.revertFailed.push(id)
      break
    case "none":
      break
  }
  if (outcome.refusal) await auditRefusal(ctx, outcome.refusal, id)
}

/** The refusal's row, written after the commit; Phase 5's helper always throws, and that is expected. */
async function auditRefusal(ctx: Ctx, refusal: PolicyRefused, subject: string): Promise<void> {
  try {
    await auditPolicyRefusal(ctx.db, refusal, SYSTEM, { now: ctx.now, subject })
  } catch (error) {
    if (!(error instanceof AppError && error.code === "BAD_REQUEST")) {
      reportError(error, { rule: "experiment_sweep_audit", subject })
    }
  }
}

// ---- the decision for one experiment (under its lock) -------------------------------------------

async function decide(
  ctx: Ctx,
  tx: Tx,
  exp: Row,
  m: { measured: Awaited<ReturnType<typeof measureExperiment>> | null; unmeasured: boolean },
): Promise<Outcome> {
  const { now } = ctx

  // (1) superseded: the newest version after the applied one that changed any of its paths is a
  // founder's. A system version (a demotion) never supersedes.
  const histories = await Promise.all(
    exp.changes.map((c) => policyPathHistory(tx, c.path, exp.appliedVersion)),
  )
  const history = histories.map((h) => h.map((v) => v.version))
  const newest = histories.flat().sort((a, b) => b.version - a.version)[0]
  if (newest && !newest.by.startsWith("system:")) {
    // A widening path still at its `after` (no version touched it) goes back; a path a founder
    // changed, and a narrowing one, stays.
    const paths = exp.changes
      .filter((c, i) => classifyChange(c) === "widens" && (history[i] ?? []).length === 0)
      .map((c) => c.path)
    let endedVersion: number | null = null
    if (paths.length > 0 && ctx.systemActor === "allow") {
      const restored = await restore(ctx, tx, exp, paths, "Experiment ended by a founder's edit")
      if (restored.refusal) return failRestore(ctx, tx, exp, restored.refusal)
      endedVersion = restored.version
    }
    await finish(tx, exp, {
      status: "superseded",
      decision: "superseded",
      endedVersion,
      now,
      event: "superseded",
      detail: { by: newest.by, version: newest.version, restored: endedVersion !== null },
    })
    return { done: "superseded" }
  }

  // (2) a revert that failed goes no further: a founder decides.
  if (exp.status === "revert_failed") return { done: "none" }

  // (3) a widening nobody kept within the TTL of its window's end goes back.
  if (exp.status === "awaiting_founder") {
    if (!exp.widening || ctx.systemActor !== "allow") return { done: "none" }
    const anchor = await awaitingSince(tx, exp.id)
    if (anchor === null || now.getTime() - anchor.getTime() < WIDENING_TTL_DAYS * DAY_MS) {
      return { done: "none" }
    }
    return revertAll(ctx, tx, exp, {
      decision: "reverted_expired",
      why: `Nobody kept it within ${WIDENING_TTL_DAYS} days of its window`,
      detail: { reason: "expired", waitingSince: anchor.toISOString() },
    })
  }

  // (4) running
  if (m.unmeasured || !m.measured) {
    // It cannot be judged (its facts are over the cap), and must not stay running for ever: once the
    // window has run out by the clock it waits for a founder. A widening then has the 7 days of any
    // widening that waits; a non-widening one has no expiry, a founder decides.
    if (windowEnded(exp, now)) {
      return hold(tx, exp, now, "It could not be measured when its window ended", null)
    }
    return { done: "none" }
  }
  const stored = await readPolicy(tx)
  const configured = guardrailsOf(stored.policy)
  const baseline = exp.baseline as Partial<Baseline>
  const baselineValue = baseline.metrics?.[exp.primaryMetric]
  const evaluation = evaluateExperiment({
    exp: {
      windowKind: exp.windowKind,
      windowN: exp.windowN,
      startedAt: exp.startedAt,
      primaryMetric: exp.primaryMetric,
      primaryDirection: exp.primaryDirection,
      guardrails: exp.guardrails.map((g) => ({
        id: g.id,
        limit: g.limit,
        direction: configured[g.id].direction,
      })),
      autoKeep: exp.autoKeep,
      widening: exp.widening,
      baselinePrimary: baselineValue?.state === "value" ? (baselineValue.value ?? null) : null,
    },
    measured: m.measured,
    now,
  })

  switch (evaluation.verdict) {
    case "continue":
      await noteProgress(tx, exp, evaluation, now)
      return { done: "none" }
    case "keep":
      // Only a non-widening experiment with autoKeep is ever kept by the sweep. The evaluator says
      // `keep` for no other, so this is a second lock on the door: a founder keeps every widening one.
      if (exp.widening || !exp.autoKeep) return hold(tx, exp, now, evaluation.reason, evaluation)
      await finish(tx, exp, {
        status: "kept",
        decision: "kept_auto",
        endedVersion: null,
        now,
        event: "kept",
        detail: { reason: evaluation.reason, sofar: evaluation.sofar },
      })
      return { done: "kept" }
    case "await_founder":
      return hold(tx, exp, now, evaluation.reason, evaluation)
    case "revert_guardrail":
    case "revert_regressed": {
      const decision: ExperimentDecision =
        evaluation.verdict === "revert_guardrail" ? "reverted_guardrail" : "reverted_regressed"
      if (evaluation.verdict === "revert_guardrail") {
        await tx.insert(experimentEvents).values({
          id: crypto.randomUUID(),
          experimentId: exp.id,
          at: now,
          kind: "guardrail_tripped",
          actorType: "system",
          actorId: SYSTEM.id,
          detail: { tripped: evaluation.tripped, reason: evaluation.reason },
        })
      }
      // With no system actor nothing may revert: a founder reads the reason and decides.
      if (ctx.systemActor !== "allow") return hold(tx, exp, now, evaluation.reason, evaluation)
      return revertAll(ctx, tx, exp, {
        decision,
        why: evaluation.reason,
        detail: { reason: evaluation.reason, tripped: evaluation.tripped },
      })
    }
  }
}

/**
 * Every write to an experiment's row goes through here and only reaches a LIVE one. Under its lock,
 * with the status read again inside it, a row that is already terminal is never what the sweep is
 * deciding on, so this finds one row every time; if it ever does not (a founder's decision that
 * somehow committed in between), it throws, the transaction rolls back with the restoring policy
 * version in it, and the founder's decision stands, instead of being overwritten.
 */
async function updateLive(
  tx: Tx,
  id: string,
  set: Partial<typeof experiments.$inferInsert>,
): Promise<void> {
  const rows = await tx
    .update(experiments)
    .set(set)
    .where(and(eq(experiments.id, id), inArray(experiments.status, [...LIVE_EXPERIMENT_STATUSES])))
    .returning({ id: experiments.id })
  if (rows.length === 0) {
    throw new AppError("CONFLICT", "The experiment is no longer live: nothing was written")
  }
}

const NOTE_MAX = 300
const cap = (text: string) => (text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX - 1)}…` : text)

/** The newest `awaiting_founder` event: the anchor of a widening's end, as `listExperimentViews` reads it. */
async function awaitingSince(tx: Tx, experimentId: string): Promise<Date | null> {
  const [event] = await tx
    .select({ at: experimentEvents.at })
    .from(experimentEvents)
    .where(
      and(
        eq(experimentEvents.experimentId, experimentId),
        eq(experimentEvents.kind, "awaiting_founder"),
      ),
    )
    .orderBy(desc(experimentEvents.at))
    .limit(1)
  return event?.at ?? null
}

/** `awaiting_founder`, with its event at `now` (the anchor of the widening's 7 days). */
async function hold(
  tx: Tx,
  exp: Row,
  now: Date,
  reason: string,
  evaluation: EvalResult | null,
): Promise<Outcome> {
  await updateLive(tx, exp.id, {
    status: "awaiting_founder",
    ...(evaluation
      ? { result: { progress: evaluation.progress, sofar: evaluation.sofar, reason } }
      : {}),
  })
  await tx.insert(experimentEvents).values({
    id: crypto.randomUUID(),
    experimentId: exp.id,
    at: now,
    kind: "awaiting_founder",
    actorType: "system",
    actorId: SYSTEM.id,
    detail: {
      reason,
      ...(evaluation ? { progress: evaluation.progress, tripped: evaluation.tripped } : {}),
    },
  })
  return { done: "awaiting" }
}

/** An `evaluated` event and the stored result, only when what the card says changed. */
async function noteProgress(tx: Tx, exp: Row, e: EvalResult, now: Date): Promise<void> {
  const stored = exp.result as { progress?: { label?: string }; sofar?: string } | null
  if (stored?.progress?.label === e.progress.label && stored.sofar === e.sofar) return
  await updateLive(tx, exp.id, {
    result: { progress: e.progress, sofar: e.sofar, reason: e.reason },
  })
  await tx.insert(experimentEvents).values({
    id: crypto.randomUUID(),
    experimentId: exp.id,
    at: now,
    kind: "evaluated",
    actorType: "system",
    actorId: SYSTEM.id,
    detail: { progress: e.progress, sofar: e.sofar },
  })
}

// ---- restoring ---------------------------------------------------------------------------------

/**
 * The system restore of `paths` to their value before the experiment. A `PolicyRefused` (the
 * versions, the experiment's row or `validatePolicy` say no) is returned, never thrown: it is thrown
 * before any write, so the caller's transaction is still usable and can record `revert_failed`.
 */
async function restore(
  ctx: Ctx,
  tx: Tx,
  exp: Row,
  paths: string[],
  note: string,
): Promise<{ version: number; refusal?: never } | { refusal: PolicyRefused; version?: never }> {
  try {
    const saved = await savePolicy(ctx.db, {
      actor: SYSTEM,
      note: cap(`${note}: experiment #${exp.number} ${exp.title}`),
      decisions: ctx.decisions,
      now: ctx.now,
      tx,
      system: {
        kind: "restore",
        experimentId: exp.id,
        fromVersion: exp.baseVersion,
        appliedVersion: exp.appliedVersion,
        paths,
      },
    })
    return { version: saved.version }
  } catch (error) {
    if (error instanceof PolicyRefused) return { refusal: error }
    throw error
  }
}

/** Every path of the experiment back to its `before`, then the terminal status in the same transaction. */
async function revertAll(
  ctx: Ctx,
  tx: Tx,
  exp: Row,
  o: { decision: ExperimentDecision; why: string; detail: Record<string, unknown> },
): Promise<Outcome> {
  const restored = await restore(
    ctx,
    tx,
    exp,
    exp.changes.map((c) => c.path),
    "Revert",
  )
  if (restored.refusal) return failRestore(ctx, tx, exp, restored.refusal)
  await finish(tx, exp, {
    status: "reverted",
    decision: o.decision,
    endedVersion: restored.version,
    now: ctx.now,
    event: "reverted",
    detail: { ...o.detail, endedVersion: restored.version },
  })
  return { done: "reverted" }
}

/**
 * A restore the policy refused: `revert_failed`, its event, the unchanged policy and a needs-you
 * card commit together, and the audit row follows the commit. An experiment already in that state
 * that is refused again writes nothing.
 */
async function failRestore(ctx: Ctx, tx: Tx, exp: Row, refusal: PolicyRefused): Promise<Outcome> {
  if (exp.status === "revert_failed") return { done: "none" }
  await updateLive(tx, exp.id, { status: "revert_failed", decision: "revert_failed" })
  await tx.insert(experimentEvents).values({
    id: crypto.randomUUID(),
    experimentId: exp.id,
    at: ctx.now,
    kind: "revert_failed",
    actorType: "system",
    actorId: SYSTEM.id,
    detail: {
      reason: refusal.violations[0]?.message ?? refusal.reason ?? "the policy refused the restore",
      violations: refusal.violations.length,
    },
  })
  return { done: "revert_failed", refusal }
}

async function finish(
  tx: Tx,
  exp: Row,
  o: {
    status: ExperimentStatus
    decision: ExperimentDecision
    endedVersion: number | null
    now: Date
    event: "kept" | "reverted" | "superseded"
    detail: Record<string, unknown>
  },
): Promise<void> {
  await updateLive(tx, exp.id, {
    status: o.status,
    decision: o.decision,
    decidedBy: SYSTEM.id,
    decidedAt: o.now,
    endedVersion: o.endedVersion,
  })
  await tx.insert(experimentEvents).values({
    id: crypto.randomUUID(),
    experimentId: exp.id,
    at: o.now,
    kind: o.event,
    actorType: "system",
    actorId: SYSTEM.id,
    detail: o.detail,
  })
}

// ---- demotion ------------------------------------------------------------------------------------

/**
 * A class at auto_merge with two reopens in its newest twenty merges goes back one level (a
 * narrowing, so the system may do it). A class whose `autonomy.<class>` path a live experiment holds
 * is skipped: the path is the experiment's. The check and the save run under `hq.experiment_start`
 * (then the policy lock), so no start can take the path in between.
 */
async function demoteClasses(ctx: Ctx, result: SweepResult): Promise<void> {
  const ladder = await ladderFor(ctx.db, { now: ctx.now, decisions: ctx.decisions })
  for (const entry of ladder) {
    if (entry.level !== "auto_merge" || !entry.demotionDue) continue
    const path = `autonomy.${entry.cls}`
    const outcome = await ctx.db.transaction(
      async (tx): Promise<{ demoted: boolean; refusal?: PolicyRefused }> => {
        await lockStart(tx)
        const held = await tx
          .select({ changes: experiments.changes })
          .from(experiments)
          .where(inArray(experiments.status, [...LIVE_EXPERIMENT_STATUSES]))
        if (held.some((h) => h.changes.some((c) => c.path === path))) return { demoted: false }
        // The stored value, not the ladder's clamped one, is what a narrowing starts from.
        const stored = await readPolicy(tx)
        const before: unknown = stored.policy.autonomy[entry.cls]
        if (before !== "auto_merge") return { demoted: false }
        try {
          await savePolicy(ctx.db, {
            actor: SYSTEM,
            note: `earned autonomy: ${DEMOTE.reopens} reopens in ${DEMOTE.windowItems} items`,
            decisions: ctx.decisions,
            now: ctx.now,
            tx,
            system: { kind: "narrow", changes: [{ path, before, after: "open_pr" }] },
          })
        } catch (error) {
          if (error instanceof PolicyRefused) return { demoted: false, refusal: error }
          throw error
        }
        return { demoted: true }
      },
    )
    if (outcome.demoted) result.demoted.push(entry.cls)
    if (outcome.refusal) await auditRefusal(ctx, outcome.refusal, path)
  }
}
