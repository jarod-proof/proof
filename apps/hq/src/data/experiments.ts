// Experiments: a founder starts one (a policy change from/to with a hypothesis, a measure and
// guardrails), keeps one or reverts it. Only a founder does any of it: the policy version an
// experiment makes is the founder's own save, and the experiment row commits in the SAME
// transaction as that version, so there is never a policy change without its trial row and never a
// row without its change. The sweep (Task 10) evaluates and reverts; it is not here.
//
// Locks, always taken in this order and always before Phase 5's policy lock (savePolicy takes that
// one itself): `hq.experiment_start` (a start) or `hq.experiment:<id>` (a decision, and the sweep),
// then the policy lock. Founder decisions arrive as a parameter, never imported (nothing under
// data/ names the constant; operations/tuning.ts passes it).
//
// A refusal: `savePolicy({ tx })` throws `PolicyRefused` before any write, so this file catches it
// around its WHOLE transaction (the rollback has happened) and calls Phase 5's
// `auditPolicyRefusal` as the founder, which writes one `policy_refused` row and throws
// BAD_REQUEST with Phase 5's message and hint. `withRefusalAudit` is the attempt doors' path and is
// not used here.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, desc, eq, inArray, sql } from "drizzle-orm"

import { experimentEvents, experiments, tuningProposals } from "../db/schema"
import { computeMetricValues } from "../metrics/compute"
import {
  GUARDRAIL_MIN_SAMPLE,
  METRIC_IDS,
  METRIC_DIRECTION,
  METRIC_LABELS,
  METRIC_UNITS,
  type MetricId,
} from "../metrics/constants"
import { LEVELS } from "../policy/constants"
import {
  type GuardrailConfig,
  type GuardrailId,
  GUARDRAIL_IDS,
  guardrailsOf,
} from "../policy/guardrails"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { valuesEqual } from "../policy/widening"
import {
  LADDER_CLASSES,
  LIVE_EXPERIMENT_STATUSES,
  MAX_OPEN_EXPERIMENTS,
  WIDENING_TTL_DAYS,
  type ExperimentDecision,
  type ExperimentStatus,
  type LadderClass,
} from "../tuning/constants"
import { evaluateExperiment } from "../tuning/evaluate"
import { isCandidatePath, isExperimentPath, isWidening } from "../tuning/paths"
import type { EvalResult, PolicyEnforcement, TuningChange } from "../tuning/types"
import { PolicyRefused, policyValueAt, readPolicy, savePolicy } from "./policy"
import { auditPolicyRefusal } from "./policy-audit"
import { loadSdlcFacts } from "./sdlc"
import type { Tx } from "./work-items"

type Reader = Database | Tx

/**
 * Task 0's `SYSTEM_ACTOR_DECISION`: `allow` (the founders' default) lets the sweep restore a widening
 * trial that no founder kept, so a widening experiment may start; `no` would make every widening
 * draft BAD_REQUEST. A data function reads it as its default; no operation input carries it.
 */
export const SYSTEM_ACTOR_DECISION: "allow" | "no" = "allow"

export const TITLE_MAX = 120
export const HYPOTHESIS_MAX = 500
export const NOTE_MAX = 300
export const MAX_CHANGES = 3
export const WINDOW_MAX = { items: 100, days: 30 } as const
/** The span before a start whose metrics are the baseline. */
export const BASELINE_DAYS = 30

const DAY_MS = 86_400_000
const PROPOSAL_ID_MAX = 100

export interface ExperimentDraft {
  title: string
  hypothesis: string
  /** The leaves to change: the data layer reads each `before` from the stored policy. */
  changes: { path: string; after: unknown }[]
  primaryMetric: MetricId
  /** The limit is the policy's own when absent; an explicit one may be tighter, never looser. */
  guardrails: { id: GuardrailId; limit?: number }[]
  window: { kind: "items" | "days"; n: number }
  /** Default true: a clean, non-widening experiment is kept by the sweep. */
  autoKeep?: boolean
}

/** A leaf value as text: a level as is, a number as JSON. */
const show = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v))

const bad = (message: string, hint?: string) => new AppError("BAD_REQUEST", message, { hint })

