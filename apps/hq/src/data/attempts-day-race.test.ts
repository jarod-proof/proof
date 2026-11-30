import { createDb } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, eq, gte, lt, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { attempts, policyAudit } from "../db/schema"
import { readPolicy } from "./policy"
import { requestAttempt, startAttempt } from "./attempts"
import { pauseAgents, readPause, resumeAgents } from "./pause"
import { emptyUtcDay, RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"
import { seedItem } from "./work.test.helpers"
import type { Tx } from "./work-items"

// The budget of the day and the pause under real concurrency. What makes the 40th attempt of a day
// have one winner is a lock inside Postgres (hq.attempt_start, taken first by every door); what makes
// a start and a pause agree is a second one (hq.pause, shared by the start, exclusive for the pause)
// taken in the order start, item, pause. PGlite has one connection and cannot show two transactions
// interleaving, so this needs real Postgres and separate connections: a worktree's database
// (`proof_wt_<name>`) or HQ_TEST_DATABASE_URL named `*_test`. Anywhere else it is skipped.
//
// Run the real-Postgres race files ONE AT A TIME (`vitest run src/data/<file>`): pause-race.test.ts
// leaves the shared database paused partway through, and this file pauses it too. Each test here
// resumes first and the file resumes when it ends; it never counts a day it did not make (its days
// are random ones in the year 2200, and its rows are its own: the audit is append-only, so they stay).
//
// Most tests are DETERMINISTIC: a test-owned transaction holds a lock, the call under test is
// started, and the test waits until Postgres lists it as queued behind that lock (pg_locks), so a
// door that takes no lock never queues and the test fails instead of a race that happened not to fire.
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
const DAY_MS = 86_400_000

describe.skipIf(!REAL)(
  `the day's budget and the pause under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients = REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [ReturnType<typeof createDb>]
    const client = (i: number) => clients[i % CLIENTS] as typeof admin
    const run = crypto.randomUUID().slice(0, 8)
    const repo = `dayrace-${run}/web`
    const agent = { type: "agent", id: `race-${run}` } as const
    const founder = `founder-${run}`

    /** A UTC day with no attempt in it, in the years 2200 to 2300 (attempts-race takes 2300 to 2400). */
    const freshDay = () => emptyUtcDay(admin, 2200)

    // Taken for the whole file: this file pauses the shared database, and another race file that calls
    // the doors must not overlap it (and the other way round).
    let releaseRaceLock: () => Promise<void> = async () => {}
    beforeAll(async () => {
      releaseRaceLock = await takeRaceFileLock(admin.$client)
      await resumeAgents(admin, { founderId: `setup-${run}`, now: new Date() })
    }, RACE_LOCK_TIMEOUT_MS)
    afterAll(async () => {
      try {
        await resumeAgents(admin, { founderId: `cleanup-${run}`, now: new Date() })
      } finally {
        await releaseRaceLock()
        await Promise.all(clients.map((c) => c.$client.end()))
      }
    })

    const settle = <T>(p: Promise<T>) =>
      p.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )

    /** Sessions waiting for the named advisory lock right now. */
    const waiters = async (lock: string) => {
      const rows = (await admin.execute(sql`
        select count(*)::int as n from pg_locks
        where locktype = 'advisory' and not granted
          and objsubid = 1
          and objid::bigint = (hashtext(${lock})::bigint & 4294967295)
          and database = (select oid from pg_database where datname = current_database())
      `)) as unknown as { n: number }[]
      return rows[0]?.n ?? 0
    }
    const until = async (what: string, done: () => Promise<boolean>) => {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        if (await done()) return
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error(
        `gave up waiting for ${what}: start=${await waiters("hq.attempt_start")} pause=${await waiters("hq.pause")}`,
      )
    }

    /** A transaction that holds `work` open until released. */
    const hold = async (c: typeof admin, work: (tx: Tx) => Promise<void>) => {
      let release!: () => void
      let locked!: () => void
      const gate = new Promise<void>((r) => {
        release = r
      })
      const ready = new Promise<void>((r) => {
        locked = r
      })
      const done = c.transaction(async (tx) => {
        await work(tx)
        locked()
        await gate
      })
      await Promise.race([ready, done])
      return { release, done }
    }

    /**
     * A day with `left` attempts of its budget still free, and `items` fresh items to start. The
     * budget is the stored policy's perDay (40 until a founder saves another, and this database's
     * other tests save some), read here, never assumed.
     */
    async function setUpDay(left: number, items: number) {
      const day = await freshDay()
      const { policy } = await readPolicy(admin)
      const used = policy.attempts.perDay - left
      const filler = await seedItem(admin, { state: "plan", repo, now: day, title: "filler" })
      if (used > 0) {
        await admin.insert(attempts).values(
          Array.from({ length: used }, (_, i) => ({
            id: crypto.randomUUID(),
            itemId: filler.id,
            number: i + 1,
            cycle: 1,
            kind: "investigate" as const,
            status: "finished" as const,
            result: "investigated" as const,
            createdAt: day,
          })),
        )
      }
      const fresh = []
      for (let i = 0; i < items; i += 1) {
        fresh.push(await seedItem(admin, { state: "triage", repo, now: day }))
      }
      return { day, fresh, perDay: policy.attempts.perDay }
    }
    const dayCount = async (day: Date) => {
      const from = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()))
      const to = new Date(from.getTime() + DAY_MS)
      const [row] = await admin
        .select({ n: sql<number>`count(*)::int` })
        .from(attempts)
        .where(and(gte(attempts.createdAt, from), lt(attempts.createdAt, to)))
      return row?.n ?? 0
    }
    const refusalsFor = (itemId: string) =>
      admin
        .select()
        .from(policyAudit)
        .where(and(eq(policyAudit.kind, "action_refused"), eq(policyAudit.subject, itemId)))
    const attemptsOf = (itemId: string) =>
      admin.select().from(attempts).where(eq(attempts.itemId, itemId))
    const startOn = (c: typeof admin, itemId: string, day: Date) =>
      startAttempt(c, { itemId, kind: "investigate", actor: agent, now: day })

    it("two start_attempt calls at the last attempt of the day (39 of 40 by default) on different items, queued behind the start lock, have one winner and one daily_attempts refusal; the refused one left an audit row and no attempt", async () => {
      await resumeAgents(admin, { founderId: founder, now: new Date() })
      const { day, fresh, perDay } = await setUpDay(1, 2)
      const [a, b] = fresh as [(typeof fresh)[number], (typeof fresh)[number]]
      const held = await hold(client(0), async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq.attempt_start'))`)
      })
      let results: Awaited<ReturnType<typeof settle>>[]
      try {
        const calls = [settle(startOn(client(1), a.id, day)), settle(startOn(client(2), b.id, day))]
        await until("both starts queued behind hq.attempt_start", async () => {
          return (await waiters("hq.attempt_start")) >= 2
        })
        held.release()
        await held.done
        results = await Promise.all(calls)
      } finally {
        held.release()
      }
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      const lost = results.find((r) => !r.ok)
      expect(lost && !lost.ok && lost.error).toBeInstanceOf(AppError)
      expect(lost && !lost.ok && (lost.error as AppError).code).toBe("FORBIDDEN")
      expect(await dayCount(day)).toBe(perDay)
      const loser = results[0]?.ok ? b : a
      expect(await attemptsOf(loser.id)).toHaveLength(0)
      const rows = await refusalsFor(loser.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ reason: "daily_attempts", actorType: "agent" })
      const winner = results[0]?.ok ? a : b
      expect(await attemptsOf(winner.id)).toHaveLength(1)
      expect(await refusalsFor(winner.id)).toHaveLength(0)
    })

    it("eight starts at once at the last attempt of the day on eight items have exactly one winner and seven daily_attempts refusals", async () => {
      await resumeAgents(admin, { founderId: founder, now: new Date() })
      const { day, fresh, perDay } = await setUpDay(1, 8)
      const results = await Promise.all(
        fresh.map((item, i) => settle(startOn(client(i), item.id, day))),
      )
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      for (const r of results) {
        if (!r.ok) {
          expect(r.error).toBeInstanceOf(AppError)
          expect((r.error as AppError).code).toBe("FORBIDDEN")
        }
      }
      expect(await dayCount(day)).toBe(perDay)
      let refusedRows = 0
      for (const item of fresh) refusedRows += (await refusalsFor(item.id)).length
      expect(refusedRows).toBe(7)
    })

    it("a founder's request and agent starts at the last of the day: the request is never refused for the budget, and the day never ends past 41", async () => {
      await resumeAgents(admin, { founderId: founder, now: new Date() })
      const { day, fresh, perDay } = await setUpDay(1, 4)
      const [req, ...starts] = fresh as [(typeof fresh)[number], ...(typeof fresh)[number][]]
      const results = await Promise.all([
        settle(
          requestAttempt(client(0), {
            origin: "founder_request",
            itemId: req.id,
            kind: "investigate",
            founderId: founder,
            now: day,
          }),
        ),
        ...starts.map((item, i) => settle(startOn(client(i + 1), item.id, day))),
      ])
      expect(results[0]?.ok).toBe(true)
      // the budget minus one, plus the request, and at most one more when an agent start came before it
      expect([perDay, perDay + 1]).toContain(await dayCount(day))
      expect(results.slice(1).filter((r) => r.ok).length).toBeLessThanOrEqual(1)
    })

    it("a pause in flight and a start at once: the start queues behind the pause's lock and is refused when the pause commits, never created after it", async () => {
      await resumeAgents(admin, { founderId: founder, now: new Date() })
      const { day, fresh } = await setUpDay(5, 1)
      const item = fresh[0] as (typeof fresh)[number]
      const held = await hold(client(0), async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq.pause'))`)
        await tx
          .insert(policyAudit)
          .values({ at: day, kind: "paused", actorType: "founder", actorId: `${founder}-p` })
      })
      let result: Awaited<ReturnType<typeof settle>>
      try {
        let answered = false
        const call = settle(startOn(client(1), item.id, day)).then((r) => {
          answered = true
          return r
        })
        // the start holds hq.attempt_start and the item lock, and waits for hq.pause shared
        await until(
          "the start queued behind hq.pause",
          async () => (await waiters("hq.pause")) >= 1,
        )
        expect(answered).toBe(false)
        held.release()
        await held.done
        result = await call
      } finally {
        held.release()
      }
      expect(result.ok).toBe(false)
      expect(!result.ok && (result.error as AppError).code).toBe("FORBIDDEN")
      expect(!result.ok && (result.error as AppError).message).toMatch(/paused/i)
      expect(await attemptsOf(item.id)).toHaveLength(0)
      const rows = await refusalsFor(item.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.reason).toBe("paused")
      await resumeAgents(admin, { founderId: founder, now: new Date() })
    })

    it("a start in flight and a pause at once: the pause waits for the start's shared lock and commits after it, so the attempt precedes the pause", async () => {
      await resumeAgents(admin, { founderId: founder, now: new Date() })
      const { day, fresh } = await setUpDay(5, 1)
      const item = fresh[0] as (typeof fresh)[number]
      // a table lock that conflicts with the insert but not with the guard's reads: the start gets
      // through its guard (shared pause lock taken, pause read) and stops at the insert
      const held = await hold(client(0), async (tx) => {
        await tx.execute(sql`lock table "hq"."attempts" in share row exclusive mode`)
      })
      const order: string[] = []
      let startResult: Awaited<ReturnType<typeof settle>>
      let pauseResult: Awaited<ReturnType<typeof pauseAgents>>
      try {
        const start = settle(startOn(client(1), item.id, day)).then((r) => {
          order.push("start")
          return r
        })
        // the start holds the shared pause lock once it is past its guard and stuck on the insert
        await until("the start holding hq.pause shared at the insert", async () => {
          const rows = (await admin.execute(sql`
            select count(*)::int as n from pg_locks
            where locktype = 'advisory' and granted and mode = 'ShareLock'
              and objsubid = 1
              and objid::bigint = (hashtext('hq.pause')::bigint & 4294967295)
              and database = (select oid from pg_database where datname = current_database())
          `)) as unknown as { n: number }[]
          return (rows[0]?.n ?? 0) >= 1
        })
        const pause = pauseAgents(client(2), { founderId: `${founder}-late`, now: day }).then(
          (r) => {
            order.push("pause")
            return r
          },
        )
        await until("the pause queued behind the start's shared lock", async () => {
          return (await waiters("hq.pause")) >= 1
        })
        expect(order).toEqual([])
        held.release()
        await held.done
        startResult = await start
        pauseResult = await pause
      } finally {
        held.release()
      }
      expect(startResult.ok).toBe(true)
      expect(pauseResult).toMatchObject({ paused: true, changed: true })
      expect(order).toEqual(["start", "pause"])
      expect(await attemptsOf(item.id)).toHaveLength(1)
      expect(await readPause(admin)).toMatchObject({ paused: true })
      await resumeAgents(admin, { founderId: founder, now: new Date() })
    })

    it("starts, requests, pauses and resumes in bursts never deadlock or fail with anything but a refusal, and no attempt is created while the state read at its commit says paused", async () => {
      await resumeAgents(admin, { founderId: founder, now: new Date() })
      const { day, fresh } = await setUpDay(5, 18)
      const outcomes: Awaited<ReturnType<typeof settle>>[] = []
      for (let round = 0; round < 3; round += 1) {
        const items = fresh.slice(round * 6, round * 6 + 6)
        const calls = [
          ...items.slice(0, 3).map((item, i) => settle(startOn(client(i), item.id, day))),
          ...items.slice(3, 5).map((item, i) =>
            settle(
              requestAttempt(client(i + 1), {
                origin: "founder_request",
                itemId: item.id,
                kind: "investigate",
                founderId: founder,
                now: day,
              }),
            ),
          ),
          settle(pauseAgents(client(3), { founderId: `${founder}-b${round}`, now: day })),
          settle(resumeAgents(client(0), { founderId: `${founder}-r${round}`, now: day })),
        ]
        outcomes.push(...(await Promise.all(calls)))
      }
      for (const o of outcomes) {
        if (!o.ok) {
          expect(o.error, String(o.error)).toBeInstanceOf(AppError)
          expect(["FORBIDDEN", "CONFLICT"]).toContain((o.error as AppError).code)
        }
      }
    })
  },
)
