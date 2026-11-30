import { createDb } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, count, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { readinessProbeRequests, readinessResults, readinessSetups, workItems } from "../db/schema"
import { RACE_LOCK_TIMEOUT_MS, takeRaceFileLock } from "./race-lock.test.helpers"
import { recordResults, requestProbe, requestSetup } from "./readiness"

// Two things are decided inside Postgres and PGlite's one connection cannot show either:
//  1. one open setup per (repo, check, journey): two requests at once have one winner and one
//     CONFLICT, and the loser leaves no work item behind (the setup advisory lock);
//  2. the first fulfilment of a probe request wins: concurrent recordings all succeed, the request is
//     fulfilled once, at the first committer's clock (UPDATE ... WHERE fulfilled_at IS NULL: the
//     trigger refuses a second fulfilment, so a recording that touched an already fulfilled row would
//     fail and roll its results back).
// The readiness tables are append-only, so the rows stay in the throwaway database: the file uses
// two fixed repos (hq caps the repos that have results at five), journey ids unique to this run and
// round, and the real clock. Anywhere but a worktree's own database it is skipped.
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
const SETUP_REPO = "race-a7/setup"
const FULFIL_REPO = "race-a7/fulfil"

describe.skipIf(!REAL)(
  `readiness under real concurrency (real Postgres: ${dbName(realUrl)})`,
  () => {
    const clients = REAL && realUrl ? Array.from({ length: CLIENTS }, () => createDb(realUrl)) : []
    const [admin] = clients as [ReturnType<typeof createDb>]
    const client = (i: number) => clients[i % CLIENTS] as typeof admin
    const run = crypto.randomUUID().slice(0, 8)
    const founder = `race-${run}`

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

    // A strictly increasing real clock, so each round's results are the newest the repo has.
    let last = Date.now()
    const tick = () => {
      last = Math.max(Date.now(), last + 1)
      return new Date(last)
    }

    it("two setup requests for one (repo, check, journey) at once have one winner and one CONFLICT, and the loser leaves no work item", async () => {
      await requestProbe(admin, { repo: SETUP_REPO, founderId: founder, now: tick() })
      const agent = { type: "agent" as const, id: `agent-${run}`, via: "key" as const }
      for (let round = 0; round < ROUNDS; round += 1) {
        const journeyId = `r${run}-${round}`
        await recordResults(admin, {
          repo: SETUP_REPO,
          recorder: agent,
          now: tick(),
          results: [
            {
              checkId: "e2e_core_journeys",
              status: "partial",
              detail: "one journey",
              evidence: [],
              data: { journeys: [{ id: journeyId, covered: false }] },
            },
          ],
        })
        const items = async () =>
          (
            await admin.select({ n: count() }).from(workItems).where(eq(workItems.repo, SETUP_REPO))
          )[0]?.n ?? 0
        const itemsBefore = await items()
        const results = await Promise.all(
          Array.from({ length: CLIENTS }, (_, i) =>
            settle(
              requestSetup(client(i), {
                repo: SETUP_REPO,
                checkId: "e2e_core_journeys",
                journeyId,
                founderId: founder,
                dispatchMode: "label",
                now: tick(),
              }),
            ),
          ),
        )
        const won = results.filter((r) => r.ok)
        expect(
          won,
          `round ${round}: ${results.map((r) => (r.ok ? "ok" : String((r.error as Error).message))).join(" | ")}`,
        ).toHaveLength(1)
        for (const r of results) {
          if (!r.ok) {
            expect(r.error, `round ${round}`).toBeInstanceOf(AppError)
            expect((r.error as AppError).code, `round ${round}`).toBe("CONFLICT")
          }
        }
        const rows = await admin
          .select()
          .from(readinessSetups)
          .where(
            and(
              eq(readinessSetups.repo, SETUP_REPO),
              eq(readinessSetups.checkId, "e2e_core_journeys"),
              eq(readinessSetups.journeyId, journeyId),
            ),
          )
        expect(rows, `round ${round}`).toHaveLength(1)
        expect(await items(), `round ${round}`).toBe(itemsBefore + 1)
      }
    })

    it("concurrent recordings against one pending probe request all succeed and the request is fulfilled once, at the first committer's clock", async () => {
      const agent = { type: "agent" as const, id: `agent-${run}`, via: "key" as const }
      for (let round = 0; round < ROUNDS; round += 1) {
        // A request an aborted run left pending is the request asked for (one is pending per repo):
        // the clocks and the lookup follow the `requestedAt` hq answers with, not this round's tick.
        const { requestedAt: asked } = await requestProbe(admin, {
          repo: FULFIL_REPO,
          founderId: founder,
          now: tick(),
        })
        const clocks = Array.from(
          { length: CLIENTS },
          (_, i) => new Date(asked.getTime() + 1000 * (i + 1)),
        )
        const resultsBefore =
          (
            await admin
              .select({ n: count() })
              .from(readinessResults)
              .where(eq(readinessResults.repo, FULFIL_REPO))
          )[0]?.n ?? 0
        const results = await Promise.all(
          clocks.map((now, i) =>
            settle(
              recordResults(client(i), {
                repo: FULFIL_REPO,
                recorder: agent,
                now,
                results: [
                  {
                    checkId: "one_command",
                    status: "pass",
                    detail: `round ${round}`,
                    evidence: [],
                  },
                ],
              }),
            ),
          ),
        )
        const failed = results.flatMap((r) => (r.ok ? [] : [String((r.error as Error).message)]))
        expect(failed, `round ${round}`).toEqual([])
        const requests = await admin
          .select()
          .from(readinessProbeRequests)
          .where(
            and(
              eq(readinessProbeRequests.repo, FULFIL_REPO),
              eq(readinessProbeRequests.requestedAt, asked),
            ),
          )
        expect(requests, `round ${round}`).toHaveLength(1)
        const fulfilled = requests[0]?.fulfilledAt
        expect(fulfilled, `round ${round}`).toBeInstanceOf(Date)
        expect(
          clocks.map((c) => c.getTime()),
          `round ${round}`,
        ).toContain(fulfilled?.getTime())
        expect((fulfilled as Date).getTime(), `round ${round}`).toBeGreaterThanOrEqual(
          asked.getTime(),
        )
        const resultsAfter =
          (
            await admin
              .select({ n: count() })
              .from(readinessResults)
              .where(eq(readinessResults.repo, FULFIL_REPO))
          )[0]?.n ?? 0
        expect(resultsAfter - resultsBefore, `round ${round}`).toBe(CLIENTS)
      }
    })
  },
)
