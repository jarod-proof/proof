// Readiness: what hq has been told about a repo, and a founder's three writes about it.
//
// Two operations the agent's key may call, with the scope it already has (no widening, no re-mint):
//  - `get_readiness` (hq_run:read): the checks, their source and time, the unlocks, the setups.
//  - `record_readiness_result` (hq_run:update): a probe's fact. hq stamps its time; the key cannot.
//    A result is evidence, so it can only clamp what an agent may do, never raise it: a `pass` on a
//    check no probe can fully prove is refused, and every auto-merge unlock needs a founder's
//    attestation of the undo checks.
// Three a founder alone makes, each by two layers that are each enough alone:
//  1. `hq_proposal:decide` is a person-only action (PERSON_ONLY_ACTIONS): hq's front door takes it
//     out of the grants of every key and OAuth token, so a key never holds it, even one minted with
//     it. A session's write must also come from a trusted Origin (hq's REST and /mcp layers).
//  2. Each handler's first line is `requireFounder`: a signed-in person on the founders list.
// The founder's id is set here, never read from input. `decisions` is the imported constant, passed
// down; nothing under data/ names it.
import { z } from "zod"

import {
  attestCheck,
  DETAIL_MAX_CHARS,
  EVIDENCE_ITEM_MAX_CHARS,
  EVIDENCE_MAX_ITEMS,
  JOURNEYS_MAX,
  NOTE_MAX_CHARS,
  readReadiness,
  recordResults,
  requestProbe,
  requestSetup,
  RESULTS_MAX_PER_CALL,
} from "../data/readiness"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { READINESS_CHECKS, type ReadinessCheckId } from "../policy/readiness"
import type { FounderDecisions } from "../policy/types"
import { ATTEMPT_DISPATCH_MODE } from "../work/constants"
import { defineOperation, type HqDeps, requireFounder } from "./shared"
import { agentActor, jsonify, UNTRUSTED } from "./work-read"

/** The two the agent's key may call. */
export const AGENT_READINESS_OPERATIONS: readonly string[] = [
  "get_readiness",
  "record_readiness_result",
]
/** The three only a signed-in founder may call. */
export const FOUNDER_READINESS_OPERATIONS: readonly string[] = [
  "attest_readiness_check",
  "request_readiness_probe",
  "request_readiness_setup",
]

const FOUNDER_ONLY =
  "Only a signed-in founder can call it: API keys, OAuth tokens and anyone not on the founder " +
  "list get FORBIDDEN, so never call it on your own judgement. "

const CHECK_IDS = READINESS_CHECKS.map((c) => c.id) as [ReadinessCheckId, ...ReadinessCheckId[]]
const checkId = z.enum(CHECK_IDS)
const probeStatus = z.enum(["pass", "partial", "missing", "unknown"])
const iso = z.string().describe("ISO 8601 time")

const repoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/name")
  .max(200)

const unlockRow = z.object({
  level: z.enum(["observe", "open_pr", "auto_merge_tier3", "auto_merge_tier2"]),
  state: z.enum(["reached", "partial", "locked"]),
  needs: z.string(),
  missing: z.array(z.string()),
  journeys: z.object({ covered: z.number(), total: z.number() }).nullable(),
  blockedByDecision: z.boolean(),
})

const checkView = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string().describe("The static line under the check's name"),
  finding: z
    .string()
    .nullable()
    .describe("What the newest probe found, as it recorded it: plain text, never markup"),
  status: probeStatus,
  source: z.enum(["probe", "attested", "none"]),
  evidence: z.array(z.string()).describe("The newest probe's evidence: plain text"),
  probedAt: iso.nullable(),
  attestedBy: z.string().nullable(),
  expiresAt: iso.nullable(),
  probeKind: z.string().nullable(),
  attestable: z.boolean(),
})

const repoView = z.object({
  repo: z.string(),
  probedAt: iso.nullable(),
  passing: z.number().int(),
  total: z.literal(10),
  groups: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      why: z.string(),
      checks: z.array(checkView),
    }),
  ),
  unlocks: z.array(unlockRow),
  setups: z.array(
    z.object({
      checkId: z.string(),
      journeyId: z.string().nullable(),
      title: z.string(),
      open: z.object({ itemId: z.string(), displayId: z.string() }).nullable(),
    }),
  ),
  probeRequestedAt: iso.nullable(),
})

const resultInput = z.object({
  checkId,
  status: probeStatus,
  detail: z.string().max(DETAIL_MAX_CHARS).describe("What the probe found, at most 300 characters"),
  evidence: z
    .array(z.string().max(EVIDENCE_ITEM_MAX_CHARS))
    .max(EVIDENCE_MAX_ITEMS)
    .describe("Plain text the probe saw, at most 10 items of 300 characters"),
  data: z
    .object({
      journeys: z
        .array(
          z.object({
            id: z.string().max(40).describe("A lowercase slug of at most 40 characters"),
            covered: z.boolean(),
          }),
        )
        .max(JOURNEYS_MAX),
    })
    .optional()
    .describe("Only e2e_core_journeys: the journeys it found and whether each has a test"),
})