/** The advisory lock key of one experiment (the race tests name it to watch who holds it). */
export const experimentLockKey = (experimentId: string) => `hq.experiment:${experimentId}`

/** The lock a decision on one experiment (and the sweep over it) takes, before the policy lock. */
export async function lockExperiment(tx: Reader, experimentId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${experimentLockKey(experimentId)}))`)
}

/**
 * The lock a decision on one tuning proposal takes (a start, a promotion or a decline). Lock order,
 * always: `hq.experiment_start` or `hq.experiment:<id>`, then this, then the policy lock.
 */
export async function lockProposal(tx: Reader, proposalId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`hq.tuning_proposal:${proposalId}`}))`,
  )
}

const STALE_PROPOSAL = "The policy changed since this was proposed"

/**
 * A start that carries out a tuning proposal is checked HERE, under the proposal lock and against
 * the policy read under it: the proposal exists, is a pending experiment proposal, every stored
 * `before` is still the policy's value (else an approved "3 to 2" would run as "1 to 2", a
 * widening), and the draft changes exactly the proposal's paths to its values.
 */
async function checkProposal(
  tx: Reader,
  proposalId: string,
  policy: PolicyConfig,
  changes: { path: string; after: unknown }[],
) {
  const [p] = await tx.select().from(tuningProposals).where(eq(tuningProposals.id, proposalId))
  if (!p) throw new AppError("NOT_FOUND", "There is no such proposal")
  if (p.status !== "pending") {
    throw new AppError("CONFLICT", `This proposal is already ${p.status}`)
  }
  if (p.kind !== "experiment") {
    throw bad("Only an experiment proposal is started: a promotion is promoted")
  }
  for (const c of p.changes) {
    if (!valuesEqual(readLeaf(policy, c.path), c.before)) {
      throw new AppError("CONFLICT", STALE_PROPOSAL, {
        hint: "Decline it: the tuner proposes again from the current policy when its rules still hold.",
      })
    }
  }
  const same =
    changes.length === p.changes.length &&
    changes.every((d) => p.changes.some((c) => c.path === d.path && valuesEqual(c.after, d.after)))
  if (!same) throw bad("The experiment does not carry out that proposal")
  return p
}

export const lockStart = (tx: Reader) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq.experiment_start'))`)

// ---- the policy as a tree of leaves ------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function readLeaf(config: unknown, path: string): unknown {
  let at: unknown = config
  for (const key of path.split(".")) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return at
}

/** True when the leaf exists and was replaced; the config is changed in place. */
function writeLeaf(config: PolicyConfig, path: string, value: unknown): boolean {
  const keys = path.split(".")
  const last = keys.pop()
  let at: unknown = config
  for (const key of keys) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return false
    at = at[key]
  }
  if (last === undefined || !isObject(at) || !Object.hasOwn(at, last)) return false
  at[last] = value
  return true
}

// ---- checking a draft --------------------------------------------------------------------------

interface CheckedDraft {
  title: string
  hypothesis: string
  changes: { path: string; after: number | string }[]
  primaryMetric: MetricId
  guardrails: { id: GuardrailId; limit?: number }[]
  window: { kind: "items" | "days"; n: number }
  autoKeep: boolean
}

