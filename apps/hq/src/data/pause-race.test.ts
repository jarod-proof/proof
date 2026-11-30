import { createDb } from "@proof/db"
import { and, gt, inArray, max, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { policyAudit } from "../db/schema"
import { lockPauseShared, pauseAgents, readPause, resumeAgents } from "./pause"
import { RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"
import type { Tx } from "./work-items"

// The kill switch under real concurrency. The lock that makes `seq` order commit order, and the
// re-read of the state after it, are decided inside Postgres, and PGlite has one connection: on it
// removing the lock passes every test. So this needs real Postgres and separate connections (a
// worktree's database, `proof_wt_<name>`, or HQ_TEST_DATABASE_URL named `*_test`), as policy-race.test.ts
// does; anywhere else it is skipped. The audit table is append-only, so rows stay: every assertion is
// about the rows after the `seq` this test started at, and the file resumes the agents when it ends.
//
// Most tests here are DETERMINISTIC: a test-owned transaction holds the lock, the call under test is
// started and the test waits until Postgres says it is queued behind it (pg_locks), so a call that
// never waits (no lock) or that decided before waiting (no re-read) shows up as a failure, not as a
// race that happened not to fire. The bursts add coverage of the free-running case.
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
const T0 = new Date("2026-11-17T12:00:00Z")
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)

describe.skipIf(!REAL)(
  `the kill switch under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients = REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [ReturnType<typeof createDb>]
    const client = (i: number) => clients[i % CLIENTS] as typeof admin
    const run = crypto.randomUUID().slice(0, 8)
    const who = (name: string) => `${name}-${run}`

    // Taken for the whole file: a file that calls the attempt doors must not overlap a paused database.
    let releaseRaceLock: () => Promise<void> = async () => {}
    beforeAll(async () => {
      releaseRaceLock = await takeRaceFileLock(admin.$client)
    }, RACE_LOCK_TIMEOUT_MS)

    afterAll(async () => {
      try {
        await resumeAgents(admin, { founderId: who("cleanup"), now: new Date() })
      } finally {
        await releaseRaceLock()
        await Promise.all(clients.map((c) => c.$client.end()))
      }
    })

    /** The highest `seq` of the audit table: a test reads only the rows after it. */
    const lastSeq = async () =>
      (await admin.select({ s: max(policyAudit.seq) }).from(policyAudit))[0]?.s ?? 0
    const after = (seq: number) =>
      admin
        .select()
        .from(policyAudit)
        .where(and(gt(policyAudit.seq, seq), inArray(policyAudit.kind, ["paused", "resumed"])))
        .orderBy(policyAudit.seq)

    /** How many sessions wait for the pause lock right now. */
    const waiters = async () => {
      const rows = (await admin.execute(sql`
      select count(*)::int as n from pg_locks
      where locktype = 'advisory' and not granted
        and objsubid = 1
        and objid::bigint = (hashtext('hq.pause')::bigint & 4294967295)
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
      const locks = [
        ...(await admin.execute(
          sql`select granted, pid, objid, database from pg_locks where locktype = 'advisory'`,
        )),
      ]
      throw new Error(
        `gave up waiting for ${what}: ${JSON.stringify(locks)} waiters=${await waiters()}`,
      )
    }
    const waitForWaiters = (n: number) =>
      until(`${n} session(s) queued behind the pause lock`, async () => (await waiters()) >= n)

    /** A transaction that takes the pause lock, does `work` while holding it, and holds it until released. */
    const hold = async (
      c: typeof admin,
      mode: "exclusive" | "shared",
      work?: (tx: Tx) => Promise<void>,
    ) => {
      let release!: () => void
      let locked!: () => void
      const gate = new Promise<void>((r) => {
        release = r
      })
      const ready = new Promise<void>((r) => {
        locked = r
      })
      const done = c.transaction(async (tx) => {
        await tx.execute(
          mode === "exclusive"
            ? sql`select pg_advisory_xact_lock(hashtext('hq.pause'))`
            : sql`select pg_advisory_xact_lock_shared(hashtext('hq.pause'))`,
        )
        await work?.(tx)
        locked()
        await gate
      })
      await Promise.race([ready, done])
      return { release, done }
    }
    const foreignRow = (tx: Tx, kind: "paused" | "resumed", actor: string) =>
      tx.insert(policyAudit).values({ at: T0, kind, actorType: "founder", actorId: actor })

    /** Start a call, wait for it to queue behind the held lock, and check it has not answered. Returns `{ call }`. */
    const queued = async <T>(start: () => Promise<T>, nth: number) => {
      let answered = false
      const call = start().then((v) => {
        answered = true
        return v
      })
      await waitForWaiters(nth)
      // the lock is still held and Postgres lists this session as waiting: it cannot have answered
      expect(answered).toBe(false)
      // wrapped: returning the promise itself from an async function would wait for it
      return { call }
    }

    it("a pause waits for the exclusive lock and reads the state after it: a pause committed meanwhile makes it changed false", async () => {
      await resumeAgents(admin, { founderId: who("setup"), now: T0 })
      const start = await lastSeq()
      const held = await hold(client(0), "exclusive", (tx) =>
        foreignRow(tx, "paused", who("other")).then(() => undefined),
      )
      let reply: Awaited<ReturnType<typeof pauseAgents>>
      try {
        const { call } = await queued(
          () => pauseAgents(client(1), { founderId: who("late"), now: at(5) }),
          1,
        )
        held.release()
        await held.done
        reply = await call
      } finally {
        held.release()
      }
      expect(reply).toEqual({ paused: true, since: T0, by: who("other"), changed: false })
      const rows = await after(start)
      expect(rows.map((r) => [r.kind, r.actorId])).toEqual([["paused", who("other")]])
      expect(await readPause(admin)).toMatchObject({ paused: true, by: who("other") })
    })

    it("a resume waits for the exclusive lock and reads the state after it: a resume committed meanwhile makes it changed false", async () => {
      await pauseAgents(admin, { founderId: who("setup"), now: T0 })
      const start = await lastSeq()
      const held = await hold(client(0), "exclusive", (tx) =>
        foreignRow(tx, "resumed", who("other")).then(() => undefined),
      )
      let reply: Awaited<ReturnType<typeof resumeAgents>>
      try {
        const { call } = await queued(
          () => resumeAgents(client(1), { founderId: who("late"), now: at(5) }),
          1,
        )
        held.release()
        await held.done
        reply = await call
      } finally {
        held.release()
      }
      expect(reply).toEqual({ paused: false, changed: false })
      expect((await after(start)).map((r) => [r.kind, r.actorId])).toEqual([
        ["resumed", who("other")],
      ])
      expect(await readPause(admin)).toMatchObject({ paused: false })
    })

    it("a pause and a resume at once: each reply matches readPause at its own commit and the end state is the later commit's", async () => {
      await resumeAgents(admin, { founderId: who("setup"), now: T0 })
      const start = await lastSeq()
      const held = await hold(client(0), "exclusive")
      let pause: Awaited<ReturnType<typeof pauseAgents>>
      let resume: Awaited<ReturnType<typeof resumeAgents>>
      try {
        // the pause queues first and carries the LATER clock; the resume queues second with an earlier one
        const p = await queued(
          () => pauseAgents(client(1), { founderId: who("p"), now: at(100) }),
          1,
        )
        const r = await queued(
          () => resumeAgents(client(2), { founderId: who("r"), now: at(1) }),
          2,
        )
        held.release()
        await held.done
        ;[pause, resume] = await Promise.all([p.call, r.call])
      } finally {
        held.release()
      }
      // commit order was pause then resume: the pause found it resumed, the resume then found it paused
      expect(pause).toMatchObject({ paused: true, changed: true, by: who("p") })
      expect(resume).toEqual({ paused: false, changed: true })
      expect((await after(start)).map((r) => r.kind)).toEqual(["paused", "resumed"])
      // the end state is the later commit's, whatever the clocks say
      expect(await readPause(admin)).toEqual({ paused: false, since: null, by: null, note: null })
    })

    it("the same pair queued the other way round ends paused, and the replies say so", async () => {
      await resumeAgents(admin, { founderId: who("setup"), now: T0 })
      const start = await lastSeq()
      const held = await hold(client(0), "exclusive")
      let pause: Awaited<ReturnType<typeof pauseAgents>>
      let resume: Awaited<ReturnType<typeof resumeAgents>>
      try {
        const r = await queued(
          () => resumeAgents(client(1), { founderId: who("r"), now: at(100) }),
          1,
        )
        const p = await queued(() => pauseAgents(client(2), { founderId: who("p"), now: at(1) }), 2)
        held.release()
        await held.done
        ;[resume, pause] = await Promise.all([r.call, p.call])
      } finally {
        held.release()
      }
      expect(resume).toEqual({ paused: false, changed: false })
      expect(pause).toMatchObject({ paused: true, changed: true, since: at(1), by: who("p") })
      expect((await after(start)).map((r) => r.kind)).toEqual(["paused"])
      expect(await readPause(admin)).toMatchObject({ paused: true, by: who("p") })
    })

    it("two concurrent pauses write one row and exactly one reply has changed true", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        await resumeAgents(admin, { founderId: who("setup"), now: T0 })
        const start = await lastSeq()
        const replies = await Promise.all(
          [0, 1, 2, 3].map((i) => pauseAgents(client(i), { founderId: who(`p${i}`), now: T0 })),
        )
        expect(
          replies.filter((r) => r.changed),
          `round ${round}`,
        ).toHaveLength(1)
        const rows = await after(start)
        expect(
          rows.map((r) => r.kind),
          `round ${round}`,
        ).toEqual(["paused"])
        const winner = replies.find((r) => r.changed)
        for (const r of replies) expect(r.by, `round ${round}`).toBe(winner?.by)
      }
    })

    it("a burst of pauses and resumes alternates by seq, starts opposite to the state it met, and every changed reply is one row", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const startState = (await readPause(admin)).paused
        const start = await lastSeq()
        // 2 pauses and 2 resumes, the clocks deliberately not in any order
        const calls = [
          () => pauseAgents(client(0), { founderId: who("a"), now: at(40 - round) }),
          () => resumeAgents(client(1), { founderId: who("b"), now: at(30) }),
          () => pauseAgents(client(2), { founderId: who("c"), now: at(10) }),
          () => resumeAgents(client(3), { founderId: who("d"), now: at(20 + round) }),
        ]
        const replies = await Promise.all(calls.map((c) => c()))
        const rows = await after(start)
        const kinds = rows.map((r) => r.kind)
        // each new row is the opposite of the one before it (the first, of the state at the start)
        let paused = startState
        for (const kind of kinds) {
          expect(kind, `round ${round}: ${kinds.join(",")}`).toBe(paused ? "resumed" : "paused")
          paused = !paused
        }
        expect(replies.filter((r) => r.changed).length, `round ${round}`).toBe(rows.length)
        const state = await readPause(admin)
        expect(state.paused, `round ${round}`).toBe(paused)
        // the first pause or resume to commit always changes something, so a burst writes a row
        expect(rows.length).toBeGreaterThanOrEqual(1)
      }
    })

    it("a guard holding the shared lock delays a pause until it commits, and two guards do not wait for each other", async () => {
      await resumeAgents(admin, { founderId: who("setup"), now: T0 })
      const start = await lastSeq()
      // a guard (the start door's form): shared lock, then the state it reads is the one it acts on
      let guardRead: Awaited<ReturnType<typeof readPause>> | undefined
      const guard = await hold(client(0), "shared", async (tx) => {
        guardRead = await readPause(tx)
      })
      let reply: Awaited<ReturnType<typeof pauseAgents>>
      try {
        // a second guard takes the shared lock while the first holds it: nobody queues
        await client(2).transaction(async (tx) => {
          await lockPauseShared(tx)
          expect((await readPause(tx)).paused).toBe(false)
        })
        expect(await waiters()).toBe(0)
        const { call } = await queued(
          () => pauseAgents(client(1), { founderId: who("p"), now: at(3) }),
          1,
        )
        // while the guard holds, the pause has written nothing
        expect(await after(start)).toHaveLength(0)
        guard.release()
        await guard.done
        reply = await call
      } finally {
        guard.release()
      }
      expect(guardRead?.paused).toBe(false)
      expect(reply).toMatchObject({ paused: true, changed: true })
      expect((await after(start)).map((r) => r.kind)).toEqual(["paused"])
    })

    it("a guard that asks for the shared lock waits for a pause in flight and reads the committed pause", async () => {
      await resumeAgents(admin, { founderId: who("setup"), now: T0 })
      const held = await hold(client(0), "exclusive", (tx) =>
        foreignRow(tx, "paused", who("other")).then(() => undefined),
      )
      let seen: Awaited<ReturnType<typeof readPause>>
      try {
        const { call } = await queued(
          () =>
            client(1).transaction(async (tx) => {
              await lockPauseShared(tx)
              return readPause(tx)
            }),
          1,
        )
        held.release()
        await held.done
        seen = await call
      } finally {
        held.release()
      }
      // the guard cannot act on a read that predates a committed pause
      expect(seen).toMatchObject({ paused: true, by: who("other") })
    })
  },
)
