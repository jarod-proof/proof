// The tuner's proposals and earned autonomy. Two halves with one rule between them:
//  1. `runTuner` (the agent's schedule may call it) only ever INSERTS `pending` proposals: from the
//     deterministic rules over the last week's facts, and from the ladder's eligibility. It never
//     saves a policy, starts an experiment or names a founder, so nothing here can widen anything.
//  2. `decideTuningProposal` is a founder's: it starts an experiment, saves one promotion leaf
//     through Phase 5's validated `savePolicy` as that founder, or declines. A source test pins the
//     split: nothing above the marker below saves, starts or names a founder.
// Founder decisions and the enforcement table arrive as parameters (nothing under data/ names the
// shipped constant; operations/tuning.ts passes it).
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, count, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm"

import { attempts, experiments, policyAudit, tuningProposals } from "../db/schema"
import { GUARDRAIL_IDS, guardrailsOf, type GuardrailConfig } from "../policy/guardrails"
import { LEVELS, SYSTEM_SAVE_PATHS, type Level } from "../policy/constants"
import type { FounderDecisions, PolicyChange, PolicyConfig } from "../policy/types"
import { valuesEqual } from "../policy/widening"
import { LADDER_CLASSES, type LadderClass } from "../tuning/constants"
import { isExperimentPath } from "../tuning/paths"
import { tunerRules } from "../tuning/tuner"
import type { LadderEntry, PolicyEnforcement, TunerCandidate, TuningChange } from "../tuning/types"
import {
  type ExperimentDraft,
  type ExperimentView,
  listExperimentViews,
  lockProposal,
  startExperiment,
} from "./experiments"
import { ladderFor } from "./ladder"
import { PolicyRefused, listPolicyChanges, readPolicy, savePolicy } from "./policy"
import { auditPolicyRefusal } from "./policy-audit"
import { getSdlc } from "./sdlc"

/**
 * Task 0's decision H, `PROMOTE_BELOW_CEILING`: `yes` (the plan's default, which the founders did
 * not override) builds a promotion proposal whenever a class has earned its next level and that level
 * is within the ceiling and readiness: under the shipped ceiling that is Observe to Open PR only.
 * `no` builds no promotion half. Only a data caller can say `no`; no operation input carries it.
 */
export const PROMOTE_BELOW_CEILING: "yes" | "no" = "yes"

const DAY_MS = 86_400_000
const WEEK_DAYS = 7
const TITLE_MAX = 120
const HYPOTHESIS_MAX = 500
const NOTE_MAX = 300
const ID_MAX = 100
export const CHANGELOG_LIMIT = 20

const LEVEL_LABELS: Record<Level, string> = {
  observe: "Observe",
  open_pr: "Open PR",
  auto_merge: "Auto-merge",
}
const COUNTED = ". Counted: "

const bad = (message: string, hint?: string) => new AppError("BAD_REQUEST", message, { hint })

// ---- what the tuner reads ----------------------------------------------------------------------

