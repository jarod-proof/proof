import type { SessionAuthContext } from "eve/context"
import { FatalError } from "eve/workflow"
import { type HqClient, HqError } from "../hq/client.js"
import { log } from "../log.js"
import {
  attendedOf,
  type ItemLookup,
  POLICY_REFUSAL_PREFIX,
  type Station,
  stationKey,
  subjectOf,
} from "../work/attempts-shared.js"
import { findItem } from "../work/attempts-record.js"
import { type DropKind, recordDropped } from "../work/recorder.js"
import { storable } from "../work/storable.js"

export type { ItemLookup } from "../work/attempts-shared.js"

/**
 * The policy gate on the agent side: what hq's `check_attempt_start` says about starting work now,
 * asked at every dispatch point, and failing CLOSED.
 *
 * @remarks
 * Every function here answers "no" when hq cannot be asked, replies something it does not
 * understand, or throws: the stored policy, the pause and the budgets live in hq, and an agent that
 * cannot read them does not start work (the spend hook's rule). Reads stay open: signal recording,
 * the verification sweep, summary-only runs and Eve chat never wait on this.
 *
 * Nothing here is imported by a `run_*` wrapper (a workflow body): `beginStation`, a step, reaches
 * it. The wrappers recognise a refusal by what they do not catch, not by importing this file.
 */

/** The refusal every gate function raises: a `FatalError`, so a step that throws it is not retried. */
export class PolicyRefusal extends FatalError {
  constructor(reason: string) {
    super(`${POLICY_REFUSAL_PREFIX}${reason}`)
    this.name = "PolicyRefusal"
  }
}

const COULD_NOT_ASK = "hq could not be asked"

/**
 * `cause` is set when hq could not be asked (as opposed to hq saying no): `unavailable` for a down
 * hq, a timeout, a 5xx or a reply it cannot read; `rejected` for a 4xx (an unknown item, a
 * malformed reference). The station pre-flight counts those as dropped records, as every other hq
 * call of a step does; a policy refusal is not a drop.
 */
export type StartVerdict =
  | { ok: true }
  | { ok: false; reason: string; cause?: Extract<DropKind, "unavailable" | "rejected"> }

/**
 * Whether agents may start (or continue) now, from hq's own rows. Never throws.
 *
 * @param input - `itemRef` and `station` narrow the question to an item and a station; `externalRef`
 * is the call's own key, so a replay is recognised and only a pause refuses it. With none, only the
 * pause and the day's count are asked.
 * @returns `{ ok: false }` with hq's message when hq says no, and `{ ok: false, reason: "hq could
 * not be asked" }` for a missing client, a down hq, a timeout, a 4xx (an unknown item is a refusal,
 * not a pass) and a reply that fails the schema.
 */
export async function agentsMayStart(
  hq: HqClient | null,
  input: { itemRef?: string; station?: Station; externalRef?: string } = {},
): Promise<StartVerdict> {
  if (hq === null) {
    return { ok: false, reason: COULD_NOT_ASK }
  }
  try {
    const reply = await hq.checkAttemptStart(input)
    if (reply.allowed === true) {
      return { ok: true }
    }
    return { ok: false, reason: reply.message ?? reply.reason ?? "agents may not start now" }
  } catch (error) {
    const rejected = error instanceof HqError && error.status >= 400 && error.status < 500
    return { ok: false, reason: COULD_NOT_ASK, cause: rejected ? "rejected" : "unavailable" }
  }
}

/**
 * Throws `PolicyRefusal` unless hq says this station may run: the pre-flight `beginStation` makes
 * after its item lookup and (for the implementer) its limit read, before it adopts or starts. A plain
 * async function, never called from a workflow body.
 *
 * @param itemRef - What {@link resolveStationItem} returned; null only for an attended session or a
 * reviewer without an item, which asks pause and the day's count only.
 * @param key - `stationKey(call)`, sent as the call's `externalRef` so a replay of a finished
 * attempt is recognised by hq's own row and is not refused as a new start.
 */
export async function assertStationMayRun(
  hq: HqClient | null,
  itemRef: string | null,
  station: Station,
  key?: string,
): Promise<void> {
  const verdict = await agentsMayStart(hq, {
    ...(itemRef === null ? {} : { itemRef }),
    station,
    ...(key === undefined ? {} : { externalRef: key }),
  })
  if (!verdict.ok) {
    if (verdict.cause !== undefined) {
      recordDropped("check_attempt_start", verdict.cause)
    }
    throw new PolicyRefusal(`${verdict.reason}; stop and say so`)
  }
}

/**
 * The item a station works on, from the three-way lookup, or a refusal. Pure.
 *
 * `found` returns its ref. `none` and `failed` return null only for an ATTENDED session (a person:
 * a trusted mention or a Slack person), or for the reviewer, which starts nothing and pushes
 * nothing; for an unattended analyst or implementer they throw, so an hq error on the lookup, an
 * intake ticket nothing claimed and a CI-fix run on a pull request no item holds all refuse before
 * any work, and the per-item budget cannot be skipped by losing the item.
 */
export function resolveStationItem(
  lookup: ItemLookup,
  ctx: { station: Station; attended: boolean },
): string | null {
  if (lookup.kind === "found") {
    return lookup.itemRef
  }
  if (ctx.attended || ctx.station === "reviewer") {
    return null
  }
  throw new PolicyRefusal(
    lookup.kind === "failed"
      ? "this session's work item could not be read from hq, and an unattended station does not run unrecorded; stop and say so"
      : "no work item of hq records this session, and an unattended station does not run unrecorded; stop and say so",
  )
}

