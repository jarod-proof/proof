import { createDb } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, eq, gt, inArray, max, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  autonomyPolicies,
  experimentEvents,
  experiments,
  policyAudit,
  workItemEvents,
  workItems,
} from "../db/schema"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { LIVE_EXPERIMENT_STATUSES } from "../tuning/constants"
import { runExperimentSweep } from "./experiment-sweep"
import { decideExperiment, experimentLockKey, startExperiment } from "./experiments"
import { buildEnforcement, POLICY_LOCK_KEY, readPolicy } from "./policy"
import { RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"

// Two sweeps on one tripped experiment, or a founder's revert and a sweep, must make ONE revert.
// That is decided inside Postgres (the advisory lock `hq.experiment:<id>`, taken before the policy
// lock, and the status re-read inside it), and PGlite has one connection and cannot show two
// transactions interleaving: on it removing the lock or the re-read passes the race. So this needs
// real Postgres and real, separate connections: a worktree's database (`pnpm wt new` makes
// `proof_wt_<name>`; run it through `mise exec` so DATABASE_URL is the worktree's) or
// HQ_TEST_DATABASE_URL, and only one named `*_wt_*` or `*_test`. Anywhere else it is skipped. The
// policy tables are append-only, so every run leaves its versions in the throwaway database:
// nothing here assumes the store is empty, and every experiment a test leaves is ended.
const dbName = (url: string | undefined) => (url ? new URL(url).pathname.slice(1) : "")
const explicitUrl = process.env.HQ_TEST_DATABASE_URL
const ambientUrl = process.env.DATABASE_URL
const realUrl = /(_wt_|_test$)/.test(dbName(explicitUrl))
  ? explicitUrl
  : /_wt_/.test(dbName(ambientUrl))
    ? ambientUrl
    : undefined
const REAL = realUrl !== undefined

// 0 the admin (setup, polling), 1 and 2 the two callers, 3 the connection that holds a lock
const CLIENTS = 4
const DAY = 86_400_000
const HOUR = 3_600_000

describe.skipIf(!REAL)(
  `the experiment sweep under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients = REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [ReturnType<typeof createDb>]
    const client = (i: number) => clients[i % CLIENTS] as typeof admin
    const run = crypto.randomUUID().slice(0, 8)
    const founder = `race-sweep-${run}`
    const ENFORCEMENT = buildEnforcement(true)

    let releaseRaceLock: () => Promise<void> = async () => {}
    const endEverything = () =>
      admin
        .update(experiments)
        .set({ status: "superseded" })
        .where(inArray(experiments.status, [...LIVE_EXPERIMENT_STATUSES]))
    beforeAll(async () => {
      releaseRaceLock = await takeRaceFileLock(admin.$client)
      await endEverything() // a throwaway database may hold an earlier run's live rows
    }, RACE_LOCK_TIMEOUT_MS)
    afterAll(async () => {
      await endEverything()
      await releaseRaceLock()
      await Promise.all(clients.map((c) => c.$client.end()))
    })

    const settle = <T>(p: Promise<T>) =>
      p.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    const newestVersion = async () =>
      (await admin.select({ v: max(autonomyPolicies.version) }).from(autonomyPolicies))[0]?.v ?? 0
    const eventKinds = async (id: string) =>
      (
        await admin.select().from(experimentEvents).where(eq(experimentEvents.experimentId, id))
      ).map((e) => e.kind)

    /**
     * A day nobody else's rows touch (items and events stay in a throwaway database for good, and
     * the sweep measures every item with an event in its window): a random year in a far century.
     */
    const dayOfRound = () =>
      new Date(Date.UTC(2200, 0, 1) + Math.floor(Math.random() * 36_500) * DAY + 12 * HOUR)

    /** A narrowing of attempts.perDay that stays inside its bounds whatever an earlier run left. */
    const changeOf = async () => {
      const cur = (await readPolicy(admin)).policy.attempts.perDay
      return cur > 3 ? cur - 1 : cur + 1
    }

    /** A running experiment on attempts.perDay whose guardrail is tripped at `sweepAt`. */
    async function tripped(startedAt: Date) {
      await endEverything()
      const started = await startExperiment(client(0), {
        founderId: founder,
        draft: {
          title: "Race the sweep",
          hypothesis: "a race",
          changes: [{ path: "attempts.perDay", after: await changeOf() }],
          primaryMetric: "changeFailRate",
          guardrails: [{ id: "changeFailRate" }],
          window: { kind: "days", n: 7 },
        },
        now: startedAt,
        decisions: FOUNDER_DECISIONS,
        enforcement: ENFORCEMENT,
      })
      // three merges and one revert since the start: changeFailRate 33.3 over a limit of 10
      for (let i = 0; i < 3; i += 1) {
        const mergedAt = new Date(startedAt.getTime() + HOUR + i * 60_000)
        const id = crypto.randomUUID()
        const created = new Date(mergedAt.getTime() - 2 * HOUR)
        await admin.insert(workItems).values({
          id,
          title: `Race ${run} ${i}`,
          repo: "acme/web",
          source: "github_issue",
          state: "deploy",
          cycle: 1,
          createdByType: "system",
          createdById: "test",
          createdAt: created,
          updatedAt: created,
          stateChangedAt: created,
        })
        await admin.insert(workItemEvents).values({
          id: crypto.randomUUID(),
          itemId: id,
          at: mergedAt,
          kind: "transition",
          fromState: null,
          toState: "deploy",
          actorType: "system",
          actorId: "test",
          reason: "pull_request_merged",
          cycle: 1,
        })
        if (i === 0) {
          await admin.insert(workItemEvents).values({
            id: crypto.randomUUID(),
            itemId: id,
            at: new Date(mergedAt.getTime() + HOUR),
            kind: "revert_requested",
            fromState: null,
            toState: null,
            actorType: "founder",
            actorId: founder,
            reason: null,
            cycle: 1,
          })
        }
      }
      return { ...started, sweepAt: new Date(startedAt.getTime() + DAY) }
    }
    const sweepOn = (i: number, now: Date) =>
      runExperimentSweep(client(i), { now, decisions: FOUNDER_DECISIONS })

    it("two sweeps on one tripped experiment make one revert and one policy version", async () => {
      for (let round = 0; round < 6; round += 1) {
        const t = await tripped(dayOfRound())
        const before = await newestVersion()
        const [a, b] = await Promise.all([
          settle(sweepOn(0, t.sweepAt)),
          settle(sweepOn(1, t.sweepAt)),
        ])
        expect(a.ok && b.ok, `round ${round}`).toBe(true)
        const reverted = [a, b].flatMap((r) => (r.ok ? r.value.reverted : []))
        expect(reverted, `round ${round}`).toEqual([t.experimentId])
        const [row] = await admin
          .select()
          .from(experiments)
          .where(eq(experiments.id, t.experimentId))
        expect(row, `round ${round}`).toMatchObject({
          status: "reverted",
          decision: "reverted_guardrail",
        })
        expect(await newestVersion(), `round ${round}`).toBe(before + 1)
        const kinds = await eventKinds(t.experimentId)
        expect(
          kinds.filter((k) => k === "reverted"),
          `round ${round}`,
        ).toHaveLength(1)
        expect(
          kinds.filter((k) => k === "guardrail_tripped"),
          `round ${round}`,
        ).toHaveLength(1)
        expect(kinds, `round ${round}`).not.toContain("revert_failed")
      }
    })

    it("a founder's revert racing a sweep on one tripped experiment leaves one terminal status and one restoring version, and the founder's reverted_founder is never overwritten", async () => {
      for (let round = 0; round < 8; round += 1) {
        const t = await tripped(dayOfRound())
        const before = await newestVersion()
        const [swept, decided] = await Promise.all([
          settle(sweepOn(0, t.sweepAt)),
          settle(
            decideExperiment(client(1), {
              experimentId: t.experimentId,
              decision: "revert",
              founderId: founder,
              now: t.sweepAt,
              decisions: FOUNDER_DECISIONS,
            }),
          ),
        ])
        expect(swept.ok, `round ${round}`).toBe(true)
        const [row] = await admin
          .select()
          .from(experiments)
          .where(eq(experiments.id, t.experimentId))
        expect(row?.status, `round ${round}`).toBe("reverted")
        expect(await newestVersion(), `round ${round}`).toBe(before + 1)
        if (decided.ok) {
          // the founder got there first: the sweep stood aside and the founder's decision stands
          expect(row?.decision, `round ${round}`).toBe("reverted_founder")
          expect(row?.decidedBy, `round ${round}`).toBe(founder)
        } else {
          // the sweep got there first: the founder is told THAT, and the sweep's decision stands. The
          // message matters: a founder save made on an out-of-date policy version is a CONFLICT too
          // ("The policy changed since you loaded it"), and that is what a decision without its
          // experiment lock would usually get, so the code alone proves nothing.
          expect((decided.error as AppError).code, `round ${round}`).toBe("CONFLICT")
          expect((decided.error as AppError).message, `round ${round}`).toContain(
            "it cannot be reverted",
          )
          expect(row?.decision, `round ${round}`).toBe("reverted_guardrail")
        }
        const kinds = await eventKinds(t.experimentId)
        expect(
          kinds.filter((k) => k === "reverted"),
          `round ${round}`,
        ).toHaveLength(1)
        expect(kinds, `round ${round}`).not.toContain("revert_failed")
      }
    })

    // ---- forced interleavings --------------------------------------------------------------------
    //
    // The free-running tests above hit the races by chance. These force the order, so a missing lock
    // or a missing re-read cannot pass by luck. A connection (3) holds the policy lock, which both a
    // sweep's restore and a founder's revert need last; the test starts the first caller, waits until
    // Postgres (pg_locks) shows it holding `hq.experiment:<id>` and queued behind the policy lock,
    // starts the second, waits until it too is blocked, and only then lets the policy lock go. The
    // policy lock is held by an open transaction (pg_advisory_xact_lock), not a session lock taken
    // through a pool: the same blocking, released by commit, and never left held if a test dies.
    //
    // What each lock-removal mutant does to these rounds (run them on a `proof_wt_*` database before
    // Task 17; they cannot run on PGlite):
    //  - decide's lock removed (experiments.ts `decideExperiment`: no `lockExperiment`):
    //      sweep first: the founder is not blocked at the experiment lock. It reads the experiment
    //      `running` and the policy at version V, queues behind the sweep on the policy lock, and
    //      when the sweep commits (V + 1) its save is a CONFLICT "The policy changed since you
    //      loaded it": the message assertion ("it cannot be reverted") fails; the code alone would
    //      pass. Founder first: it never holds `hq.experiment:<id>`, so the wait for a holder that
    //      queues behind the policy lock gives up with the lock table in its message.
    //  - the sweep's lock removed (`lockExperiment` in `sweepOne`):
    //      sweep first: the sweep never holds the experiment lock, so the same wait gives up.
    //      Founder first: the sweep is not blocked at the experiment lock, reads `running`, queues
    //      for the policy lock and, once the founder has committed, its restore is refused (the
    //      founder's revert is a later version of the path) and the update of the now terminal row
    //      refuses to write: `evaluated` is 1, not 0, and the founder's reverted_founder stays.
    //  - the in-lock status re-read removed (`sweepOne` deciding on its first read):
    //      founder first: the sweep waits for the experiment lock, gets it after the founder's
    //      commit, but decides on the `running` row it read before: `evaluated` is 1, not 0. (Its
    //      restore is refused and the guarded update throws, so nothing is overwritten even then;
    //      the assertion is what shows the re-read gone.)
    const ROUNDS = 3
    const lockObjid = (key: string) => sql`(hashtext(${key})::bigint & 4294967295)`
    /** Per session, what it holds and what it waits for among this round's two advisory locks. */
    const sessions = async (experimentId: string) =>
      (await admin.execute(sql`
        select pid,
          bool_or(granted and objid::bigint = ${lockObjid(experimentLockKey(experimentId))}) as "holdsExperiment",
          bool_or(not granted and objid::bigint = ${lockObjid(experimentLockKey(experimentId))}) as "waitsExperiment",
          bool_or(not granted and objid::bigint = ${lockObjid(POLICY_LOCK_KEY)}) as "waitsPolicy"
        from pg_locks
        where locktype = 'advisory' and objsubid = 1
          and database = (select oid from pg_database where datname = current_database())
        group by pid
      `)) as unknown as {
        pid: number
        holdsExperiment: boolean
        waitsExperiment: boolean
        waitsPolicy: boolean
      }[]
    const until = async (
      what: string,
      experimentId: string,
      done: (s: Awaited<ReturnType<typeof sessions>>) => boolean,
    ) => {
      const deadline = Date.now() + 8000
      let seen: Awaited<ReturnType<typeof sessions>> = []
      while (Date.now() < deadline) {
        seen = await sessions(experimentId)
        if (done(seen)) return
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error(`gave up waiting for ${what}: ${JSON.stringify(seen)}`)
    }
    /** A transaction on its own connection that holds the policy lock until `release` is called. */
    const holdPolicyLock = async () => {
      let release!: () => void
      let locked!: () => void
      const gate = new Promise<void>((r) => {
        release = r
      })
      const ready = new Promise<void>((r) => {
        locked = r
      })
      const done = client(3).transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${POLICY_LOCK_KEY}))`)
        locked()
        await gate
      })
      await Promise.race([ready, done])
      return { release, done }
    }
    const lastAuditSeq = async () =>
      (await admin.select({ s: max(policyAudit.seq) }).from(policyAudit))[0]?.s ?? 0
    const refusalsSince = async (seq: number) =>
      admin
        .select()
        .from(policyAudit)
        .where(and(gt(policyAudit.seq, seq), eq(policyAudit.kind, "policy_refused")))
    const revert = (experimentId: string, now: Date) =>
      decideExperiment(client(2), {
        experimentId,
        decision: "revert",
        founderId: founder,
        now,
        decisions: FOUNDER_DECISIONS,
      })

    it("forced: a sweep holding the experiment lock and queued for the policy lock, then a founder's revert: the founder waits for the experiment lock, re-reads `reverted` and is told it cannot be reverted", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const t = await tripped(dayOfRound())
        const before = await newestVersion()
        const gate = await holdPolicyLock()
        try {
          const swept = settle(sweepOn(1, t.sweepAt))
          await until(
            "the sweep to hold the experiment lock and wait for the policy lock",
            t.experimentId,
            (rows) => rows.some((r) => r.holdsExperiment && r.waitsPolicy),
          )
          const decided = settle(revert(t.experimentId, t.sweepAt))
          await until(
            "the founder's revert to be blocked behind the sweep",
            t.experimentId,
            (rows) => rows.filter((r) => r.waitsExperiment || r.waitsPolicy).length >= 2,
          )
          gate.release()
          const [sweptResult, decidedResult] = [await swept, await decided]
          expect(sweptResult.ok, `round ${round}`).toBe(true)
          expect(sweptResult.ok ? sweptResult.value.reverted : null, `round ${round}`).toEqual([
            t.experimentId,
          ])
          expect(decidedResult.ok, `round ${round}`).toBe(false)
          const error = decidedResult.ok ? null : (decidedResult.error as AppError)
          expect(error?.code, `round ${round}`).toBe("CONFLICT")
          expect(error?.message, `round ${round}`).toContain("it cannot be reverted")
          const [row] = await admin
            .select()
            .from(experiments)
            .where(eq(experiments.id, t.experimentId))
          expect(row, `round ${round}`).toMatchObject({
            status: "reverted",
            decision: "reverted_guardrail",
            decidedBy: "system:tuning",
          })
          expect(await newestVersion(), `round ${round}`).toBe(before + 1)
          const kinds = await eventKinds(t.experimentId)
          expect(
            kinds.filter((k) => k === "reverted"),
            `round ${round}`,
          ).toHaveLength(1)
          expect(kinds, `round ${round}`).not.toContain("revert_failed")
        } finally {
          gate.release()
          await gate.done
        }
      }
    }, 120_000)

    it("forced: a founder's revert holding the experiment lock and queued for the policy lock, then a sweep: the sweep waits for the experiment lock, re-reads `reverted` and stands aside", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const t = await tripped(dayOfRound())
        const before = await newestVersion()
        const auditSeq = await lastAuditSeq()
        const gate = await holdPolicyLock()
        try {
          const decided = settle(revert(t.experimentId, t.sweepAt))
          await until(
            "the founder's revert to hold the experiment lock and wait for the policy lock",
            t.experimentId,
            (rows) => rows.some((r) => r.holdsExperiment && r.waitsPolicy),
          )
          const swept = settle(sweepOn(1, t.sweepAt))
          await until(
            "the sweep to be blocked behind the founder's revert",
            t.experimentId,
            (rows) => rows.filter((r) => r.waitsExperiment || r.waitsPolicy).length >= 2,
          )
          gate.release()
          const [sweptResult, decidedResult] = [await swept, await decided]
          expect(decidedResult.ok, `round ${round}`).toBe(true)
          expect(sweptResult.ok, `round ${round}`).toBe(true)
          // the sweep re-read `reverted` inside the lock: it looked at nothing and changed nothing
          expect(sweptResult.ok ? sweptResult.value : null, `round ${round}`).toMatchObject({
            evaluated: 0,
            reverted: [],
            revertFailed: [],
          })
          const [row] = await admin
            .select()
            .from(experiments)
            .where(eq(experiments.id, t.experimentId))
          expect(row, `round ${round}`).toMatchObject({
            status: "reverted",
            decision: "reverted_founder",
            decidedBy: founder,
          })
          expect(await newestVersion(), `round ${round}`).toBe(before + 1)
          const kinds = await eventKinds(t.experimentId)
          expect(
            kinds.filter((k) => k === "reverted"),
            `round ${round}`,
          ).toHaveLength(1)
          expect(kinds, `round ${round}`).not.toContain("revert_failed")
          expect(kinds, `round ${round}`).not.toContain("guardrail_tripped")
          expect(await refusalsSince(auditSeq), `round ${round}`).toHaveLength(0)
        } finally {
          gate.release()
          await gate.done
        }
      }
    }, 120_000)
  },
)
