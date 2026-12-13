import { runScheduledReadinessProbes } from "../lib/readiness/run.js"
import { runScheduledTuningSweep } from "../lib/tuning/sweep.js"
import { runScheduledSweep } from "../lib/work/sweep.js"
import { defineSchedule } from "eve/schedules"

/**
 * The three periodic sweeps as ONE schedule, every 30 minutes (UTC): the work sweep (hq's
 * `run_verification_sweep`), the experiment sweep (`run_experiment_sweep`) and the readiness
 * probes (a full probe only when one is due). They were three schedules with the same cron; Vercel
 * bills each firing, so three firings a tick used up the plan's monthly schedule allowance. Each
 * job is in `agent/lib` and catches its own errors, so one failing never stops the others.
 *
 * Hobby runs a schedule at most every 15 minutes with a fixed 15 minute jitter, so every 30
 * minutes is the cadence the plan allows (decisions/dispatch.md). None of the three makes a model
 * call. A static schedule starts inactive on a preview.
 */
export default defineSchedule({
  cron: "*/30 * * * *",
  timezone: "UTC",
  run({ waitUntil }) {
    try {
      waitUntil(
        Promise.allSettled([
          runScheduledSweep(),
          runScheduledTuningSweep(),
          runScheduledReadinessProbes(),
        ]),
      )
    } catch {
      // Nothing may throw out of a schedule.
    }
  },
})
