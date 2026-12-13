import { agentEnv } from "@proof/env/agent"
import { createHqClient, HqError } from "../hq/client.js"
import { log } from "../log.js"

/**
 * The experiment sweep, every 30 minutes (UTC): one call to hq's `run_experiment_sweep`, which
 * evaluates every live experiment, puts back what a tripped guardrail or a worse measure ended,
 * expires a widening nobody kept within a week of its window, supersedes an experiment whose
 * setting a founder changed and demotes an auto-merge class with two reopens. hq owns every rule and
 * its own clock: this sends no body, no date and no choice, makes no model call, and can only ask
 * for what narrows or restores (a widening is kept by a founder alone, and the agent's key cannot
 * decide an experiment). hq has no cron, so this schedule is the sweep's only caller.
 *
 * Hobby runs a schedule at most every 15 minutes with jitter, so every 30 minutes is the cadence
 * the plan allows. It fails closed (hq down, refusing, or the environment unset: log and do
 * nothing; the next fire is the retry) and never throws: nothing may throw out of a schedule.
 */

/** Per call: the sweep reads every live experiment's facts on hq's side. */
const TIMEOUT_MS = 25_000

async function sweepOnce(): Promise<void> {
  const baseUrl = agentEnv("HQ_BASE_URL")?.trim()
  const apiKey = agentEnv("HQ_AGENT_API_KEY")?.trim()
  if (!baseUrl || !apiKey) {
    log.warn("tuning_sweep_skipped", { reason: "HQ_BASE_URL or HQ_AGENT_API_KEY is not set" })
    return
  }
  try {
    const sweep = await createHqClient({
      baseUrl,
      apiKey,
      timeoutMs: TIMEOUT_MS,
    }).runExperimentSweep()
    // A restore the policy refused needs a founder: say so where an alert can see it.
    if (sweep.revertFailed.length > 0) {
      log.warn("tuning_sweep_revert_failed", { experiments: sweep.revertFailed })
    }
  } catch (error) {
    // Only the status and code: hq's message can carry text the sweep read.
    log.warn("tuning_sweep_failed", {
      status: error instanceof HqError ? error.status : undefined,
      code: error instanceof HqError ? error.code : undefined,
    })
  }
}

/**
 * What one schedule fire does for the experiment sweep: call hq once, log every failure, never
 * throw. The merged `sweeps` schedule runs it with the work sweep and the readiness probes.
 */
export async function runScheduledTuningSweep(): Promise<void> {
  try {
    await sweepOnce()
  } catch (error) {
    log.warn("tuning_sweep_failed", error)
  }
}
