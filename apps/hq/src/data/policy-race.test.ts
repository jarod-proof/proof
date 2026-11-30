import { createDb } from "@proof/db"
import { AppError } from "@proof/errors"
import { eq, max } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { autonomyPolicies, policyAudit } from "../db/schema"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { DEFAULT_POLICY } from "../policy/defaults"
import type { PolicyConfig } from "../policy/types"
import { readPolicy, savePolicy } from "./policy"
import { RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"

// Two saves of one baseVersion must have one winner and one CONFLICT. That is decided inside
// Postgres (the policy advisory lock, the baseVersion compare against the version read under it,
// and the primary key as the last backstop), and PGlite has one connection and cannot show two
// transactions interleaving: on it removing the lock or the compare passes every test. So this
// needs real Postgres and real, separate connections: a worktree's database (`pnpm wt new` makes
// `proof_wt_<name>`, migrated with hq's tables; run it through `mise exec` so DATABASE_URL is the
// worktree's) or HQ_TEST_DATABASE_URL, and only one named `*_wt_*` or `*_test`. The policy tables
// are append-only, so the rows stay in the throwaway database: every row it writes carries this
// run's own founder id, and it never assumes the store is empty. Anywhere else it is skipped.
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
const ROUNDS = 15

describe.skipIf(!REAL)(
  `policy saves under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients = REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [ReturnType<typeof createDb>]
    const run = crypto.randomUUID().slice(0, 8)
    const founder = `race-${run}`
    const now = new Date("2026-11-17T12:00:00Z")
    const client = (i: number) => clients[i % CLIENTS] as typeof admin

    // Taken for the whole file: it saves policy versions, which the attempt doors and the day's budget
    // read, and the other race files read the stored policy while they run.
    let releaseRaceLock: () => Promise<void> = async () => {}
    beforeAll(async () => {
      releaseRaceLock = await takeRaceFileLock(admin.$client)
    }, RACE_LOCK_TIMEOUT_MS)

    afterAll(async () => {
      await releaseRaceLock()
      await Promise.all(clients.map((c) => c.$client.end()))
    })

    const settle = <T>(p: Promise<T>) =>
      p.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )

    // Every candidate is the defaults with its own three numbers, so it is valid whatever the store
    // holds (a throwaway database keeps every earlier run's versions, and a mutant run may have
    // stored a policy no save would pass today) and differs from every other candidate of this run.
    let seq = Math.floor(Math.random() * 10_000)
    const candidate = (): PolicyConfig => {
      seq += 1
      const next = structuredClone(DEFAULT_POLICY)
      next.attempts.perDay = 1 + ((seq * 7) % 199)
      next.attempts.turnLimit = 1 + ((seq * 13) % 199)
      next.headroomReservePercent = seq % 91
      return next
    }
    /** The newest stored version, read straight from the table: whatever it holds, it need not read. */
    const newestVersion = async () =>
      (await admin.select({ v: max(autonomyPolicies.version) }).from(autonomyPolicies))[0]?.v ?? 0

    const mine = () =>
      admin.select().from(autonomyPolicies).where(eq(autonomyPolicies.createdBy, founder))
    const refused = async () =>
      (await admin.select().from(policyAudit).where(eq(policyAudit.kind, "policy_refused"))).length
    const savedBy = async () =>
      (await admin.select().from(policyAudit).where(eq(policyAudit.kind, "policy_saved"))).filter(
        (r) => r.actorId === founder,
      ).length

    const saveFrom = (i: number, baseVersion: number, policy: unknown) =>
      savePolicy(client(i), {
        baseVersion,
        policy,
        founderId: founder,
        decisions: FOUNDER_DECISIONS,
        now,
      })

    it("two saves of one baseVersion have one winner and one CONFLICT", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const base = await newestVersion()
        const refusedBefore = await refused()
        const winnersBefore = (await mine()).length
        const [a, b] = await Promise.all([
          settle(saveFrom(0, base, candidate())),
          settle(saveFrom(1, base, candidate())),
        ])
        const results = [a, b]
        const won = results.filter((r) => r.ok)
        const lost = results.filter((r) => !r.ok)
        expect(won, `round ${round}`).toHaveLength(1)
        expect(lost, `round ${round}`).toHaveLength(1)
        const error = (lost[0] as { error: unknown }).error
        expect(error, `round ${round}`).toBeInstanceOf(AppError)
        expect((error as AppError).code, `round ${round}`).toBe("CONFLICT")
        expect((won[0] as { value: { version: number } }).value.version).toBe(base + 1)
        // the loser wrote nothing at all: no version, no policy_refused row
        expect((await mine()).length).toBe(winnersBefore + 1)
        expect(await refused()).toBe(refusedBefore)
        expect(await newestVersion()).toBe(base + 1)
      }
      expect(await savedBy()).toBe((await mine()).length)
    })

    it("four saves of one baseVersion have one winner and three CONFLICTs, and the stored policy is the winner's", async () => {
      const base = await newestVersion()
      const candidates = [candidate(), candidate(), candidate(), candidate()]
      const results = await Promise.all(
        candidates.map((policy, i) => settle(saveFrom(i, base, policy))),
      )
      const won = results.flatMap((r, i) => (r.ok ? [i] : []))
      expect(won).toHaveLength(1)
      for (const r of results) {
        if (!r.ok) expect((r.error as AppError).code).toBe("CONFLICT")
      }
      const stored = await readPolicy(admin)
      expect(stored.version).toBe(base + 1)
      expect(stored.policy).toEqual(candidates[won[0] as number])
    })

    it("versions stay consecutive under a burst of saves that each start from a fresh read", async () => {
      const start = await newestVersion()
      let landed = 0
      for (let round = 0; round < 5; round += 1) {
        const base = await newestVersion()
        const outcomes = await Promise.all(
          [0, 1, 2].map((i) => settle(saveFrom(i, base, candidate()))),
        )
        landed += outcomes.filter((o) => o.ok).length
      }
      const end = await newestVersion()
      expect(end).toBe(start + landed)
      const all = await admin.select({ v: autonomyPolicies.version }).from(autonomyPolicies)
      const set = new Set(all.map((r) => r.v))
      for (let v = 1; v <= end; v += 1) expect(set.has(v), `version ${v}`).toBe(true)
    })

    it("a refusal made on one connection is readable from another", async () => {
      const base = await newestVersion()
      const before = await refused()
      const bad = candidate()
      bad.autonomy.sentry = "auto_merge"
      const result = await settle(saveFrom(2, base, bad))
      expect(result.ok).toBe(false)
      expect((result as { error: AppError }).error.code).toBe("BAD_REQUEST")
      expect(await refused()).toBe(before + 1)
      expect(await newestVersion()).toBe(base)
    })
  },
)
