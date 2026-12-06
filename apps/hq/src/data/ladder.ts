// The earned-autonomy ladder as hq's own rows say it: per class (GitHub issues, CI failures, Sentry,
// PostHog) the items of the last 90 days, read into `LadderItem`s, and Phase 5's readiness unlocks
// exactly as `get_autonomy_policy` assembles them (`loadUnlocks`: `computeUnlocks` over
// `unlockStatuses(effective, attestations, now)`, so a probe or agent-written pass never counts for an
// undo check), then the pure `ladderOf`. It only reads: a class is promoted by a founder's save, never
// from here. Founder decisions are a parameter.
import type { Database } from "@proof/db"
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm"

import { attempts, pullRequests, readinessSetups, workItemEvents, workItems } from "../db/schema"
import type { FounderDecisions } from "../policy/types"
import { LADDER_CLASSES } from "../tuning/constants"
import { ladderOf } from "../tuning/ladder"
import type { LadderEntry, LadderItem } from "../tuning/types"
import { CONNECTED_SIGNAL_SOURCES, displayId, type SignalSource } from "../work/machine"
import { loadUnlocks, readPolicy } from "./policy"

/** How far back the ladder looks. */
export const LADDER_DAYS = 90
/** The newest items read per class: the ladder only ever looks at the newest few dozen. */
export const LADDER_ITEM_CAP = 2000

const DAY_MS = 86_400_000

export async function ladderFor(
  db: Database,
  input: { now: Date; decisions: FounderDecisions },
): Promise<LadderEntry[]> {
  const { now, decisions } = input
  const stored = await readPolicy(db) // PolicyUnreadable is the caller's to explain
  const unlocks = await loadUnlocks(db, decisions, now)
  const since = new Date(now.getTime() - LADDER_DAYS * DAY_MS)

  const entries: LadderEntry[] = []
  for (const cls of LADDER_CLASSES) {
    const rows = await db
      .select({
        id: workItems.id,
        number: workItems.number,
        state: workItems.state,
        createdAt: workItems.createdAt,
      })
      .from(workItems)
      .where(
        and(
          eq(workItems.source, cls satisfies SignalSource),
          gte(workItems.createdAt, since),
          lte(workItems.createdAt, now),
        ),
      )
      .orderBy(desc(workItems.createdAt), desc(workItems.number))
      .limit(LADDER_ITEM_CAP)

    let items: LadderItem[] = []
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id)
      const [setups, events, fixes, prs] = await Promise.all([
        // An item a readiness setup carries belongs to `readiness_setup`, not to its source's ladder.
        db
          .select({ itemId: readinessSetups.itemId })
          .from(readinessSetups)
          .where(inArray(readinessSetups.itemId, ids)),
        db
          .select({
            itemId: workItemEvents.itemId,
            at: workItemEvents.at,
            toState: workItemEvents.toState,
            reason: workItemEvents.reason,
            actorType: workItemEvents.actorType,
          })
          .from(workItemEvents)
          .where(and(inArray(workItemEvents.itemId, ids), eq(workItemEvents.kind, "transition"))),
        db
          .selectDistinct({ itemId: attempts.itemId })
          .from(attempts)
          .where(and(inArray(attempts.itemId, ids), eq(attempts.kind, "fix"))),
        db
          .select({
            itemId: pullRequests.itemId,
            number: pullRequests.number,
            state: pullRequests.state,
            openedAt: pullRequests.openedAt,
          })
          .from(pullRequests)
          .where(inArray(pullRequests.itemId, ids)),
      ])
      const setupIds = new Set(setups.map((s) => s.itemId))
      const fixIds = new Set(fixes.map((f) => f.itemId))
      items = rows
        .filter((r) => !setupIds.has(r.id))
        .map((r) => {
          const own = events.filter((e) => e.itemId === r.id)
          const mergedAt = own
            .filter((e) => e.reason === "pull_request_merged")
            .map((e) => e.at.getTime())
            .sort((a, b) => a - b)[0]
          const merged = mergedAt !== undefined
          const pr = prs
            .filter((p) => p.itemId === r.id)
            .sort(
              (a, b) =>
                Number(b.state === "merged") - Number(a.state === "merged") ||
                b.openedAt.getTime() - a.openedAt.getTime(),
            )[0]
          return {
            itemId: r.id,
            displayId: displayId(r.number),
            prNumber: pr?.number ?? null,
            createdAt: r.createdAt,
            hadFixAttempt: fixIds.has(r.id),
            stopped: own.some((e) => e.toState === "stopped" && e.actorType === "founder"),
            merged,
            // A merge whose window has not passed: not yet a clean one, not (yet) a reopened one.
            open: merged && r.state !== "done",
            reopenedAfterMerge:
              merged && own.some((e) => e.toState === "reopened" && e.at.getTime() > mergedAt),
          }
        })
    }

    entries.push(
      ladderOf({
        cls,
        policy: stored.policy,
        decisions,
        unlocks,
        connected: (CONNECTED_SIGNAL_SOURCES as readonly string[]).includes(cls),
        items,
      }),
    )
  }
  return entries
}