/** Items refused for the daily attempt limit in the 7 days before `now`: distinct items, never rows. */
async function dailyRefusals(db: Database, now: Date): Promise<number> {
  const since = new Date(now.getTime() - WEEK_DAYS * DAY_MS)
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${policyAudit.subject})::int` })
    .from(policyAudit)
    .where(
      and(
        eq(policyAudit.kind, "action_refused"),
        eq(policyAudit.reason, "daily_attempts"),
        sql`${policyAudit.subject} is not null`,
        gte(policyAudit.at, since),
        lt(policyAudit.at, now),
      ),
    )
  return row?.n ?? 0
}

/**
 * Of the items whose fix was approved in the last 7 days, how many there are and how many needed a
 * third fix attempt (three or more fix attempts of any result).
 */
async function thirdAttemptFacts(
  db: Database,
  now: Date,
): Promise<{ approved: number; needed: number }> {
  const since = new Date(now.getTime() - WEEK_DAYS * DAY_MS)
  const approved = await db
    .selectDistinct({ itemId: attempts.itemId })
    .from(attempts)
    .where(
      and(
        eq(attempts.kind, "fix"),
        eq(attempts.result, "approved"),
        gte(attempts.finishedAt, since),
        lt(attempts.finishedAt, now),
      ),
    )
  if (approved.length === 0) return { approved: 0, needed: 0 }
  const ids = approved.map((r) => r.itemId)
  const heavy = await db
    .select({ itemId: attempts.itemId })
    .from(attempts)
    .where(and(eq(attempts.kind, "fix"), inArray(attempts.itemId, ids)))
    .groupBy(attempts.itemId)
    .having(sql`count(*) >= 3`)
  return { approved: ids.length, needed: heavy.length }
}

// ---- promotions --------------------------------------------------------------------------------

const nextLevelOf = (level: Level): Level | null => LEVELS[LEVELS.indexOf(level) + 1] ?? null

const RISKS: Partial<Record<Level, string>> = {
  open_pr:
    "Widening: this class may open pull requests. A founder still starts every attempt and approves every merge.",
  auto_merge:
    "Widening: this class may merge on its own once the undo checks hold. Two reopens among its newest 20 merges send it back to Open PR.",
}

interface Proposed {
  dedupeKey: string
  kind: "experiment" | "promotion"
  source: "tuner" | "earned_autonomy"
  title: string
  evidence: string
  risk: string
  changes: TuningChange[]
  signalClass: LadderClass | null
}

/** A promotion candidate for a class the ladder says has earned its next level within the ceiling. */
function promotionOf(entry: LadderEntry, stored: PolicyConfig): Proposed | null {
  if (!entry.eligible || entry.blockedBy !== null || entry.nextLevel === null) return null
  if (entry.anchorItemId === null) return null
  const cls = LADDER_CLASSES.find((c) => c === entry.cls)
  if (cls === undefined) return null
  // The ladder reads the EFFECTIVE level: a stored level that readiness lowered is no promotion.
  if (stored.autonomy[cls] !== entry.level) return null
  const counted = entry.counted
    .map((c) => (c.prNumber === null ? c.displayId : `${c.displayId} (PR #${c.prNumber})`))
    .join(", ")
  return {
    dedupeKey: `promotion:${cls}:${entry.nextLevel}:${entry.anchorItemId}`,
    kind: "promotion",
    source: "earned_autonomy",
    title: `Promote ${entry.label} to ${LEVEL_LABELS[entry.nextLevel]}`,
    evidence: `${entry.rule}${COUNTED}${counted}`,
    risk: RISKS[entry.nextLevel] ?? "Widening: a founder decides.",
    changes: [{ path: `autonomy.${cls}`, before: entry.level, after: entry.nextLevel }],
    signalClass: cls,
  }
}

/**
 * Inserts the proposals, skipping a dedupe key that exists in any status (a declined or accepted
 * key is never re-created) and a promotion for a class and level that is already pending (a newer
 * merge makes a new key, but a founder's pending decision is not stacked).
 */
async function insertProposals(
  db: Database,
  proposed: Proposed[],
  now: Date,
): Promise<{ created: number; existing: number }> {
  let created = 0
  let existing = 0
  for (const p of proposed) {
    if (p.kind === "promotion" && p.signalClass !== null) {
      const pending = await db
        .select({ changes: tuningProposals.changes })
        .from(tuningProposals)
        .where(
          and(
            eq(tuningProposals.kind, "promotion"),
            eq(tuningProposals.status, "pending"),
            eq(tuningProposals.signalClass, p.signalClass),
          ),
        )
      const same = pending.some((r) => {
        const [c] = r.changes
        const [mine] = p.changes
        return (
          c &&
          mine &&
          c.path === mine.path &&
          valuesEqual(c.before, mine.before) &&
          valuesEqual(c.after, mine.after)
        )
      })
      if (same) {
        existing += 1
        continue
      }
    }
    const rows = await db
      .insert(tuningProposals)
      .values({
        id: crypto.randomUUID(),
        kind: p.kind,
        status: "pending",
        source: p.source,
        title: p.title,
        evidence: p.evidence,
        risk: p.risk,
        changes: p.changes,
        signalClass: p.signalClass,
        dedupeKey: p.dedupeKey,
        experimentId: null,
        createdAt: now,
      })
      .onConflictDoNothing({ target: tuningProposals.dedupeKey })
      .returning({ id: tuningProposals.id })
    if (rows.length > 0) created += 1
    else existing += 1
  }
  return { created, existing }
}

