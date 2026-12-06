// Test-only helpers for the SDLC loader and operation: the metrics fixture (metrics/fixture.ts)
// written through the real tables, so the loader is proven on rows and not on the pure fixture's
// own shape. Production code never imports this file.
import type { Database } from "@proof/db"
import { sql } from "drizzle-orm"

import { attempts, runs, spend, workItemEvents, workItems } from "../db/schema"
import { sdlcFixture } from "../metrics/fixture"
import type { SdlcFacts } from "../metrics/types"
import type { WorkState } from "../work/machine"
import { resetWork } from "./work.test.helpers"

/** Empty everything the loader reads (the audit and policy triggers spare TRUNCATE). */
export async function resetSdlc(db: Database): Promise<void> {
  await resetWork(db)
  await db.delete(spend)
  await db.delete(runs)
  await db.execute(
    sql`truncate table "hq"."policy_audit", "hq"."autonomy_policies", "hq"."goal_values", "hq"."goals" cascade`,
  )
}

const ACTORS = {
  agent: { type: "agent", id: "key-1" },
  founder: { type: "founder", id: "user_founder" },
  system: { type: "system", id: "hq" },
} as const

/** Whole units (0.0001 dollar) as the numeric(10,4) text the spend table stores. */
export const usdText = (units: number): string => (units / 10_000).toFixed(4)

/**
 * Insert one spend ledger row for a run, `units` big (a number of 0.0001 dollars, a whole one).
 * `day` is the UTC day the fixture's items live in.
 */
export async function insertSpend(
  db: Database,
  runId: string,
  units: number,
  o: { estimated?: boolean; day?: string } = {},
): Promise<void> {
  await db.insert(spend).values({
    id: crypto.randomUUID(),
    runId,
    day: o.day ?? "2032-01-03",
    source: "box",
    amountUsd: usdText(units),
    model: "test-model",
    estimated: o.estimated ?? false,
    createdAt: new Date("2032-01-03T12:00:00.000Z"),
  })
}

/** A box run, which reports no end: `endedAt` and `outcome` stay null. */
export async function insertBoxRun(db: Database, id: string, startedAt: Date): Promise<void> {
  await db.insert(runs).values({
    id,
    task: "Review a pull request",
    trigger: "test",
    runner: "box",
    startedAt,
    endedAt: null,
    outcome: null,
  })
}

export interface SeededFixture {
  /** The fixture's item id (`FAC-1`) to the row id the loader reads. */
  ids: Map<string, string>
}

/**
 * Write the fixture (items, events, attempts) through the real tables. Items go in number order, so
 * the identity column hands out 1 to 6. A fixture cost is a box run whose spend is split in two
 * ledger rows; an attempt with no cost has no run. A `window_closed` event stores its status in
 * `detail.status` and `reason` null, as Phase 4 writes it.
 */
export async function seedSdlcFixture(
  db: Database,
  facts: SdlcFacts = sdlcFixture().facts,
): Promise<SeededFixture> {
  await resetSdlc(db)
  const ids = new Map<string, string>()
  const ordered = [...facts.items].sort((a, b) => a.number - b.number)
  for (const item of ordered) {
    const events = facts.events.filter((e) => e.itemId === item.id)
    const last = [...events].reverse().find((e) => e.kind === "transition" && e.toState)
    const state: WorkState = last?.toState ?? "signal"
    const id = crypto.randomUUID()
    ids.set(item.id, id)
    await db.insert(workItems).values({
      id,
      title: `Item ${item.number}`,
      repo: "acme/web",
      source: item.source,
      state,
      cycle: 1,
      createdByType: "system",
      createdById: "test",
      createdAt: item.createdAt,
      updatedAt: item.createdAt,
      stateChangedAt: item.createdAt,
    })
  }
  const real = (fixtureId: string): string => {
    const id = ids.get(fixtureId)
    if (!id) throw new Error(`the fixture has no item ${fixtureId}`)
    return id
  }
  for (const e of facts.events) {
    const actor = ACTORS[e.actor]
    await db.insert(workItemEvents).values({
      id: crypto.randomUUID(),
      itemId: real(e.itemId),
      at: e.at,
      kind: e.kind,
      fromState: e.fromState,
      toState: e.toState,
      actorType: actor.type,
      actorId: actor.id,
      reason: e.kind === "window_closed" ? null : e.reason,
      detail: e.kind === "window_closed" ? { status: e.reason } : null,
      cycle: 1,
    })
  }
  for (const a of facts.attempts) {
    const runId = a.costUnits === null ? null : `run-${a.id}`
    if (runId !== null && a.costUnits !== null) {
      await insertBoxRun(db, runId, a.startedAt ?? a.finishedAt ?? new Date())
      const first = Math.floor(a.costUnits / 2)
      await insertSpend(db, runId, first)
      await insertSpend(db, runId, a.costUnits - first)
    }
    await db.insert(attempts).values({
      id: a.id,
      itemId: real(a.itemId),
      number: a.number,
      cycle: 1,
      kind: a.kind,
      status: "finished",
      result: a.result,
      startedAt: a.startedAt,
      finishedAt: a.finishedAt,
      reviewerVerdict: a.reviewerVerdict,
      runId,
      createdAt: a.startedAt ?? a.finishedAt ?? new Date(),
    })
  }
  return { ids }
}