/** Everything a draft can be refused for without reading the policy. The schema checks it too. */
function checkDraft(
  draft: ExperimentDraft,
  ctx: { enforcement: PolicyEnforcement; decisions: FounderDecisions },
): CheckedDraft {
  const title = typeof draft.title === "string" ? draft.title.trim() : ""
  if (title.length < 1 || title.length > TITLE_MAX) {
    throw bad(`A title is 1 to ${TITLE_MAX} characters`)
  }
  const hypothesis = typeof draft.hypothesis === "string" ? draft.hypothesis.trim() : ""
  if (hypothesis.length < 1 || hypothesis.length > HYPOTHESIS_MAX) {
    throw bad(`A hypothesis is 1 to ${HYPOTHESIS_MAX} characters`)
  }
  if (!METRIC_IDS.includes(draft.primaryMetric)) throw bad("That is not a metric")
  if (draft.primaryMetric === "deployFrequency") {
    throw bad("Deploy frequency is not connected, so no experiment can be judged by it")
  }

  const changes = draft.changes
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_CHANGES) {
    throw bad(`An experiment changes 1 to ${MAX_CHANGES} settings`)
  }
  const paths = new Set<string>()
  for (const c of changes) {
    if (typeof c?.path !== "string") throw bad("Every change names a path")
    if (paths.has(c.path)) throw bad(`${c.path} is named twice`)
    paths.add(c.path)
    if (!isExperimentPath(c.path, ctx)) {
      // A candidate that nothing enforces says so; anything else is not a setting to tune at all.
      if (isCandidatePath(c.path)) {
        throw bad(
          `${c.path}: nothing enforces this setting`,
          "Only a setting that is enforced can be tried.",
        )
      }
      throw bad(`${c.path} is not a setting an experiment may change`)
    }
    if (c.path.startsWith("autonomy.")) {
      if (!LEVELS.some((l) => l === c.after))
        throw bad(`${c.path} takes observe, open_pr or auto_merge`)
    } else if (!Number.isInteger(c.after)) {
      throw bad(`${c.path} takes a whole number`)
    }
  }

  const guardrails = draft.guardrails
  if (
    !Array.isArray(guardrails) ||
    guardrails.length < 1 ||
    guardrails.length > GUARDRAIL_IDS.length
  ) {
    throw bad(`An experiment holds 1 to ${GUARDRAIL_IDS.length} guardrails`)
  }
  const ids = new Set<string>()
  for (const g of guardrails) {
    if (!GUARDRAIL_IDS.includes(g?.id)) throw bad("That is not a guardrail")
    if (ids.has(g.id)) throw bad(`${g.id} is named twice`)
    ids.add(g.id)
    if (
      g.limit !== undefined &&
      !(typeof g.limit === "number" && Number.isFinite(g.limit) && g.limit >= 0)
    ) {
      throw bad(`${g.id}: a limit is a number from 0`)
    }
  }

  const w = draft.window
  if (w?.kind !== "items" && w?.kind !== "days") throw bad("A window counts items or days")
  if (!Number.isInteger(w.n) || w.n < 1 || w.n > WINDOW_MAX[w.kind]) {
    throw bad(`A window of ${w.kind} is 1 to ${WINDOW_MAX[w.kind]}`)
  }
  if (draft.autoKeep !== undefined && typeof draft.autoKeep !== "boolean") {
    throw bad("autoKeep is true or false")
  }

  return {
    title,
    hypothesis,
    changes: changes as CheckedDraft["changes"],
    primaryMetric: draft.primaryMetric,
    guardrails,
    window: { kind: w.kind, n: w.n },
    autoKeep: draft.autoKeep ?? true,
  }
}

/** The class an experiment is measured on: the one all its paths are `autonomy.<class>` of. */
function scopeOf(paths: string[]): LadderClass | null {
  const classes = new Set<string>()
  for (const path of paths) {
    const [head, cls, ...rest] = path.split(".")
    if (head !== "autonomy" || cls === undefined || rest.length > 0) return null
    classes.add(cls)
  }
  const only = classes.size === 1 ? [...classes][0] : undefined
  return LADDER_CLASSES.find((c) => c === only) ?? null
}

// ---- the baseline ------------------------------------------------------------------------------

type MetricRecord = ReturnType<typeof computeMetricValues>

export type Baseline = {
  from: string
  to: string
  scopeClass: LadderClass | null
  metrics: MetricRecord
}

/** Every metric over the 30 days before `now`, over the scoped class's items or all of them. */
async function baselineOf(
  db: Database,
  scopeClass: LadderClass | null,
  now: Date,
): Promise<Baseline> {
  const window = { from: new Date(now.getTime() - BASELINE_DAYS * DAY_MS), to: now }
  const facts = await loadSdlcFacts(db, window)
  const metrics = computeMetricValues(
    facts,
    window,
    scopeClass ? { signalClass: scopeClass } : undefined,
  )
  return { from: window.from.toISOString(), to: window.to.toISOString(), scopeClass, metrics }
}

// ---- start -------------------------------------------------------------------------------------

