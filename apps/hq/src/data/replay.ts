// Replay on past incidents (I31): the facts of recent items read into `ReplayItem`s, and the dry run
// of a proposed policy change over them. Read-only: one repeatable-read, read-only transaction, so
// the stored policy, the readiness unlocks and the rows are one snapshot, and nothing is written.
//
// What a replayed item stands for: its newest fix attempt. The attempt's request time is the start the
// replay asks about (`attemptsToday` counts every attempt row created on that UTC day before it, of
// every kind, as the budget is charged at creation; `itemAttemptsUsed` the fix attempts of its cycle
// that counted before it). Its merge facts are GitHub's facts as hq recorded them, answering "what
// would policy decide were GitHub's facts confirmed": `paused: false`, `factsFrom: "github"`. A file
// list counts only when the pull request's file count equals the fix's list and the fix reviewed that
// very head; otherwise `paths` is null and Phase 5's fail-closed Tier 1 applies.
//
// `decisions` is passed in by the operation (which holds the shipped constant): nothing here imports it.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, asc, desc, eq, gte, inArray, lt } from "drizzle-orm"

import { attempts, pullRequests, readinessSetups, workItems } from "../db/schema"
import { SIGNAL_CLASSES } from "../policy/constants"
import { validatePolicy } from "../policy/validate"
import type {
  FounderDecisions,
  MergeFacts,
  PolicyConfig,
  SignalClass,
  UnlockRow,
} from "../policy/types"
import { isCandidatePath } from "../tuning/paths"
import { type ReplayItem, type ReplayReport, replayPolicy } from "../tuning/replay"
import { CONNECTED_SIGNAL_SOURCES, displayId } from "../work/machine"
import { loadUnlocks, readPolicy } from "./policy"
import { countsAsUsedFix, type Tx } from "./work-items"

const READ_ONLY = { isolationLevel: "repeatable read", accessMode: "read only" } as const
const DAY_MS = 86_400_000

export const REPLAY_DAYS_MAX = 90
/** More incidents than this in the window is refused: they are read into memory. */
export const REPLAY_ITEM_CAP = 1000
/** A change names at most this many settings, as an experiment does. */
export const REPLAY_CHANGES_MAX = 3

type Reader = Database | Tx

const OUTCOME: Record<string, ReplayItem["outcome"]> = {
  done: "done",
  reopened: "reopened",
  stopped: "stopped",
}

const utcDay = (d: Date) => Math.floor(d.getTime() / DAY_MS)
const startOfUtcDay = (d: Date) => new Date(utcDay(d) * DAY_MS)

function checkDays(days: number): void {
  if (!Number.isInteger(days) || days < 1 || days > REPLAY_DAYS_MAX) {
    throw new AppError("BAD_REQUEST", `days is a whole number from 1 to ${REPLAY_DAYS_MAX}`)
  }
}

/**
 * The items whose newest fix attempt was requested in the last `days` days (up to `now`), oldest
 * start first, each with the facts the evaluators read. Reads only.
 */