/**
 * The weekly run: the tuner's rules over the last week and the ladder's eligibility, as `pending`
 * proposals. It writes nothing but proposals. Throws `PolicyUnreadable` for an unreadable stored
 * policy, and BAD_REQUEST when the week has more items than the facts allow.
 */
export async function runTuner(
  db: Database,
  input: {
    now: Date
    decisions: FounderDecisions
    enforcement: PolicyEnforcement
    /** Decision H; no operation passes it. */
    promoteBelowCeiling?: "yes" | "no"
  },
): Promise<{ created: number; existing: number }> {
  const { now, decisions, enforcement } = input
  const stored = await readPolicy(db)
  const sdlc7d = await getSdlc(db, { range: "7d", now })
  const proposed: Proposed[] = tunerRules({
    sdlc7d,
    policy: stored.policy,
    refusals7d: { dailyAttempts: await dailyRefusals(db, now) },
    thirdAttempt: await thirdAttemptFacts(db, now),
    ctx: { enforcement, decisions },
  }).map((c) => ({
    dedupeKey: c.dedupeKey,
    kind: "experiment" as const,
    source: "tuner" as const,
    title: c.title,
    evidence: c.evidence,
    risk: c.risk,
    changes: c.changes,
    signalClass: null,
  }))

  if ((input.promoteBelowCeiling ?? PROMOTE_BELOW_CEILING) === "yes") {
    for (const entry of await ladderFor(db, { now, decisions })) {
      const promotion = promotionOf(entry, stored.policy)
      if (promotion) proposed.push(promotion)
    }
  }
  return insertProposals(db, proposed, now)
}

/** The draft a founder's `start` runs: what the rules say to measure, the policy's own guardrails. */
export function defaultDraftOf(
  c: Pick<TunerCandidate, "title" | "evidence" | "changes">,
): ExperimentDraft {
  const perItem = c.changes.some((ch) => ch.path === "attempts.perItem")
  return {
    title: c.title.slice(0, TITLE_MAX),
    hypothesis: `${c.title}: ${c.evidence}`.slice(0, HYPOTHESIS_MAX),
    changes: c.changes.map((ch) => ({ path: ch.path, after: ch.after })),
    primaryMetric: perItem ? "attemptsPerFix" : "signalToFirstAction",
    guardrails: GUARDRAIL_IDS.map((id) => ({ id })),
    window: { kind: "days", n: WEEK_DAYS },
    autoKeep: true,
  }
}

// ---- reading -----------------------------------------------------------------------------------

export interface TunerProposalView {
  id: string
  kind: "experiment" | "promotion"
  source: "tuner" | "earned_autonomy"
  title: string
  evidence: string
  risk: string
  changes: TuningChange[]
  createdAt: string
}

export interface TuningView {
  now: string
  experiments: ExperimentView[]
  proposals: TunerProposalView[]
  ladder: (LadderEntry & { enforced: boolean })[]
  changeLog: {
    version: number
    at: string
    by: string
    note: string | null
    changes: PolicyChange[]
    experiment: { id: string; number: number; title: string; status: string } | null
  }[]
  guardrails: Record<(typeof GUARDRAIL_IDS)[number], GuardrailConfig>
  experimentPaths: string[]
}

/** Every pending proposal, newest first (at most 100). */
export async function listPendingProposals(db: Database): Promise<TunerProposalView[]> {
  const rows = await db
    .select()
    .from(tuningProposals)
    .where(eq(tuningProposals.status, "pending"))
    .orderBy(desc(tuningProposals.createdAt), desc(tuningProposals.id))
    .limit(100)
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    source: r.source,
    title: r.title,
    evidence: r.evidence,
    risk: r.risk,
    changes: r.changes,
    createdAt: r.createdAt.toISOString(),
  }))
}

/**
 * The Tuning screen's one read. An experiment whose measure fails (too many items in its window) is
 * a labelled "Not measured" inside `listExperimentViews`, so one failure never fails the whole view.
 * Throws `PolicyUnreadable`.
 */