/** What the push point knows of the session it runs in (built in `execute` from the tool context). */
export interface PushSession {
  /** The caller of the active turn in THIS session (the implementer's child). */
  auth: SessionAuthContext | null
  /** This session's own id (the child's). */
  sessionId: string
  /** The orchestrator's session and call that created this one, when it is a child. */
  parent: { sessionId: string; callId: string } | null
}

export type FixCheck = { ok: true; attemptId: string | null } | { ok: false; reason: string }

type Found = { kind: "found"; attemptId: string } | { kind: "none" } | { kind: "failed" }

/**
 * This session's running `fix` attempt in hq, by the keys the session can prove.
 *
 * The owner is the parent session and call (the implementer child's `parent`, which eve fills with
 * the wrapper's own session id and call id: `evals/safety/child-session.eval.ts` reads both off the
 * real runtime), or the session's own id with no call when it has no parent. First the exact key
 * `stationKey(owner)`, which needs no auth. Then, only when the auth carries a subject, the item
 * lookup and a running fix whose key starts `<owner.sessionId>:`, or, for a ticket subject, the fix a
 * claimant started under the ticket id (a claimed attempt keeps its claimer's ref). A failed read, a
 * missing item, another session's fix and a malformed reply are all "not found".
 */
async function findSessionFix(hq: HqClient, session: PushSession): Promise<Found> {
  const owner = session.parent ?? { sessionId: session.sessionId, callId: null }
  try {
    if (owner.callId !== null) {
      const exact = await hq.listAttempts({
        externalRef: stationKey({
          sessionId: owner.sessionId,
          callId: owner.callId,
          station: "implementer",
        }),
      })
      const mine = exact.find((a) => a.kind === "fix" && a.status === "running")
      if (mine) {
        return { kind: "found", attemptId: mine.attemptId }
      }
    }
    const subject = subjectOf(session.auth)
    if (subject === null) {
      return { kind: "none" }
    }
    if (subject.kind === "ticket") {
      const claimed = await hq.listAttempts({ externalRef: subject.ticketId })
      const running = claimed.find((a) => a.kind === "fix" && a.status === "running")
      return running ? { kind: "found", attemptId: running.attemptId } : { kind: "none" }
    }
    const lookup = await findItem(hq, { subject })
    if (lookup.kind !== "found") {
      return { kind: lookup.kind }
    }
    const detail = await hq.getWorkItem({ itemId: lookup.itemRef })
    const running = detail.attemptList.find(
      (a) =>
        a.kind === "fix" &&
        a.status === "running" &&
        a.externalRef !== null &&
        a.externalRef.startsWith(`${owner.sessionId}:`),
    )
    return running ? { kind: "found", attemptId: running.id } : { kind: "none" }
  } catch {
    return { kind: "failed" }
  }
}

/**
 * The invariant at the push point: no push without this session's own running `fix` attempt in hq.
 * Never throws; `runPush` calls it first, before any lease is minted, and throws `PolicyRefusal` on
 * `ok: false`.
 *
 * One exemption, for a PERSON: an attended session with no subject (a trusted mention, a Slack
 * turn; a repository write waits for a founder's approval there, `lib/slack/policy.ts`) is checked
 * for the pause and the day's count only (`attemptId` null), leaves no attempt row, and its push is
 * still checked from outside. It is never derived from "no subject" or "not autonomous": a null
 * auth, a schedule and a summary-only run have no subject either and are not people. The child's
 * `auth.current` is the parent's stamps (proven on the real runtime), and a null or non-person auth
 * gets no exemption.
 */
export async function requireRunningFix(
  hq: HqClient | null,
  session: PushSession,
): Promise<FixCheck> {
  if (hq === null) {
    return { ok: false, reason: `${COULD_NOT_ASK}: a push needs this session's running attempt` }
  }
  try {
    if (attendedOf(session.auth) && subjectOf(session.auth) === null) {
      const verdict = await agentsMayStart(hq)
      return verdict.ok ? { ok: true, attemptId: null } : { ok: false, reason: verdict.reason }
    }
    const found = await findSessionFix(hq, session)
    if (found.kind === "found") {
      return { ok: true, attemptId: found.attemptId }
    }
    return {
      ok: false,
      reason:
        found.kind === "failed"
          ? `${COULD_NOT_ASK}: a push needs this session's running attempt`
          : session.auth === null
            ? "this session has no running attempt in hq and its auth is null (unproven), so it gets no attended exemption"
            : "this session has no running attempt in hq",
    }
  } catch {
    return { ok: false, reason: COULD_NOT_ASK }
  }
}

/**
 * Finishes this session's running fix `failed`, found by the same rule as {@link requireRunningFix},
 * so after a finding the invariant refuses every later push in the session, in label mode and in
 * claim mode. One inline retry; never throws.
 *
 * @returns Whether the attempt now reads failed, or there was none to fail (an attended session has
 * no attempt row); false when hq could not be reached, in which case the attempt stays running and
 * the next push, once hq answers again, is checked from outside again (the check, not the latch, is
 * the enforcement).
 */
export async function failSessionFix(
  hq: HqClient | null,
  session: PushSession,
  message: string,
): Promise<boolean> {
  if (hq === null) {
    return false
  }
  try {
    if (attendedOf(session.auth) && subjectOf(session.auth) === null) {
      return true
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const found = await findSessionFix(hq, session)
      if (found.kind === "none") {
        return true
      }
      if (found.kind === "found") {
        try {
          await hq.finishAttempt({
            attemptId: found.attemptId,
            result: "failed",
            note: storable(message, 2000),
          })
          return true
        } catch (error) {
          log.warn("policy: could not finish the attempt failed", error)
        }
      }
    }
    return false
  } catch {
    return false
  }
}