export async function loadReplayItems(
  db: Reader,
  input: { days: number; now: Date },
): Promise<ReplayItem[]> {
  checkDays(input.days)
  const { now } = input
  const from = new Date(now.getTime() - input.days * DAY_MS)

  const started = await db
    .selectDistinct({ itemId: attempts.itemId })
    .from(attempts)
    .where(
      and(gte(attempts.createdAt, from), lt(attempts.createdAt, now), eq(attempts.kind, "fix")),
    )
  if (started.length === 0) return []
  if (started.length > REPLAY_ITEM_CAP) {
    throw new AppError("BAD_REQUEST", "too many incidents to replay", {
      hint: "Choose fewer days.",
    })
  }
  const ids = started.map((r) => r.itemId)

  const [itemRows, attemptRows, dayRows, prRows, setupRows] = await Promise.all([
    db.select().from(workItems).where(inArray(workItems.id, ids)).orderBy(asc(workItems.number)),
    db
      .select()
      .from(attempts)
      .where(and(inArray(attempts.itemId, ids), lt(attempts.createdAt, now)))
      .orderBy(asc(attempts.itemId), asc(attempts.number)),
    db
      .select({ id: attempts.id, createdAt: attempts.createdAt })
      .from(attempts)
      .where(and(gte(attempts.createdAt, startOfUtcDay(from)), lt(attempts.createdAt, now))),
    db
      .select()
      .from(pullRequests)
      .where(inArray(pullRequests.itemId, ids))
      .orderBy(desc(pullRequests.openedAt), desc(pullRequests.number)),
    db
      .select({ itemId: readinessSetups.itemId })
      .from(readinessSetups)
      .where(inArray(readinessSetups.itemId, ids)),
  ])
  const setupItems = new Set(setupRows.map((r) => r.itemId))

  const items: ReplayItem[] = []
  for (const item of itemRows) {
    const mine = attemptRows.filter((a) => a.itemId === item.id)
    const fixes = mine.filter((a) => a.kind === "fix")
    const subject = fixes[fixes.length - 1]
    if (!subject) continue
    // Only a MERGED pull request is a merge; the newest one (the rows are newest first) counts.
    const prs = prRows.filter((p) => p.itemId === item.id)
    const pr = prs.find((p) => p.state === "merged")
    const cls: SignalClass = setupItems.has(item.id) ? "readiness_setup" : item.source
    if (!(SIGNAL_CLASSES as readonly string[]).includes(cls)) continue

    const day = utcDay(subject.createdAt)
    const attemptsToday = dayRows.filter(
      (a) =>
        utcDay(a.createdAt) === day &&
        (a.createdAt.getTime() < subject.createdAt.getTime() ||
          (a.createdAt.getTime() === subject.createdAt.getTime() && a.id < subject.id)),
    ).length
    const itemAttemptsUsed = fixes.filter(
      (a) => a.cycle === subject.cycle && a.number < subject.number && countsAsUsedFix(a),
    ).length

    let merge: MergeFacts | null = null
    if (pr) {
      const complete =
        pr.files !== null &&
        subject.files.length > 0 &&
        subject.reviewedHeadSha !== null &&
        subject.reviewedHeadSha === pr.headSha &&
        subject.files.length === pr.files
      merge = {
        signalClass: cls,
        paused: false,
        factsFrom: "github",
        paths: complete ? [...subject.files] : null,
        fileCount: pr.files,
        reviewedHeadSha: subject.reviewedHeadSha,
        headSha: pr.headSha,
        ciAllPassed: pr.checks.length > 0 && pr.checks.every((c) => c.state === "passed"),
        reviewerVerdict: subject.reviewerVerdict,
        diffLines:
          pr.additions !== null && pr.deletions !== null ? pr.additions + pr.deletions : null,
      }
    }
    items.push({
      repo: item.repo,
      itemId: item.id,
      displayId: displayId(item.number),
      title: item.title,
      cls,
      at: subject.createdAt,
      attemptsToday,
      itemAttemptsUsed,
      itemAttemptLimit: item.attemptLimit,
      merge,
      unmergedPullRequest: pr === undefined && prs.length > 0,
      outcome: OUTCOME[item.state] ?? "open",
    })
  }
  return items.sort(
    (a, b) => a.at.getTime() - b.at.getTime() || (a.displayId < b.displayId ? -1 : 1),
  )
}

export interface PolicyReplay extends ReplayReport {
  days: number
  from: Date
  to: Date
  /** The stored policy version the change was replayed against. */
  baseVersion: number
}

/** `config` with the value at a candidate `path` set; a fresh object. */
function withValue(config: PolicyConfig, path: string, value: unknown): unknown {
  const copy: Record<string, unknown> = JSON.parse(JSON.stringify(config))
  const keys = path.split(".")
  const last = keys.pop() as string
  let at = copy
  for (const k of keys) at = at[k] as Record<string, unknown>
  at[last] = value
  return copy
}

/**
 * What a proposed change would have decided over the last `days` days. Each `path` must be a
 * candidate (`isCandidatePath`), else BAD_REQUEST. The changed policy is judged by `validatePolicy`
 * under `decisions` and the readiness unlocks: a refusal is NOT an error but `blocked` in the report,
 * and `after` is then `before`, so the screen shows what the ceiling blocks. Throws `PolicyUnreadable`
 * when the stored policy does not read. Writes nothing.
 */
