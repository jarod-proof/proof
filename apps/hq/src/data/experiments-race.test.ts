import { createDb } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, eq, inArray, max } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { autonomyPolicies, experimentEvents, experiments } from "../db/schema"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { LIVE_EXPERIMENT_STATUSES, MAX_OPEN_EXPERIMENTS } from "../tuning/constants"
import { decideExperiment, startExperiment } from "./experiments"
import { buildEnforcement, readPolicy } from "./policy"
import { RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"

// Two starts, or a keep and a revert, on one experiment must have one winner. That is decided inside
// Postgres (the advisory locks `hq.experiment_start` and `hq.experiment:<id>`, always taken before
// the policy lock, and the status re-read inside them), and PGlite has one connection and cannot
// show two transactions interleaving: on it removing a lock passes every test. So this needs real
// Postgres and real, separate connections: a worktree's database (`pnpm wt new` makes
// `proof_wt_<name>`, migrated with hq's tables; run it through `mise exec` so DATABASE_URL is the
// worktree's) or HQ_TEST_DATABASE_URL, and only one named `*_wt_*` or `*_test`. Anywhere else it is
// skipped. The policy tables are append-only, so every run leaves its versions in the throwaway
// database: nothing here assumes the store is empty, and every experiment a test leaves is ended.
const dbName = (url: string | undefined) => (url ? new URL(url).pathname.slice(1) : "")
const explicitUrl = process.env.HQ_TEST_DATABASE_URL
const ambientUrl = process.env.DATABASE_URL
const realUrl = /(_wt_|_test$)/.test(dbName(explicitUrl))
  ? explicitUrl
  : /_wt_/.test(dbName(ambientUrl))
    ? ambientUrl
    : undefined
const REAL = realUrl !== undefined

const CLIENTS = 5
const ENFORCED = buildEnforcement(true)
const ENFORCEMENT = {
  ...ENFORCED,
  turnLimit: "enforced" as const,
  timeoutMinutes: "enforced" as const,
}
const PATHS = [
  "attempts.perDay",
  "attempts.perItem",
  "attempts.turnLimit",
  "attempts.timeoutMinutes",
  "headroomReservePercent",
] as const

describe.skipIf(!REAL)(
  `experiments under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients = REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [ReturnType<typeof createDb>]
    const client = (i: number) => clients[i % CLIENTS] as typeof admin
    const run = crypto.randomUUID().slice(0, 8)
    const founder = `race-${run}`
    const now = new Date("2026-11-17T12:00:00Z")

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
    const live = async () =>
      (
        await admin
          .select()
          .from(experiments)
          .where(inArray(experiments.status, [...LIVE_EXPERIMENT_STATUSES]))
      ).length
    const valueAt = (path: string, policy: Awaited<ReturnType<typeof readPolicy>>["policy"]) => {
      const [a, b] = path.split(".")
      const v = (
        b === undefined
          ? policy[a as "headroomReservePercent"]
          : (policy as never)[a as never][b as never]
      ) as number
      return v
    }
    /**
     * A change of `path` that validatePolicy accepts whatever an earlier run left there. The bounds
     * (policy/constants.ts) are perItem 1-10, perDay 1-200, turnLimit 1-200, timeoutMinutes 1-120 and
     * headroomReservePercent 0-90. A value above 3 steps down by 1 (`after`) or 2 (`other`), so it
     * never goes under 2; a value of 3 or less steps up by 1 or 2, so it never goes over 5. Every
     * round therefore stays inside every bound, and `after` and `other` always differ from the
     * current value and from each other.
     */
    const changeOf = async (path: (typeof PATHS)[number]) => {
      const cur = valueAt(path, (await readPolicy(admin)).policy)
      const down = cur > 3
      return { path, after: down ? cur - 1 : cur + 1, other: down ? cur - 2 : cur + 2 }
    }
    const startOn = (
      i: number,
      path: (typeof PATHS)[number],
      change: { path: string; after: number },
    ) =>
      startExperiment(client(i), {
        founderId: founder,
        draft: {
          title: `Race ${path}`,
          hypothesis: "a race",
          changes: [{ path: change.path, after: change.after }],
          primaryMetric: "changeFailRate",
          guardrails: [{ id: "changeFailRate" }],
          window: { kind: "items", n: 15 },
        },
        now,
        decisions: FOUNDER_DECISIONS,
        enforcement: ENFORCEMENT,
      })
    const decideOn = (i: number, experimentId: string, decision: "keep" | "revert") =>
      decideExperiment(client(i), {
        experimentId,
        decision,
        founderId: founder,
        now,
        decisions: FOUNDER_DECISIONS,
      })
    const codeOf = (r: { ok: false; error: unknown }) => (r.error as AppError).code

    it("two starts on one path make one experiment, one CONFLICT and one policy version", async () => {
      for (let round = 0; round < 6; round += 1) {
        await endEverything()
        const before = await newestVersion()
        const change = await changeOf("attempts.perDay")
        const results = await Promise.all([
          settle(startOn(0, "attempts.perDay", change)),
          settle(startOn(1, "attempts.perDay", { path: change.path, after: change.other })),
        ])
        expect(
          results.filter((r) => r.ok),
          `round ${round}`,
        ).toHaveLength(1)
        const lost = results.find((r) => !r.ok)
        expect(lost && !lost.ok && codeOf(lost), `round ${round}`).toBe("CONFLICT")
        expect(await live(), `round ${round}`).toBe(1)
        expect(await newestVersion(), `round ${round}`).toBe(before + 1)
      }
    })

    it("five starts on five different paths never leave more than three live, and the others are CONFLICT (several rounds)", async () => {
      for (let round = 0; round < 5; round += 1) {
        await endEverything() // each round starts with no live experiment
        const before = await newestVersion()
        const changes = await Promise.all(PATHS.map((p) => changeOf(p)))
        const results = await Promise.all(
          PATHS.map((p, i) => settle(startOn(i, p, changes[i] as never))),
        )
        const won = results.filter((r) => r.ok)
        expect(won, `round ${round}`).toHaveLength(MAX_OPEN_EXPERIMENTS)
        for (const r of results) if (!r.ok) expect(codeOf(r), `round ${round}`).toBe("CONFLICT")
        expect(await live(), `round ${round}`).toBe(MAX_OPEN_EXPERIMENTS)
        // every winner saved exactly one version and the versions stay consecutive
        expect(await newestVersion(), `round ${round}`).toBe(before + MAX_OPEN_EXPERIMENTS)
      }
    })

    it("a keep racing a revert on one awaiting experiment leaves one terminal status and never both", async () => {
      for (let round = 0; round < 6; round += 1) {
        await endEverything()
        const started = await startOn(0, "attempts.perDay", await changeOf("attempts.perDay"))
        await admin
          .update(experiments)
          .set({ status: "awaiting_founder" })
          .where(eq(experiments.id, started.experimentId))
        const before = await newestVersion()
        const results = await Promise.all([
          settle(decideOn(0, started.experimentId, "keep")),
          settle(decideOn(1, started.experimentId, "revert")),
        ])
        expect(
          results.filter((r) => r.ok),
          `round ${round}`,
        ).toHaveLength(1)
        const lost = results.find((r) => !r.ok)
        expect(lost && !lost.ok && codeOf(lost), `round ${round}`).toBe("CONFLICT")
        const [row] = await admin
          .select()
          .from(experiments)
          .where(eq(experiments.id, started.experimentId))
        expect(["kept", "reverted"], `round ${round}`).toContain(row?.status)
        const events = await admin
          .select()
          .from(experimentEvents)
          .where(
            and(
              eq(experimentEvents.experimentId, started.experimentId),
              inArray(experimentEvents.kind, ["kept", "reverted"]),
            ),
          )
        expect(events, `round ${round}`).toHaveLength(1)
        // a revert wins with one restoring version; a keep with none
        expect(await newestVersion(), `round ${round}`).toBe(
          before + (row?.status === "reverted" ? 1 : 0),
        )
      }
    })

    it("two reverts of one experiment make one restoring version", async () => {
      await endEverything()
      const started = await startOn(0, "attempts.perDay", await changeOf("attempts.perDay"))
      const before = await newestVersion()
      const results = await Promise.all([
        settle(decideOn(0, started.experimentId, "revert")),
        settle(decideOn(1, started.experimentId, "revert")),
        settle(decideOn(2, started.experimentId, "revert")),
      ])
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      for (const r of results) if (!r.ok) expect(codeOf(r)).toBe("CONFLICT")
      expect(await newestVersion()).toBe(before + 1)
    })
  },
)
