import { defineSchedule } from "eve/schedules"
import { log } from "../lib/log.js"
import { runScheduledReadinessProbes } from "../lib/readiness/run.js"

/**
 * The readiness probes, every 30 minutes (UTC). Each fire asks hq what it knows about the factory
 * repository and runs a full probe only when one is due: a founder asked for it, or any check is
 * unprobed or older than 24 hours. The work is in `agent/lib/readiness/run.ts`.
 *
 * It reads GitHub (GET only, with a narrow read-only token) and records one batch of evidence in
 * hq. It makes no model call, starts no attempt and so does not wait on the kill switch or the
 * policy gate. A static schedule runs at most every 15 minutes on Hobby, with jitter, so the
 * sweep's cadence is the one the plan allows (decisions/dispatch.md). Like the nightly digest it
 * catches every error: nothing may throw out of a schedule.
 */
export default defineSchedule({
  cron: "*/30 * * * *",
  timezone: "UTC",
  run({ waitUntil }) {
    try {
      waitUntil(
        runScheduledReadinessProbes().catch((error: unknown) => {
          log.warn("readiness: the probe run failed and recorded nothing", error)
        }),
      )
    } catch (error) {
      log.warn("readiness: the probe run could not be started", error)
    }
  },
})