export async function getTuning(
  db: Database,
  input: { now: Date; decisions: FounderDecisions; enforcement: PolicyEnforcement },
): Promise<TuningView> {
  const { now, decisions, enforcement } = input
  const stored = await readPolicy(db)
  const [experimentViews, proposals, ladder, page] = await Promise.all([
    listExperimentViews(db, now),
    listPendingProposals(db),
    ladderFor(db, { now, decisions }),
    listPolicyChanges(db, { limit: CHANGELOG_LIMIT }),
  ])

  const versions = page.changes.map((c) => c.version)
  const linked =
    versions.length === 0
      ? []
      : await db
          .select({
            id: experiments.id,
            number: experiments.number,
            title: experiments.title,
            status: experiments.status,
            appliedVersion: experiments.appliedVersion,
            endedVersion: experiments.endedVersion,
          })
          .from(experiments)
          .where(
            or(
              inArray(experiments.appliedVersion, versions),
              inArray(experiments.endedVersion, versions),
            ),
          )
  const linkOf = (version: number) => {
    const e =
      linked.find((x) => x.appliedVersion === version) ??
      linked.find((x) => x.endedVersion === version)
    return e ? { id: e.id, number: e.number, title: e.title, status: e.status } : null
  }

  return {
    now: now.toISOString(),
    experiments: experimentViews,
    proposals,
    ladder: ladder.map((e) => ({ ...e, enforced: enforcement.autonomy === "enforced" })),
    changeLog: page.changes.map((c) => ({
      version: c.version,
      at: c.at.toISOString(),
      by: c.by,
      note: c.note,
      changes: c.changes,
      experiment: linkOf(c.version),
    })),
    guardrails: guardrailsOf(stored.policy),
    experimentPaths: SYSTEM_SAVE_PATHS.filter((p) =>
      isExperimentPath(p, { enforcement, decisions }),
    ),
  }
}

/**
 * What waits for a founder here: experiments `awaiting_founder` or `revert_failed`, and pending
 * promotions. 0 before the tuning tables exist (an hq deployed ahead of its migration still
 * answers `get_factory_status`; nothing can wait in a table that is not there).
 */
export async function tuningWaitingCount(db: Database): Promise<number> {
  const [there] = await db
    .select({
      exist: sql<boolean>`to_regclass('hq.experiments') is not null and to_regclass('hq.tuning_proposals') is not null`,
    })
    .from(sql`(values (1)) as "one"("n")`)
  if (there?.exist !== true) return 0
  const [exps] = await db
    .select({ n: count() })
    .from(experiments)
    .where(inArray(experiments.status, ["awaiting_founder", "revert_failed"]))
  const [promos] = await db
    .select({ n: count() })
    .from(tuningProposals)
    .where(and(eq(tuningProposals.kind, "promotion"), eq(tuningProposals.status, "pending")))
  return (exps?.n ?? 0) + (promos?.n ?? 0)
}

// ---- a founder's decision ----------------------------------------------------------------------

const STALE = "The policy changed since this was proposed"
const STALE_HINT =
  "Decline it: the tuner proposes again from the current policy when its rules still hold."

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function leafOf(config: unknown, path: string): unknown {
  let at: unknown = config
  for (const key of path.split(".")) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return at
}

