import { createDb } from "@proof/db"
import { and, count, eq, inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { signals, specItemLinks, workItems } from "../db/schema"
import { stepItemRef } from "../intent/progress"
import type { SpecFields } from "../intent/spec-body"
import { RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"
import { isUniqueViolation } from "./entries"
import { createGoal } from "./goals"
import { createItemsFromSpec } from "./spec-items"
import { createSpec } from "./specs"
import { createManualItem } from "./work-items"

// Creating items from a spec twice at once must make one item per step. Two things guarantee it and
// PGlite's one connection can show neither: the advisory lock `createManualItem` takes for a ref (two
// callers for one step never both make an item) and the unique `(source, external_id)` behind it.
// So this needs real Postgres and real, separate connections: a worktree's database (`pnpm wt new`
// makes `proof_wt_<name>`, migrated with hq's tables) or HQ_TEST_DATABASE_URL, and only one named
// `*_wt_*` or `*_test`. Every spec, slug and repo is its own (a random run tag and a round number),
// because an item's events are append-only and cannot be deleted: the rows stay in the throwaway
// database. Anywhere else it is skipped, and the skip says so.
const dbName = (url: string | undefined) => (url ? new URL(url).pathname.slice(1) : "")
const explicitUrl = process.env.HQ_TEST_DATABASE_URL
const ambientUrl = process.env.DATABASE_URL
const realUrl = /(_wt_|_test$)/.test(dbName(explicitUrl))
  ? explicitUrl
  : /_wt_/.test(dbName(ambientUrl))
    ? ambientUrl
    : undefined
const REAL = realUrl !== undefined

const CLIENTS = 4
const ROUNDS = 12
const STEPS = 5

type Client = ReturnType<typeof createDb>

describe.skipIf(!REAL)(
  `items from a spec under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients: Client[] =
      REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [Client]
    const run = crypto.randomUUID().slice(0, 8)
    const founderId = `race-${run}`
    const now = new Date("2026-11-17T12:00:00Z")
    /** How many of a client's transactions ended in a unique violation: under the lock, none do. */
    let collisions = 0

    /** A client that counts the transactions that fail with a unique violation (methods stay bound). */
    const counted = (db: Client): Client =>
      new Proxy(db, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target)
          if (prop !== "transaction" || typeof value !== "function") {
            return typeof value === "function" ? value.bind(target) : value
          }
          return async (...args: unknown[]) => {
            try {
              return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
            } catch (error) {
              if (isUniqueViolation(error)) collisions += 1
              throw error
            }
          }
        },
      })
    const client = (i: number) => counted(clients[i % CLIENTS] as Client)

    let releaseRaceLock: () => Promise<void> = async () => {}
    beforeAll(async () => {
      releaseRaceLock = await takeRaceFileLock(admin.$client)
    }, RACE_LOCK_TIMEOUT_MS)
    afterAll(async () => {
      await releaseRaceLock()
      await Promise.all(clients.map((c) => c.$client.end()))
    })

    const fields = (steps: number): SpecFields => ({
      outcome: "A race spec.",
      outOfScope: [],
      riskTier: 3,
      riskNote: "Race.",
      checks: [{ key: "one", text: "One check", method: "manual" }],
      steps: Array.from({ length: steps }, (_, i) => ({
        key: `step-${i + 1}`,
        text: `Race step ${i + 1}`,
        role: "builder" as const,
      })),
    })

    const makeSpec = async (round: number) => {
      const slug = `race-${run}-r${round}`
      const repo = `${slug}/web`
      const { goalId } = await createGoal(admin, {
        name: `Race goal ${slug}`,
        metric: { source: "items_done", label: "Items" },
        state: "active",
        founderId,
        now,
      })
      const { specId } = await createSpec(admin, {
        goalId,
        slug,
        title: `Race spec ${round}`,
        repo,
        fields: fields(STEPS),
        founderId,
        now,
      })
      return { specId, repo }
    }

    it("two simultaneous createItemsFromSpec calls make one item per step", async () => {
      // Several rounds, because one lucky interleaving proves nothing. With the ref ignored (or no
      // lock and no unique key) both calls make an item per step and the second is left unlinked.
      collisions = 0
      for (let round = 0; round < ROUNDS; round++) {
        const { specId, repo } = await makeSpec(round)
        const [a, b] = await Promise.all([
          createItemsFromSpec(client(0), { specId, founderId, now }),
          createItemsFromSpec(client(1), { specId, founderId, now }),
        ])
        const items = await admin
          .select({ title: workItems.title })
          .from(workItems)
          .where(eq(workItems.repo, repo))
        expect(items, `round ${round}`).toHaveLength(STEPS)
        expect(new Set(items.map((i) => i.title)).size, `round ${round}`).toBe(STEPS)
        const links = await admin
          .select()
          .from(specItemLinks)
          .where(eq(specItemLinks.specId, specId))
        expect(links, `round ${round}`).toHaveLength(STEPS)
        // Every step is created by exactly one of the two calls and seen as existing by the other
        // (or by neither, when it was already linked before the loser looked).
        const created = [...a.created, ...b.created].map((s) => s.stepKey)
        expect(new Set(created).size, `round ${round}`).toBe(created.length)
        expect(created.length, `round ${round}`).toBe(STEPS)
        const seen = new Map<string, Set<string>>()
        for (const s of [...a.created, ...a.existing, ...b.created, ...b.existing]) {
          seen.set(s.stepKey, (seen.get(s.stepKey) ?? new Set()).add(s.itemId))
        }
        expect(
          [...seen.values()].every((ids) => ids.size === 1),
          `round ${round}`,
        ).toBe(true)
        const stored = await admin
          .select({ n: count() })
          .from(signals)
          .where(
            inArray(
              signals.externalId,
              Array.from(
                { length: STEPS },
                (_, i) => `manual:${stepItemRef(specId, `step-${i + 1}`)}`,
              ),
            ),
          )
        expect(stored[0]?.n, `round ${round}`).toBe(STEPS)
      }
      // Under the lock no caller reaches the unique constraint: it is the second line, not the first.
      expect(collisions).toBe(0)
    })

    it("four simultaneous createManualItem calls with one ref make one item and one signal", async () => {
      collisions = 0
      for (let round = 0; round < ROUNDS; round++) {
        const ref = stepItemRef(`race-${run}-direct`, `round-${round}`)
        const repo = `race-${run}-direct${round}/web`
        const results = await Promise.all(
          Array.from({ length: CLIENTS }, (_, i) =>
            createManualItem(client(i), { title: `Direct ${round}`, repo, ref, founderId, now }),
          ),
        )
        expect(new Set(results.map((r) => r.itemId)).size, `round ${round}`).toBe(1)
        const items = await admin
          .select({ id: workItems.id })
          .from(workItems)
          .where(eq(workItems.repo, repo))
        expect(items, `round ${round}`).toHaveLength(1)
        const rows = await admin
          .select({ id: signals.id })
          .from(signals)
          .where(and(eq(signals.source, "manual"), eq(signals.externalId, `manual:${ref}`)))
        expect(rows, `round ${round}`).toHaveLength(1)
      }
      expect(collisions).toBe(0)
    })

    it("a call for a ref waits for the advisory lock another transaction holds on its key", async () => {
      // The lock is what keeps a loser from ever reaching the unique constraint. Hold the lock a
      // writer would hold, on its own connection: a correct createManualItem must wait for it, one
      // without the lock does not.
      const ref = stepItemRef(`race-${run}-held`, "step")
      const repo = `race-${run}-held/web`
      const holder = await admin.$client.reserve()
      let settled = false
      try {
        await holder.unsafe(
          `select pg_advisory_lock(hashtextextended('hq_signal:manual:${ref}', 0))`,
        )
        const pending = createManualItem(client(1), {
          title: "Held",
          repo,
          ref,
          founderId,
          now,
        }).finally(() => {
          settled = true
        })
        // Wait until Postgres shows a session queued behind the lock (not granted), as the pause
        // and attempt races do: a build without the lock never queues, so the call settles first
        // and the test fails at once, however slow the machine.
        const key = `hq_signal:manual:${ref}`
        const queued = async () => {
          // The 64-bit key shows as classid (high half) and objid (low half), objsubid 1.
          const rows = (await admin.execute(sql`
            select count(*)::int as n from pg_locks, (select hashtextextended(${key}, 0) as h) k
            where locktype = 'advisory' and not granted and objsubid = 1
              and classid::bigint = ((k.h >> 32) & 4294967295)
              and objid::bigint = (k.h & 4294967295)
              and database = (select oid from pg_database where datname = current_database())
          `)) as unknown as { n: number }[]
          return (rows[0]?.n ?? 0) > 0
        }
        const deadline = Date.now() + 8000
        while (!(await queued())) {
          expect(settled, "the call went on without the lock").toBe(false)
          if (Date.now() > deadline) throw new Error("no session queued behind the key's lock")
          await new Promise((resolve) => setTimeout(resolve, 15))
        }
        expect(settled, "the call went on without the lock").toBe(false)
        await holder.unsafe(
          `select pg_advisory_unlock(hashtextextended('hq_signal:manual:${ref}', 0))`,
        )
        const made = await pending
        const items = await admin
          .select({ id: workItems.id })
          .from(workItems)
          .where(eq(workItems.repo, repo))
        expect(items.map((i) => i.id)).toEqual([made.itemId])
      } finally {
        await holder.unsafe(`select pg_advisory_unlock_all()`)
        holder.release()
      }
    })
  },
)
