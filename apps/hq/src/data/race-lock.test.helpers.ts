// Test-only: the real-Postgres race files that call the attempt doors or pause the agents share one
// database, and `vitest run` starts files at once. A pause is global and the doors now read it, so a
// file that pauses (pause-race, attempts-day-race) would refuse another file's starts (attempts-race).
// Each of those files takes this ONE session-level advisory lock for the whole file, so they run one
// at a time whatever order or parallelism the runner picks, and it works the same in CI, where one
// service database is shared. The lock is held on its own reserved connection, never inside a test's
// transaction.
import type { Database } from "@proof/db"
import { and, gte, lt, sql } from "drizzle-orm"

import { attempts } from "../db/schema"

type Postgres = {
  reserve(): Promise<{ unsafe(sql: string): PromiseLike<unknown>; release(): void }>
}

const LOCK = "select pg_advisory_lock(hashtext('hq.test.real_db_race_files'))"
const UNLOCK = "select pg_advisory_unlock(hashtext('hq.test.real_db_race_files'))"

/** Wait for the lock and hold it; the returned function releases it. Give `beforeAll` a long timeout. */
export async function takeRaceFileLock(client: Postgres): Promise<() => Promise<void>> {
  const connection = await client.reserve()
  await connection.unsafe(LOCK)
  return async () => {
    try {
      await connection.unsafe(UNLOCK)
    } finally {
      connection.release()
    }
  }
}

/** How long a file may wait for the other race files before its own tests start. */
export const RACE_LOCK_TIMEOUT_MS = 300_000

const DAY_MS = 86_400_000

/**
 * Noon of a UTC day in `[fromYear, fromYear + 100)` that holds no attempt at all. The doors charge a
 * day's attempts to the day of the call's clock, the rows of a race file stay in its throwaway
 * database for good, and a random day alone could meet the full day of an earlier run: so a day is
 * looked at before it is used, and a second file takes a different century (the first file's days
 * are never the second's).
 */
export async function emptyUtcDay(db: Database, fromYear: number): Promise<Date> {
  for (let tries = 0; tries < 50; tries += 1) {
    const from = Date.UTC(fromYear, 0, 1) + Math.floor(Math.random() * 36_500) * DAY_MS
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(attempts)
      .where(
        and(
          gte(attempts.createdAt, new Date(from)),
          lt(attempts.createdAt, new Date(from + DAY_MS)),
        ),
      )
    if ((row?.n ?? 0) === 0) return new Date(from + 12 * 3_600_000)
  }
  throw new Error(
    "no empty UTC day found in the century: the throwaway database is full of attempts",
  )
}