export async function startExperiment(
  db: Database,
  input: {
    founderId: string
    draft: ExperimentDraft
    proposalId?: string
    now: Date
    decisions: FounderDecisions
    enforcement: PolicyEnforcement
    /** Task 0's SYSTEM_ACTOR_DECISION; the default is the constant. No operation passes it. */
    systemActor?: "allow" | "no"
  },
): Promise<{ experimentId: string; number: number; policyVersion: number; widening: boolean }> {
  const { founderId, now, decisions, enforcement } = input
  const systemActor = input.systemActor ?? SYSTEM_ACTOR_DECISION
  if (input.proposalId !== undefined && input.proposalId.length > PROPOSAL_ID_MAX) {
    throw bad("That is not a proposal id")
  }
  const draft = checkDraft(input.draft, { enforcement, decisions })
  const scopeClass = scopeOf(draft.changes.map((c) => c.path))
  // Read before the transaction: it opens its own, and the baseline is the 30 days before `now`.
  const baseline = await baselineOf(db, scopeClass, now)

  try {
    return await db.transaction(async (tx) => {
      await lockStart(tx)
      // The proposal lock comes after the start lock and before the policy lock `savePolicy` takes.
      if (input.proposalId !== undefined) await lockProposal(tx, input.proposalId)
      const stored = await readPolicy(tx) // PolicyUnreadable: the caller says so, nothing is written
      if (input.proposalId !== undefined) {
        await checkProposal(tx, input.proposalId, stored.policy, draft.changes)
      }

      const live = await tx
        .select({ id: experiments.id, changes: experiments.changes, number: experiments.number })
        .from(experiments)
        .where(inArray(experiments.status, [...LIVE_EXPERIMENT_STATUSES]))
      for (const held of live) {
        const clash = held.changes.find((c) => draft.changes.some((d) => d.path === c.path))
        if (clash) {
          throw new AppError("CONFLICT", `${clash.path} is held by experiment #${held.number}`, {
            hint: "Keep or revert that experiment first, so a widened value is never another one's starting point.",
          })
        }
      }
      if (live.length >= MAX_OPEN_EXPERIMENTS) {
        throw new AppError("CONFLICT", `${MAX_OPEN_EXPERIMENTS} experiments are already open`, {
          hint: "Keep or revert one first.",
        })
      }

      const changes: TuningChange[] = draft.changes.map((c) => ({
        path: c.path,
        before: readLeaf(stored.policy, c.path),
        after: c.after,
      }))
      for (const c of changes) {
        if (valuesEqual(c.before, c.after)) {
          throw bad(
            `${c.path} is already ${show(c.before)}: every path of an experiment must change`,
          )
        }
      }
      const widening = isWidening(changes)
      if (widening && systemActor === "no") {
        throw bad(
          "A widening experiment cannot start: nothing could end it without a founder",
          "Try a narrowing change.",
        )
      }

      const configured = guardrailsOf(stored.policy)
      const guardrails = draft.guardrails.map((g) => {
        const cfg: GuardrailConfig = configured[g.id]
        const limit = g.limit ?? cfg.limit
        const looser = cfg.direction === "max" ? limit > cfg.limit : limit < cfg.limit
        if (looser) {
          throw bad(
            `${g.id}: a limit of ${limit} is looser than the policy's ${cfg.limit}`,
            "An experiment's guardrail may only be as tight or tighter.",
          )
        }
        return { id: g.id, limit }
      })

      const baseVersion = stored.version
      const appliedVersion = Math.max(baseVersion + 1, 1)
      const experimentId = crypto.randomUUID()
      const [row] = await tx
        .insert(experiments)
        .values({
          id: experimentId,
          title: draft.title,
          hypothesis: draft.hypothesis,
          status: "running",
          scopeClass,
          changes,
          primaryMetric: draft.primaryMetric,
          primaryDirection: METRIC_DIRECTION[draft.primaryMetric],
          guardrails,
          windowKind: draft.window.kind,
          windowN: draft.window.n,
          autoKeep: draft.autoKeep,
          widening,
          baseVersion,
          appliedVersion,
          baseline,
          proposalId: input.proposalId ?? null,
          startedBy: founderId,
          startedAt: now,
          createdAt: now,
        })
        .returning({ number: experiments.number })
      if (!row) throw new Error("startExperiment: no row")

      // The founder's own save, in this transaction: a refusal throws PolicyRefused before any write.
      const next = structuredClone(stored.policy)
      // Every candidate path is a required leaf of a readable policy; the read-back below is the one
      // check that what was saved is what the row says.
      for (const c of changes) writeLeaf(next, c.path, c.after)
      const saved = await savePolicy(db, {
        baseVersion,
        policy: next,
        note: `Experiment #${row.number}: ${draft.title}`,
        founderId,
        decisions,
        now,
        tx,
      })
      // What the row says is what the policy now holds (a later restore checks exactly this).
      // The version check cannot fail while the policy lock holds: savePolicy reads the same newest
      // version under it and throws STALE first when baseVersion is not that version. It stays as the
      // guard that the number stored in the row is the number the policy was saved at.
      if (saved.version !== appliedVersion) {
        throw new AppError("INTERNAL", "The experiment's policy version is not the one expected")
      }
      for (const c of changes) {
        if (!valuesEqual(await policyValueAt(tx, saved.version, c.path), c.after)) {
          throw new AppError("INTERNAL", `${c.path} was not saved as the experiment says`)
        }
      }
      // The proposal is accepted in the same commit as the policy version and the experiment row.
      if (input.proposalId !== undefined) {
        await tx
          .update(tuningProposals)
          .set({ status: "accepted", experimentId, decidedBy: founderId, decidedAt: now })
          .where(
            and(eq(tuningProposals.id, input.proposalId), eq(tuningProposals.status, "pending")),
          )
      }
      await tx.insert(experimentEvents).values({
        id: crypto.randomUUID(),
        experimentId,
        at: now,
        kind: "started",
        actorType: "founder",
        actorId: founderId,
        detail: { policyVersion: saved.version, paths: changes.map((c) => c.path), widening },
      })
      return { experimentId, number: row.number, policyVersion: saved.version, widening }
    })
  } catch (error) {
    if (error instanceof PolicyRefused) {
      return auditPolicyRefusal(db, error, { type: "founder", id: founderId }, { now })
    }
    throw error
  }
}

