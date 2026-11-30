// What the agent asks hq before it acts: `check_attempt_start` (may a station run now?) and
// `get_merge_verdict` (who decides this merge?). Both are inside the agent's key scope as it is minted
// today (hq_run:update and hq_run:read): no new permission, no re-mint. Neither takes the origin of a
// start, a level, a flag or a pause as input: hq decides from its own rows, so a prompt-injected agent
// cannot ask its way past a rule. The decisions are the committed constant, imported here and nowhere
// else outside the operations.
import { z } from "zod"

import { checkAttemptStart, mergeVerdictOf, STATIONS } from "../data/enforce"
import { displayId } from "../work/machine"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { defineOperation } from "./shared"
import { agentActor, jsonify, UNTRUSTED, type WorkDeps } from "./work-read"
import { externalRef, isoDate, itemRef } from "./work-schemas"

/** The two operations of this file. */
export const ENFORCE_OPERATIONS: readonly string[] = ["check_attempt_start", "get_merge_verdict"]

export function enforceOperations(deps: WorkDeps) {
  const { db, now } = deps

  const check_attempt_start = defineOperation({
    name: "check_attempt_start",
    method: "POST",
    path: "/v1/autonomy/attempt-checks",
    summary: "Ask whether a station may start or continue work now",
    description:
      "Call before an analyst, implementer or reviewer works, and before a hook dispatches. hq " +
      "answers from its own rows: paused (the kill switch), the day's attempts (daily_attempts), " +
      "the item's attempts (item_attempts), a fix that only a founder may ask for " +
      "(fix_needs_founder) or an unreadable policy (policy_unreadable). An item that already runs an " +
      "attempt of the station's kind, or already holds an attempt with your externalRef, is a " +
      "continuation: only a pause refuses it. With no item, or no station, only the pause and the " +
      "day's count are asked. It reserves nothing (start_attempt is the reservation) and always " +
      "answers 200; a refusal writes one audit row. You cannot say what kind of start this is, and " +
      "you cannot lift a refusal: stop and say so. " +
      UNTRUSTED,
    permissions: { hq_run: ["update"] },
    input: z.object({
      itemRef: itemRef.optional().describe("The work item the station works on, when it has one"),
      station: z
        .enum(STATIONS)
        .optional()
        .describe("analyst (an investigation), implementer (a fix) or reviewer (the fix's review)"),
      externalRef: externalRef
        .optional()
        .describe("The call's own key (as start_attempt takes it): a replay is not a new start"),
    }),
    output: z.object({
      allowed: z.boolean(),
      reason: z.string().nullable().describe("Why not, when not allowed: a refusal reason id"),
      message: z.string().nullable().describe("The refusal in a sentence"),
      attemptLimit: z
        .number()
        .int()
        .nullable()
        .describe("The attempts this item may use, when allowed"),
    }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: { itemRef: "FAC-999", station: "analyst" }, error: "NOT_FOUND" }],
    handler: async (input, { caller }) =>
      checkAttemptStart(db, {
        itemRef: input.itemRef,
        station: input.station,
        externalRef: input.externalRef,
        actorId: agentActor(caller).id,
        now: now(),
        decisions: FOUNDER_DECISIONS,
      }),
  })

  const get_merge_verdict = defineOperation({
    name: "get_merge_verdict",
    method: "GET",
    path: "/v1/work-items/:itemId/merge-verdict",
    summary: "Who decides this work item's merge, and why",
    description:
      "hq's verdict for the item's pull request, from the rows agents wrote: requires is always " +
      "founder here (hq never judges a merge on facts it did not fetch from GitHub), with the tier of " +
      "the files and the reasons, which are one sentence while the founders have not enabled " +
      "auto-merge and reason ids afterwards. A file list that is missing, truncated, repeated or from " +
      "another head than the reviewer read is Tier 1. It writes nothing and approves nothing. " +
      UNTRUSTED,
    permissions: { hq_run: ["read"] },
    input: z.object({ itemId: itemRef }),
    output: z.object({
      itemId: z.string(),
      displayId: z.string(),
      signalClass: z.string(),
      requires: z.enum(["founder", "policy"]),
      tier: z.enum(["tier1", "tier2", "tier3"]),
      reasons: z.array(z.string()),
      pathsKnown: z.boolean(),
      autoMergeEnabled: z.boolean(),
      policyMerged: z.object({ policyVersion: z.number().int(), at: isoDate }).nullable(),
    }),
    hints: { readOnly: true },
    examples: [{ input: { itemId: "FAC-999" }, error: "NOT_FOUND" }],
    handler: async (input) => {
      const view = await mergeVerdictOf(db, {
        itemId: input.itemId,
        decisions: FOUNDER_DECISIONS,
        now: now(),
      })
      return jsonify({
        itemId: view.item.id,
        displayId: displayId(view.item.number),
        signalClass: view.signalClass,
        requires: view.verdict.requires,
        tier: view.verdict.tier,
        reasons: view.verdict.reasons,
        pathsKnown: view.pathsKnown,
        autoMergeEnabled: view.autoMergeEnabled,
        policyMerged: null,
      })
    },
  })

  return [check_attempt_start, get_merge_verdict] as const
}
