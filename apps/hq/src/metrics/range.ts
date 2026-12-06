// Ranges are half-open [from, to) like get_digest, `to` is `now`, and buckets are UTC. Pure: the
// caller passes `now`.
import type { SdlcRange } from "./constants"
import type { RangeBounds } from "./types"

const HOUR = 3_600_000
const DAY = 24 * HOUR

const startOfUtcHour = (d: Date) => Math.floor(d.getTime() / HOUR) * HOUR
const startOfUtcDay = (d: Date) => Math.floor(d.getTime() / DAY) * DAY

/**
 * 24h: the 24 whole UTC hours ending with the hour of `now`; 7d and 30d: the 7 or 30 whole UTC
 * days ending with the day of `now`. The last bucket is the partial one that holds `now`. The
 * previous period is the same number of whole buckets before `from`.
 */
export function rangeBounds(range: SdlcRange, now: Date): RangeBounds {
  const bucketMs = range === "24h" ? HOUR : DAY
  const buckets = range === "24h" ? 24 : range === "7d" ? 7 : 30
  const start = range === "24h" ? startOfUtcHour(now) : startOfUtcDay(now)
  const from = start - (buckets - 1) * bucketMs
  return {
    from: new Date(from),
    to: new Date(now.getTime()),
    prevFrom: new Date(from - buckets * bucketMs),
    prevTo: new Date(from),
    bucketMs,
    buckets,
  }
}

/** `from <= at < to`: an event exactly at `from` counts, one exactly at `to` does not. */
export function inWindow(at: Date, w: { from: Date; to: Date }): boolean {
  return at.getTime() >= w.from.getTime() && at.getTime() < w.to.getTime()
}
