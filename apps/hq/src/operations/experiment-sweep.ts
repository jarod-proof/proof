// The experiment sweep as an operation: what the agent's schedule calls. It is the agent's, not a
// founder's: it may evaluate, revert, expire a widening nobody kept, supersede, keep a clean
// narrowing and demote an auto-merge class, and it can do nothing that widens (the data layer's
// system form refuses it). It takes no body and names nothing: hq's clock and the founders'
// decisions (passed in by operations/tuning.ts) are all it reads.
import { z } from "zod"

import { runExperimentSweep } from "../data/experiment-sweep"
import { SIGNAL_CLASSES } from "../policy/constants"
import type { FounderDecisions } from "../policy/types"
import { defineOperation, type HqDeps } from "./shared"

export function experimentSweepOperation(deps: HqDeps, decisions: FounderDecisions) {
  return defineOperation({
    name: "run_experiment_sweep",
    method: "POST",
    path: "/v1/experiments/sweep",
    summary: "Run the experiment sweep once",
    description:
      "Runs hq's own rules once over every live experiment, oldest first: a tripped guardrail or a " +
      "worse primary measure puts the setting back, a clean narrowing that asked for it is kept, a " +
      "widening is only ever kept by a founder and is put back when nobody kept it within a week of " +
      "its window, an experiment whose setting a founder changed is superseded, and an " +
      "auto-merge class with two reopens in its newest twenty goes back one level. It can only " +
      "narrow or put a founder's earlier value back, never widen. You name nothing and choose " +
      "nothing: running it twice changes nothing the second time. A restore the policy refuses " +
      "leaves the experiment live and needing a founder.",
    permissions: { hq_run: ["update"] },
    input: z.object({}),
    output: z.object({
      evaluated: z.number().int().describe("Live experiments looked at"),
      reverted: z.array(z.string()).describe("Experiment ids put back"),
      kept: z.array(z.string()).describe("Experiment ids kept (clean narrowing, auto-keep)"),
      awaitingFounder: z.array(z.string()).describe("Experiment ids now waiting for a founder"),
      superseded: z.array(z.string()).describe("Experiment ids a founder's edit ended"),
      revertFailed: z.array(z.string()).describe("Experiment ids whose restore was refused"),
      demoted: z.array(z.enum(SIGNAL_CLASSES)).describe("Classes taken back one level"),
    }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: {} }],
    handler: async () => runExperimentSweep(deps.db, { now: deps.now(), decisions }),
  })
}