/** True when the leaf exists and was replaced; the config is changed in place. */
function setLeaf(config: PolicyConfig, path: string, value: unknown): boolean {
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

type ProposalRow = typeof tuningProposals.$inferSelect

function assertPending(p: ProposalRow): void {
  if (p.status !== "pending") {
    throw new AppError("CONFLICT", `This proposal is already ${p.status}`)
  }
}

/** Every stored `before` must still be the policy's value, or a decision is on a moved target. */
function assertNotStale(p: ProposalRow, policy: PolicyConfig): void {
  for (const c of p.changes) {
    if (!valuesEqual(leafOf(policy, c.path), c.before)) {
      throw new AppError("CONFLICT", STALE, { hint: STALE_HINT })
    }
  }
}

/** The one leaf of a promotion row, or BAD_REQUEST: the row is data, not trusted. */
function promotionLeaf(p: ProposalRow): {
  path: string
  cls: LadderClass
  before: Level
  after: Level
} {
  const [only, ...rest] = p.changes
  const cls = LADDER_CLASSES.find((c) => only?.path === `autonomy.${c}`)
  const before = LEVELS.find((l) => l === only?.before)
  const after = LEVELS.find((l) => l === only?.after)
  if (
    p.kind !== "promotion" ||
    !only ||
    rest.length > 0 ||
    cls === undefined ||
    p.signalClass !== cls ||
    before === undefined ||
    after === undefined ||
    nextLevelOf(before) !== after
  ) {
    throw bad("That proposal is not one promotion of one class by one level")
  }
  return { path: only.path, cls, before, after }
}

const ruleOf = (evidence: string): string => evidence.split(COUNTED)[0] ?? evidence

export async function decideTuningProposal(
  db: Database,
  input: {
    proposalId: string
    decision: "start" | "promote" | "decline"
    founderId: string
    note?: string
    now: Date
    decisions: FounderDecisions
    enforcement: PolicyEnforcement
  },
): Promise<{ status: "accepted" | "declined"; experimentId?: string; policyVersion?: number }> {
  const { proposalId, decision, founderId, now, decisions, enforcement } = input
  if (decision !== "start" && decision !== "promote" && decision !== "decline") {
    throw bad("A decision is start, promote or decline")
  }
  if (typeof proposalId !== "string" || proposalId.length < 1 || proposalId.length > ID_MAX) {
    throw new AppError("NOT_FOUND", "There is no such proposal")
  }
  const note = input.note?.trim() || null
  if (note !== null && note.length > NOTE_MAX) throw bad(`A note is at most ${NOTE_MAX} characters`)

  if (decision === "decline") {
    return db.transaction(async (tx) => {
      await lockProposal(tx, proposalId)
      const [p] = await tx.select().from(tuningProposals).where(eq(tuningProposals.id, proposalId))
      if (!p) throw new AppError("NOT_FOUND", "There is no such proposal")
      assertPending(p)
      await tx
        .update(tuningProposals)
        .set({ status: "declined", decidedBy: founderId, decidedAt: now })
        .where(eq(tuningProposals.id, proposalId))
      return { status: "declined" as const }
    })
  }

  if (decision === "start") {
    // A fast answer from an unlocked read. The check that counts is `startExperiment`'s, under the
    // proposal lock and against the policy read under it; it also accepts the proposal in its own
    // commit. Nothing here holds a lock or a transaction while it runs.
    const [p] = await db.select().from(tuningProposals).where(eq(tuningProposals.id, proposalId))
    if (!p) throw new AppError("NOT_FOUND", "There is no such proposal")
    assertPending(p)
    if (p.kind !== "experiment")
      throw bad("Only an experiment proposal is started: a promotion is promoted")
    assertNotStale(p, (await readPolicy(db)).policy)
    const started = await startExperiment(db, {
      founderId,
      draft: defaultDraftOf(p),
      proposalId: p.id,
      now,
      decisions,
      enforcement,
    })
    return {
      status: "accepted",
      experimentId: started.experimentId,
      policyVersion: started.policyVersion,
    }
  }

  // promote: the one stored leaf, saved as the founder, in one transaction with the acceptance.
  try {
    return await db.transaction(async (tx) => {
      // Before the policy lock `savePolicy` takes, as every lock here is.
      await lockProposal(tx, proposalId)
      const [p] = await tx.select().from(tuningProposals).where(eq(tuningProposals.id, proposalId))
      if (!p) throw new AppError("NOT_FOUND", "There is no such proposal")
      assertPending(p)
      const leaf = promotionLeaf(p)
      const stored = await readPolicy(tx) // PolicyUnreadable is the caller's to explain
      assertNotStale(p, stored.policy)
      const next = structuredClone(stored.policy)
      if (!setLeaf(next, leaf.path, leaf.after))
        throw bad(`${leaf.path} is not in the stored policy`)
      const saved = await savePolicy(db, {
        baseVersion: stored.version,
        policy: next,
        note: `earned autonomy: ${ruleOf(p.evidence)}${note ? `. ${note}` : ""}`.slice(0, NOTE_MAX),
        founderId,
        decisions,
        now,
        tx,
      })
      await tx
        .update(tuningProposals)
        .set({ status: "accepted", decidedBy: founderId, decidedAt: now })
        .where(eq(tuningProposals.id, p.id))
      return { status: "accepted" as const, policyVersion: saved.version }
    })
  } catch (error) {
    if (error instanceof PolicyRefused) {
      return auditPolicyRefusal(db, error, { type: "founder", id: founderId }, { now })
    }
    throw error
  }
}