// ---- keep and revert ---------------------------------------------------------------------------

export async function decideExperiment(
  db: Database,
  input: {
    experimentId: string
    decision: "keep" | "revert"
    founderId: string
    note?: string
    now: Date
    decisions: FounderDecisions
  },
): Promise<{ status: ExperimentStatus }> {
  const { experimentId, decision, founderId, now, decisions } = input
  if (decision !== "keep" && decision !== "revert") throw bad("A decision is keep or revert")
  const note = input.note?.trim() || null
  if (note !== null && note.length > NOTE_MAX) throw bad(`A note is at most ${NOTE_MAX} characters`)

  try {
    return await db.transaction(async (tx) => {
      // Before the policy lock, as the sweep does; the status is read AFTER it, so a founder's
      // decision and a sweep never overwrite each other.
      await lockExperiment(tx, experimentId)
      const [exp] = await tx.select().from(experiments).where(eq(experiments.id, experimentId))
      if (!exp) throw new AppError("NOT_FOUND", "There is no such experiment")

      if (decision === "keep") {
        if (exp.status !== "awaiting_founder") {
          throw new AppError(
            "CONFLICT",
            `Experiment #${exp.number} is ${exp.status}: only one waiting for a founder can be kept`,
          )
        }
        await finish(tx, exp.id, {
          status: "kept",
          decision: "kept_founder",
          note,
          founderId,
          now,
          endedVersion: null,
          event: "kept",
          detail: null,
        })
        return { status: "kept" as const }
      }

      if (
        !(["running", "awaiting_founder", "revert_failed"] as const).some((s) => s === exp.status)
      ) {
        throw new AppError(
          "CONFLICT",
          `Experiment #${exp.number} is ${exp.status}: it cannot be reverted`,
        )
      }
      const stored = await readPolicy(tx)
      const next = structuredClone(stored.policy)
      for (const c of exp.changes) {
        if (!writeLeaf(next, c.path, c.before)) throw bad(`${c.path} is not in the stored policy`)
      }
      const differs = exp.changes.some(
        (c) => !valuesEqual(readLeaf(stored.policy, c.path), c.before),
      )
      let endedVersion = stored.version
      if (differs) {
        // Every path back to its `before`, as the founder, validated like any founder save.
        const saved = await savePolicy(db, {
          baseVersion: stored.version,
          policy: next,
          note: `Revert experiment #${exp.number}: ${exp.title}`.slice(0, 300),
          founderId,
          decisions,
          now,
          tx,
        })
        endedVersion = saved.version
      }
      await finish(tx, exp.id, {
        status: "reverted",
        decision: "reverted_founder",
        note,
        founderId,
        now,
        endedVersion,
        event: "reverted",
        detail: { endedVersion, saved: differs },
      })
      return { status: "reverted" as const }
    })
  } catch (error) {
    if (error instanceof PolicyRefused) {
      return auditPolicyRefusal(db, error, { type: "founder", id: founderId }, { now })
    }
    throw error
  }
}

