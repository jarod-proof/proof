import { z } from "zod"

import { factoryStatus } from "../data/status"
import { RUN_OUTCOMES, RUNNERS } from "../db/schema"
import { defineOperation, type HqDeps, isoDate } from "./shared"
import { allowanceOutput, toAllowanceReply } from "./spend"

export function statusOperations({ db, now }: HqDeps) {
  const get_factory_status = defineOperation({
    name: "get_factory_status",
    method: "GET",
    path: "/v1/factory/status",
    summary: "The factory at a glance: pending proposals, each runner's last run, today's cap",
    description:
      "Returns hq's clock, how many proposals wait for a founder, each runner's newest run " +
      "(eve, sandbox and box, always all three: when it started and how it ended) and today's " +
      "Eve spend allowance, as get_spend_allowance reports it, and work: how many work items are " +
      "in flight, wait for a founder, have a merge approval pending or an open question (null " +
      "before the work tables exist) and autonomy.paused, whether a founder paused " +
      "every agent. intent counts the active goals and the specs that wait for their items and " +
      "says how refinement requests are picked up. designs.waitingForYou counts the designs with a " +
      "version in review that a founder can act on: a design whose newest version was merged " +
      "without acceptance is left out unless a thread waits for a founder (a design with no pull " +
      "request, a closed one or a moved version still counts). tuning.waitingForYou counts the " +
      "experiments waiting for a founder or whose revert failed plus the pending promotions (0 " +
      "before hq's tuning tables exist). hq has no runner heartbeat or " +
      "slots, so nothing here says a runner is online, busy or stuck. A box run never reports " +
      "an end: its lastOutcome is always null.",
    permissions: { hq_run: ["read"], hq_proposal: ["read"], hq_spend: ["read"] },
    input: z.object({}),
    output: z.object({
      now: isoDate.describe("hq's clock"),
      pendingProposals: z.number().int().describe("Every pending proposal, whenever proposed"),
      runners: z
        .array(
          z.object({
            runner: z.enum(RUNNERS),
            lastStartedAt: isoDate.nullable().describe("When the newest run started"),
            lastOutcome: z
              .enum(RUN_OUTCOMES)
              .nullable()
              .describe("How the newest run ended; null while open, and always for box"),
          }),
        )
        .describe("eve, sandbox and box, in that order"),
      allowance: allowanceOutput,
      work: z
        .object({
          inFlight: z.number().int().describe("Work items between signal and verify"),
          needsYou: z.number().int().describe("Work items that wait for a founder"),
          pendingMergeApprovals: z.number().int(),
          openQuestions: z.number().int().describe("Questions from the agent nobody answered"),
        })
        .nullable()
        .describe("The work pipeline's counts; null when hq's work tables do not exist yet"),
      autonomy: z
        .object({
          paused: z.boolean().describe("A founder paused every agent: no new attempt starts"),
        })
        .describe("The kill switch; get_autonomy_policy says who paused and when"),
      intent: z
        .object({
          activeGoals: z.number().int().nonnegative().describe("Goals whose state is active"),
          specsAwaitingItems: z
            .number()
            .int()
            .nonnegative()
            .describe("Specs of an active goal whose newest body has a step with no item yet"),
          pickup: z
            .enum(["dispatch", "ask"])
            .describe(
              "ask: no schedule starts a model session for a request; dispatch: a schedule does",
            ),
        })
        .describe("Goals and specs; a spec whose newest body does not parse is not counted"),
      designs: z
        .object({
          waitingForYou: z
            .number()
            .int()
            .nonnegative()
            .describe(
              "Designs with a version in review that a founder can act on: a version is drafted and " +
                "no founder has answered. Not counted: a design whose newest version was merged " +
                "without acceptance (never accepted, or accepted and then voided), unless a thread waits for a founder. Still counted: an in-review " +
                "design with no pull request, a closed pull request or a moved version",
            ),
        })
        .describe("Designs; get_design says what each one waits for"),
      tuning: z
        .object({
          waitingForYou: z
            .number()
            .int()
            .nonnegative()
            .describe(
              "Experiments waiting for a founder or whose revert failed, plus pending promotions " +
                "(earned autonomy a founder has not decided). 0 before hq's tuning tables exist",
            ),
        })
        .describe("Tuning; get_tuning says what each one is"),
    }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async () => {
      const at = now()
      const status = await factoryStatus(db, at)
      return {
        now: at.toISOString(),
        pendingProposals: status.pendingProposals,
        runners: status.runners.map((r) => ({
          runner: r.runner,
          lastStartedAt: r.lastStartedAt?.toISOString() ?? null,
          lastOutcome: r.lastOutcome,
        })),
        allowance: toAllowanceReply(status.allowance),
        work: status.work,
        autonomy: status.autonomy,
        intent: status.intent,
        designs: status.designs,
        tuning: status.tuning,
      }
    },
  })

  return [get_factory_status] as const
}