export async function replayPolicyChange(
  db: Database,
  input: {
    changes: { path: string; after: unknown }[]
    days: number
    now: Date
    decisions: FounderDecisions
  },
): Promise<PolicyReplay> {
  const { changes, days, now, decisions } = input
  checkDays(days)
  if (changes.length < 1 || changes.length > REPLAY_CHANGES_MAX) {
    throw new AppError("BAD_REQUEST", `name 1 to ${REPLAY_CHANGES_MAX} settings to change`)
  }
  const seen = new Set<string>()
  for (const c of changes) {
    if (!isCandidatePath(c.path)) {
      throw new AppError("BAD_REQUEST", `${c.path} is not a setting replay can try`, {
        hint: "Try an autonomy level, the attempt limits, the headroom reserve or the auto-merge diff limit.",
      })
    }
    if (seen.has(c.path)) throw new AppError("BAD_REQUEST", `${c.path} is named twice`)
    seen.add(c.path)
  }

  return db.transaction(async (tx) => {
    const stored = await readPolicy(tx)
    const before = stored.policy
    const unlocks: UnlockRow[] | null = await loadUnlocks(tx, decisions, now)

    let proposed: unknown = before
    for (const c of changes) proposed = withValue(proposed as PolicyConfig, c.path, c.after)
    const verdict = validatePolicy(proposed, { decisions, unlocks })
    // A refusal is not an error: it comes back as `blocked`, and `after` is then `before`.
    const blockedBy = verdict.ok ? null : verdict.violations
    const after: PolicyConfig = verdict.ok ? verdict.policy : before

    // Each item is judged by its own repo's readiness; a repo with no results is locked (null), as
    // in production. The change itself was validated above against the repo with the fewest reached.
    const loaded = await loadReplayItems(tx, { days, now })
    const byRepo = new Map<string, UnlockRow[] | null>()
    for (const repo of new Set(loaded.map((i) => i.repo ?? ""))) {
      byRepo.set(repo, await loadUnlocks(tx, decisions, now, repo))
    }
    const items = loaded.map((i) => ({ ...i, unlocks: byRepo.get(i.repo ?? "") ?? null }))
    const report = replayPolicy({ items, before, after, decisions, unlocks })

    const notes: string[] = [...report.notes]
    for (const c of changes) {
      const cls = c.path.startsWith("autonomy.") ? c.path.slice("autonomy.".length) : null
      if (cls && !(CONNECTED_SIGNAL_SOURCES as readonly string[]).includes(cls)) {
        notes.push(
          `Not connected: ${cls} sends no signals to this hq, so no past item can be replayed for it.`,
        )
      }
    }
    const touches = (f: (path: string) => boolean) => changes.some((c) => f(c.path))
    if (touches((p) => p.startsWith("autonomy.") || p === "autoMerge.maxDiffLines")) {
      notes.push(
        "Each item is judged by its own repo's readiness checks (a repo with no results is locked, " +
          "as in production); the change itself is validated against the repo with the fewest " +
          "reached checks.",
      )
    }
    if (touches((p) => p === "attempts.perItem" || p === "attempts.perDay")) {
      notes.push(
        "Fix attempts a founder asked for are replayed as the agent's own starts; in production " +
          "a founder's request is never limited by these budgets.",
      )
    }
    if (blockedBy !== null) {
      const ceiling = blockedBy.some((v) => v.rule === "level_above_founder_ceiling")
      const message = blockedBy.map((v) => v.message).join("; ")
      report.blocked = { message, violations: blockedBy }
      report.headline = ceiling
        ? `The founders' ceiling blocks this change, so nothing would change: ${message}`
        : `Policy refuses this change, so nothing would change: ${message}`
    }
    report.notes = notes
    return {
      ...report,
      days,
      from: new Date(now.getTime() - days * DAY_MS),
      to: now,
      baseVersion: stored.version,
    }
  }, READ_ONLY)
}