async function finish(
  tx: Tx,
  id: string,
  o: {
    status: ExperimentStatus
    decision: ExperimentDecision
    note: string | null
    founderId: string
    now: Date
    endedVersion: number | null
    event: "kept" | "reverted"
    detail: Record<string, unknown> | null
  },
): Promise<void> {
  await tx
    .update(experiments)
    .set({
      status: o.status,
      decision: o.decision,
      decisionNote: o.note,
      decidedBy: o.founderId,
      decidedAt: o.now,
      endedVersion: o.endedVersion,
    })
    .where(eq(experiments.id, id))
  await tx.insert(experimentEvents).values({
    id: crypto.randomUUID(),
    experimentId: id,
    at: o.now,
    kind: o.event,
    actorType: "founder",
    actorId: o.founderId,
    detail: o.detail,
  })
}

// ---- reading -----------------------------------------------------------------------------------

export interface ExperimentView {
  id: string
  number: number
  title: string
  hypothesis: string
  status: ExperimentStatus
  label: string
  tone: "ok" | "attention" | "bad"
  changeText: string
  scopeText: string
  progress: EvalResult["progress"]
  sofar: string
  guardrails: {
    id: GuardrailId
    text: string
    state: "within" | "watch" | "breached" | "no_data"
  }[]
  widening: boolean
  decision: ExperimentDecision | null
  startedAt: string
  /** True only while the status is `awaiting_founder` (`revert_failed` shows in `status`). */
  awaitingFounder: boolean
  /** For an `awaiting_founder` widening: when the sweep restores it unless a founder kept it. */
  expiresAt: string | null
}

type ExperimentRow = typeof experiments.$inferSelect

const STATUS_LABELS: Record<ExperimentStatus, string> = {
  running: "Running",
  awaiting_founder: "Waiting for a founder",
  kept: "Kept",
  reverted: "Reverted",
  superseded: "Superseded by a founder's edit",
  revert_failed: "Revert failed: a founder has to act",
}
const DECISION_LABELS: Record<ExperimentDecision, string> = {
  kept_auto: "Kept: no worse than before",
  kept_founder: "Kept by a founder",
  reverted_guardrail: "Reverted: a guardrail tripped",
  reverted_regressed: "Reverted: the measure got worse",
  reverted_expired: "Reverted: nobody kept the widening in time",
  reverted_founder: "Reverted by a founder",
  superseded: "Superseded by a founder's edit",
  revert_failed: "Revert failed: a founder has to act",
}
const TONES: Record<ExperimentStatus, ExperimentView["tone"]> = {
  running: "ok",
  kept: "ok",
  awaiting_founder: "attention",
  reverted: "attention",
  superseded: "attention",
  revert_failed: "bad",
}

const unitSuffix = (id: GuardrailId): string => {
  const unit = METRIC_UNITS[id]
  return unit === "percent" ? "%" : unit === "minutes" ? " min" : ""
}

/** What a live experiment has measured so far: every metric over `[startedAt, now)` and the items it concluded. */
export async function measureExperiment(
  db: Database,
  exp: Pick<ExperimentRow, "startedAt" | "scopeClass">,
  now: Date,
): Promise<{ concluded: number; metrics: MetricRecord }> {
  const window = { from: exp.startedAt, to: now }
  const facts = await loadSdlcFacts(db, window)
  const scope = exp.scopeClass ? { signalClass: exp.scopeClass } : undefined
  const inScope = new Set(
    facts.items.filter((i) => (scope ? i.source === scope.signalClass : true)).map((i) => i.id),
  )
  const concluded = new Set<string>()
  for (const e of facts.events) {
    if (e.kind !== "transition" || !inScope.has(e.itemId)) continue
    if (e.at.getTime() < window.from.getTime() || e.at.getTime() >= window.to.getTime()) continue
    if (e.toState === "done" || e.toState === "reopened") concluded.add(e.itemId)
  }
  return { concluded: concluded.size, metrics: computeMetricValues(facts, window, scope) }
}

