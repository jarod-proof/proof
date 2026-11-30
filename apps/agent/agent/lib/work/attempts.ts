import { FatalError } from "eve/workflow"
import type { HqClient } from "../hq/client.js"
import { assertStationMayRun, PolicyRefusal, resolveStationItem } from "../policy/gate.js"
import { offlineMode } from "../offline/mode.js"
import {
  adoptOrStartAttempt,
  ATTEMPT_LIMIT_MESSAGE,
  type AskCall,
  type AskResult,
  kindOf,
  limitReached,
  type StationCall,
  type StationRecord,
  type StationSummary,
  stationKey,
} from "./attempts-shared.js"
import { findItem, recordAsk, recordEnd, recordFail, stepHq, withLimit } from "./attempts-record.js"
import { traceToProbe } from "../offline/probe.js"
import { recordDropped, recordSafely } from "./recorder.js"

export {
  ASK_CAPS,
  ATTEMPT_CAPS,
  ATTEMPT_LIMIT_MESSAGE,
  type AdoptResult,
  type AskCall,
  type AskResult,
  type AttemptSubject,
  adoptOrStartAttempt,
  attendedOf,
  contractFor,
  type ItemLookup,
  POLICY_REFUSAL_PREFIX,
  type Station,
  type StationCall,
  type StationRecord,
  type StationSummary,
  stationKey,
  subjectOf,
  summarizeStation,
  takeHeadSha,
} from "./attempts-shared.js"

/**
 * Recording the Foreman stations as hq attempts: the steps the three `run_*` wrappers call.
 *
 * @remarks
 * A station wrapper's `execute` is a `"use workflow"` body. eve replays such a body (after every
 * `sleep()` and on resume) and says it "must stay deterministic", so a body never calls hq. It
 * reads `ctx.session.id`, `ctx.callId` and `ctx.session.auth.current`, calls the pure functions
 * below ({@link subjectOf}, {@link stationKey}, {@link summarizeStation}) and calls three top-level
 * `"use step"` functions: {@link beginStation}, {@link endStation} and {@link failStation}. Each
 * takes only serialisable values and builds its own hq client from the environment (`stepHq` in `attempts-record.ts`).
 * eve reuses a step's recorded result when the body replays and retries a step that throws, so
 * every step is idempotent: hq answers a start with a key it already holds by returning that
 * attempt (Task 4 rule 1), and a finish with the stored result is a no-op.
 *
 * What eve does with a step's throw (probe P4, `decisions/p4-workflow-steps.md`):
 * - a `FatalError` from `eve/workflow` is never retried and reaches the orchestrator as a tool
 *   error with its exact message. {@link beginStation} throws two kinds: the attempt limit
 *   (`ATTEMPT_LIMIT_MESSAGE`) and `PolicyRefusal` (`lib/policy/gate.ts`, its message starts
 *   `POLICY_REFUSAL_PREFIX`).
 * - a plain `Error` is retried three times and then surfaces wrapped in a `FatalError` whose
 *   message starts `Step "<id>" failed after 3 retries: `. A `try/catch` in a workflow body sees
 *   BOTH as a `FatalError`, so it cannot tell them apart by class; the prefix is the only
 *   difference. No step here throws a plain error: everything that is not the limit is caught,
 *   logged as `work_record_dropped` and counted ({@link recordSafely}), because a retried step
 *   must never fail a build and a step that swallows its errors is never retried.
 *
 * The gate (Phase 5): `beginStation` is where the policy is asked, BEFORE any station work, and it
 * fails CLOSED. hq that cannot be asked or says no, an unconfigured hq (except under
 * `offlineMode()`), an unattended analyst or implementer whose work item cannot be found, and an
 * attempt that cannot be reserved (hq unreachable, another session's running attempt, a conflict,
 * an error) are each a `PolicyRefusal`: a station never runs unrecorded because something failed.
 * Only a `null` RETURN runs a station unrecorded: an attended session (a person's: a trusted
 * mention or a Slack person) that has no item and passed pause and the day's count, and the
 * reviewer when its attempt cannot be recorded. The wrappers rethrow everything else.
 *
 * The run id (`defineState` of the spend hook) cannot be read from a body or a step (P4 (e)), so
 * `runId` is never sent and an attempt's cost reads "Not reported".
 *
 * The lease is UNVERIFIED. hq abandons a running attempt after `ATTEMPT_LEASE_MINUTES` (45) without
 * a heartbeat. This lab sets no station timeout and no per-station limit and has no periodic
 * heartbeat: the implementer's one heartbeat (branch and files, when it has pushed) is the only
 * one, so 45 minutes between the start and that heartbeat, or between it and the reviewer's
 * finish, is a guess either way. The sweep abandons only per the lease and nothing else.
 */

