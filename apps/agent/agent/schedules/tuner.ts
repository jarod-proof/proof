import { agentEnv } from "@proof/env/agent"
import { defineSchedule } from "eve/schedules"
import { createHqClient, HqError } from "../lib/hq/client.js"
import { log } from "../lib/log.js"

/**
 * The tuner, Mondays 09:00 UTC: one call to hq's `run_tuner`, which adds pending proposals (an
 * experiment to try, a class one level up) from hq's own rules over the last week. It makes no
 * model call and sends hq no body, clock or choice. It can only ask hq to PROPOSE: starting an
 * experiment, promoting a class and declining are founders' decisions that this key cannot make
 * (hq answers 403). It fails closed (hq down or unconfigured: log and do nothing) and never throws.
 *
 * Weekly is slower than the 30 minutes Hobby allows; Vercel adds up to 15 minutes of jitter.
 */
const TIMEOUT_MS = 25_000

async function runScheduledTuner(): Promise<void> {
  try {
    const baseUrl = agentEnv("HQ_BASE_URL")?.trim()
    const apiKey = agentEnv("HQ_AGENT_API_KEY")?.trim()
    if (!baseUrl || !apiKey) {
      log.warn("tuner_skipped", { reason: "HQ_BASE_URL or HQ_AGENT_API_KEY is not set" })
      return
    }
    const hq = createHqClient({ baseUrl, apiKey, timeoutMs: TIMEOUT_MS })
    try {
      await hq.runTuner()
    } catch (error) {
      // Only the status and code: hq's message is its own text, and nothing here needs it.
      log.warn("tuner_unavailable", {
        status: error instanceof HqError ? error.status : undefined,
        code: error instanceof HqError ? error.code : undefined,
      })
    }
  } catch (error) {
    log.warn("tuner_failed", { error: error instanceof Error ? error.name : "unknown" })
  }
}

export default defineSchedule({
  cron: "0 9 * * 1",
  timezone: "UTC",
  run({ waitUntil }) {
    try {
      waitUntil(runScheduledTuner())
    } catch {
      // Nothing may throw out of a schedule.
    }
  },
})