/** Every experiment, newest first (at most 100), measured now when it is still live. */
export async function listExperimentViews(db: Database, now: Date): Promise<ExperimentView[]> {
  const rows = await db.select().from(experiments).orderBy(desc(experiments.number)).limit(100)
  if (rows.length === 0) return []
  const configured = guardrailsOf((await readPolicy(db)).policy)
  const views: ExperimentView[] = []
  for (const exp of rows) {
    const isLive = LIVE_EXPERIMENT_STATUSES.some((s) => s === exp.status)
    const baseline = exp.baseline as Partial<Baseline>
    const baselineValue = baseline.metrics?.[exp.primaryMetric]
    // A window with more items than the facts allow cannot be measured: that experiment reads "Not
    // measured" (never 0) and the others still list. Anything else is a real failure.
    const measured = isLive
      ? await measureExperiment(db, exp, now).catch((error: unknown) => {
          if (error instanceof AppError && error.code === "BAD_REQUEST") return null
          throw error
        })
      : null
    const evaluation = measured
      ? evaluateExperiment({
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
            baselinePrimary:
              baselineValue?.state === "value" ? (baselineValue.value ?? null) : null,
          },
          measured,
          now,
        })
      : null
    const stored = exp.result as { progress?: EvalResult["progress"]; sofar?: string } | null

    let expiresAt: string | null = null
    if (exp.status === "awaiting_founder" && exp.widening) {
      const waits = (
        await db
          .select({ at: experimentEvents.at, kind: experimentEvents.kind })
          .from(experimentEvents)
          .where(eq(experimentEvents.experimentId, exp.id))
          .orderBy(desc(experimentEvents.at))
      ).find((e) => e.kind === "awaiting_founder")
      if (waits) expiresAt = new Date(waits.at.getTime() + WIDENING_TTL_DAYS * DAY_MS).toISOString()
    }

    views.push({
      id: exp.id,
      number: exp.number,
      title: exp.title,
      hypothesis: exp.hypothesis,
      status: exp.status,
      label: exp.decision ? DECISION_LABELS[exp.decision] : STATUS_LABELS[exp.status],
      tone: TONES[exp.status],
      changeText: exp.changes
        .map((c) => `${c.path} ${show(c.before)} to ${show(c.after)}`)
        .join("; "),
      scopeText: exp.scopeClass ? `Only ${exp.scopeClass} items` : "Every class",
      // A live experiment that could not be measured shows no stale numbers from an earlier look.
      progress: evaluation?.progress ??
        (isLive ? undefined : stored?.progress) ?? {
          done: 0,
          of: exp.windowN,
          pct: 0,
          label: "Not measured",
        },
      sofar: evaluation?.sofar ?? (isLive ? "" : (stored?.sofar ?? "")),
      guardrails: exp.guardrails.map((g) => {
        const cfg = configured[g.id]
        const m = measured?.metrics[g.id]
        let state: "within" | "watch" | "breached" | "no_data" = "no_data"
        if (m && m.state === "value" && m.value !== null && (m.n ?? 0) >= GUARDRAIL_MIN_SAMPLE) {
          const ok = cfg.direction === "max" ? m.value < g.limit : m.value > g.limit
          state = ok ? "within" : cfg.kind === "guardrail" ? "breached" : "watch"
        }
        return {
          id: g.id,
          text: `${METRIC_LABELS[g.id]} ${cfg.direction === "max" ? "under" : "over"} ${g.limit}${unitSuffix(g.id)}`,
          state,
        }
      }),
      widening: exp.widening,
      decision: exp.decision,
      startedAt: exp.startedAt.toISOString(),
      awaitingFounder: exp.status === "awaiting_founder",
      expiresAt,
    })
  }
  return views
}