/**
 * Asks the policy, then finds the session's item and starts or adopts the station's attempt. A
 * step.
 *
 * @remarks
 * The pinned order: (1) `withLimit`; (2) the hq client, built before the subject check, so an
 * attended session is gated too; (3) no client is a refusal for every station, except under
 * `offlineMode()` (scripted runs and evals), where Phase 4's quiet null stays; (4) the item lookup,
 * three-way; (5) `resolveStationItem`; (6) the implementer's limit read, whose own `FatalError` comes
 * BEFORE the gate so the limit message is never a refusal; (7) `assertStationMayRun`; (8) no item
 * after the gate passed returns null (an attended session leaves no attempt row); (9) adopt or start,
 * the attempt being the reservation (hq refuses a start over its budgets under its start lock, so
 * two sessions cannot both take the day's last attempt). Steps 2 to 7, and 9 for the analyst and the
 * implementer, convert anything that is not already a `FatalError` into a `PolicyRefusal`: a
 * TypeError in the gate path must never reach the recorder's drop-and-null branch.
 *
 * @returns The record the other steps take, or null: nothing is recorded and the station runs.
 * @throws FatalError(ATTEMPT_LIMIT_MESSAGE) when the implementer's read of the item succeeded, its
 * fix attempts of this cycle have reached the stored limit and none is adoptable.
 * @throws PolicyRefusal when the policy says no, hq cannot be asked, the item of an unattended
 * analyst or implementer cannot be found, or the attempt cannot be reserved.
 */
export async function beginStation(given: StationCall): Promise<StationRecord | null> {
  "use step"
  // The wrappers send no limit (a body imports no constants): the step applies the agent's own.
  const call = withLimit(given)
  const reserves = call.station !== "reviewer"
  let hq: HqClient
  let itemRef: string
  try {
    await traceToProbe("attempt-step", {
      step: "beginStation",
      station: call.station,
      callId: call.callId,
    })
    const client = stepHq()
    if (client === null) {
      if (offlineMode()) {
        return null
      }
      throw new PolicyRefusal(
        "hq is not configured (HQ_BASE_URL and HQ_AGENT_API_KEY), so no station may run; stop and say so",
      )
    }
    hq = client
    const lookup = await findItem(hq, call)
    const resolved = resolveStationItem(lookup, call)
    if (resolved !== null && call.station === "implementer") {
      const detail = await recordSafely("get_work_item", () => hq.getWorkItem({ itemId: resolved }))
      if (detail !== null && limitReached(detail, call)) {
        throw new FatalError(ATTEMPT_LIMIT_MESSAGE)
      }
    }
    await assertStationMayRun(hq, resolved, call.station, stationKey(call))
    if (resolved === null) {
      return null
    }
    itemRef = resolved
  } catch (error) {
    if (error instanceof FatalError) {
      throw error
    }
    throw new PolicyRefusal("hq could not be asked; stop and say so")
  }
  try {
    const result = await adoptOrStartAttempt(hq, call, itemRef)
    if (!result.ok) {
      recordDropped(
        "begin_station",
        result.reason.startsWith("conflict")
          ? "conflict"
          : result.reason === "hq_unreachable"
            ? "unavailable"
            : "rejected",
      )
      if (reserves) {
        throw new PolicyRefusal(
          `this ${call.station}'s attempt could not be reserved in hq (${result.reason.replaceAll("_", " ")}), so nothing was run; stop and say so`,
        )
      }
      return null
    }
    return {
      itemId: itemRef,
      attemptId: result.attemptId,
      kind: kindOf(call.station),
      key: stationKey(call),
    }
  } catch (error) {
    if (error instanceof FatalError) {
      throw error
    }
    recordDropped("begin_station", "unavailable")
    if (reserves) {
      throw new PolicyRefusal("hq could not be asked; stop and say so")
    }
    return null
  }
}