export function readinessOperations(deps: HqDeps, decisions: FounderDecisions = FOUNDER_DECISIONS) {
  const { db, now } = deps
  const dispatchMode = () => deps.dispatchMode ?? ATTEMPT_DISPATCH_MODE

  const get_readiness = defineOperation({
    name: "get_readiness",
    method: "GET",
    path: "/v1/readiness",
    summary: "Read what hq knows about a repo's readiness",
    description:
      "For each repo hq knows (one, if `repo` is given): the ten checks in four groups, each with " +
      "its status, whether it comes from a probe or a founder's attestation, when, and the " +
      "probe's evidence as plain text; the readiness unlocks; the setups the results suggest, with " +
      "any open one; and a pending probe request. A check nobody has probed reads unknown. " +
      "Readiness is evidence, never authority: it can only lower what an agent may do. " +
      "Read-only. " +
      UNTRUSTED,
    permissions: { hq_run: ["read"] },
    input: z.object({
      repo: repoName.optional().describe("Only this repo (owner/name)"),
    }),
    output: z.object({ repos: z.array(repoView) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async (input) =>
      jsonify({ repos: await readReadiness(db, { repo: input.repo, decisions, now: now() }) }),
  })

  const record_readiness_result = defineOperation({
    name: "record_readiness_result",
    method: "POST",
    path: "/v1/readiness/results",
    summary: "Record what a probe found about a repo",
    description:
      "Records one to ten results for a repo hq knows (lower-case owner/name; at most five repos " +
      "have results): per check a status (pass, partial, missing or unknown), a detail of at most " +
      "300 characters and up to ten evidence items of at most 300. hq stamps the time; you cannot. " +
      "A `pass` is refused for feature_flags, seeded_data and source_maps (no probe can fully " +
      "prove them: record partial, and a founder attests the pass). A result is evidence only: it " +
      "never raises what an agent may do, and a result may only say what you saw. It also " +
      "fulfils the repo's pending probe request. " +
      UNTRUSTED,
    permissions: { hq_run: ["update"] },
    input: z.object({
      repo: repoName.describe("owner/name, lower-case"),
      results: z.array(resultInput).min(1).max(RESULTS_MAX_PER_CALL),
    }),
    output: z.object({ recorded: z.number().int() }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: {
          repo: "acme/web",
          results: [{ checkId: "one_command", status: "pass", detail: "make test", evidence: [] }],
        },
        error: "BAD_REQUEST",
      },
    ],
    handler: async (input, { caller }) => ({
      recorded: await recordResults(db, {
        repo: input.repo,
        results: input.results,
        recorder: agentActor(caller),
        now: now(),
      }),
    }),
  })

  const attest_readiness_check = defineOperation({
    name: "attest_readiness_check",
    method: "POST",
    path: "/v1/readiness/attestations",
    summary: "Attest that a readiness check holds (a founder's word)",
    description:
      "A founder's word that a check holds for a repo, good for 30 days. It is the only way, besides " +
      "a probe, for a check to pass, and every auto-merge unlock needs it for the undo checks. " +
      "A check no one can vouch for (e2e_core_journeys) is BAD_REQUEST. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      repo: repoName,
      checkId,
      note: z
        .string()
        .min(1)
        .max(NOTE_MAX_CHARS)
        .describe("What the founder checked, 1 to 300 characters"),
    }),
    output: z.object({ expiresAt: iso }),
    hints: { readOnly: false, destructive: false },
    examples: [
      { input: { repo: "acme/web", checkId: "one_command", note: "ran it" }, error: "FORBIDDEN" },
    ],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const { expiresAt } = await attestCheck(db, { ...input, founderId, now: now() })
      return { expiresAt: expiresAt.toISOString() }
    },
  })

  const request_readiness_probe = defineOperation({
    name: "request_readiness_probe",
    method: "POST",
    path: "/v1/readiness/probe-requests",
    summary: "Ask for a fresh probe of a repo (a founder's decision)",
    description:
      "Records that a founder wants the repo probed. It runs nothing: the next probe run that " +
      "records results for the repo fulfils it. Asking again while one is pending is the same " +
      "request. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({ repo: repoName }),
    output: z.object({ requestedAt: iso }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: { repo: "acme/web" }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const { requestedAt } = await requestProbe(db, { repo: input.repo, founderId, now: now() })
      return { requestedAt: requestedAt.toISOString() }
    },
  })

  const request_readiness_setup = defineOperation({
    name: "request_readiness_setup",
    method: "POST",
    path: "/v1/readiness/setups",
    summary: "Ask for a readiness gap to be closed (a founder's decision)",
    description:
      "Makes a work item for closing a gap (e2e_core_journeys for one journey of the latest " +
      "results, or e2e_on_production) and returns the brief. Where attempts start from the " +
      "agent:build label (the shipped mode) it starts nothing: `started` is false and the founder " +
      "opens a GitHub issue with the brief and adds the label. Where hq dispatches, it also asks " +
      "for an investigation as the founder, and `message` says why when that is refused. A second " +
      "open setup for the same check and journey is CONFLICT. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      repo: repoName,
      checkId,
      journeyId: z.string().max(40).optional().describe("The journey, for e2e_core_journeys"),
    }),
    output: z.object({
      itemId: z.string(),
      displayId: z.string(),
      brief: z.string(),
      started: z.boolean(),
      dispatch: z.enum(["label", "claim"]),
      message: z.string().nullable(),
    }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { repo: "acme/web", checkId: "e2e_on_production" }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return requestSetup(db, {
        repo: input.repo,
        checkId: input.checkId,
        journeyId: input.journeyId,
        founderId,
        dispatchMode: dispatchMode(),
        now: now(),
      })
    },
  })

  return [
    get_readiness,
    record_readiness_result,
    attest_readiness_check,
    request_readiness_probe,
    request_readiness_setup,
  ] as const
}