/**
 * Records what a station produced. A step; never throws.
 *
 * - analyst: sets the contract (acceptance criteria, recurrence, a `ci` item when the item has pull
 *   request checks) unless a fix of this cycle exists, then finishes `investigated`.
 * - implementer: `pushed: false` finishes `failed` with the first limitation; otherwise sends the
 *   branch and files in one heartbeat and leaves the attempt running for the reviewer.
 * - reviewer: finishes the running fix `approved` or `rejected` with the verdict (and the head sha
 *   the reviewer read, when known) and the blocking findings as the note.
 *
 * Called twice with the same summary it changes nothing the second time. One exception, accepted: a
 * second run of the analyst call whose first `set_contract` committed but whose finish was lost
 * finds the attempt still running and sets the same contract again (hq replaces the rows and
 * appends a second `contract_set` event; the content is the same).
 */
export async function endStation(
  recordOf: StationRecord | null,
  summary: StationSummary,
): Promise<void> {
  "use step"
  try {
    await traceToProbe("attempt-step", { step: "endStation", station: summary.station })
    const hq = recordOf === null ? null : stepHq()
    if (recordOf === null || hq === null) {
      return
    }
    await recordEnd(hq, recordOf, summary)
  } catch {
    recordDropped("end_station", "unavailable")
  }
}

/**
 * Ends the running attempt `failed` with `The <station> station failed: <message>` (the message
 * cut at 500 characters; it is the error text the orchestrator already gets). A step; never
 * throws, so the wrapper's rethrow is always the station's own error.
 *
 * A reviewer that fails ends the implementer's running fix: that is the attempt it was reviewing.
 * An attempt that is not running, or is of another kind than the station's, is left alone.
 */
export async function failStation(recordOf: StationRecord | null, message: string): Promise<void> {
  "use step"
  try {
    await traceToProbe("attempt-step", { step: "failStation", key: recordOf?.key ?? null })
    const hq = recordOf === null ? null : stepHq()
    if (recordOf === null || hq === null) {
      return
    }
    await recordFail(hq, recordOf, message)
  } catch {
    recordDropped("fail_station", "unavailable")
  }
}

/**
 * Puts a question to a founder and ends the attempt that was running with `needs_answer`: what
 * `ask_founder` calls. A step; never throws.
 *
 * @remarks
 * Resolves its item through the same subject the stations use ({@link subjectOf}), so a summary-only
 * run, an unstamped session and a mention have none and write nothing. The attempt it ends is the
 * one that belongs to this session or ticket and is running; another session's is left alone.
 * Asking the same question again while it is still open adds no second one. The question's text is
 * the model's and is untrusted: hq stores it capped and a screen renders it as text.
 */
export async function askFounder(call: AskCall): Promise<AskResult> {
  "use step"
  try {
    await traceToProbe("attempt-step", { step: "askFounder" })
    const hq = call.subject === null ? null : stepHq()
    if (hq === null) {
      return { recorded: false }
    }
    return await recordAsk(hq, call)
  } catch {
    recordDropped("ask_founder", "unavailable")
    return { recorded: false }
  }
}
