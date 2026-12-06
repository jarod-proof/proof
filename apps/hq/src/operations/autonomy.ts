// The autonomy policy: four reads any key with hq_run:read may make, and the writes only a founder
// may: the policy save, and the kill switch (`pause_agents`, `resume_agents`, same two layers). Who may change the policy (the trust surface, two layers, each enough alone):
//  1. `update_autonomy_policy` requires `hq_proposal:decide`, a person-only action
//     (PERSON_ONLY_ACTIONS). hq's front door takes person-only actions out of the grants of every
//     key and OAuth token, so a key never holds it, even one minted with it.
//  2. Its handler's first line is `requireFounder`: a signed-in person on the founders list.
// The write takes no actor and no system field: `created_by` is the founder's id, set here and never
// read from input. The system form of `savePolicy` (Phase 7's sweep) is not reachable from any
// operation. `decisions` is what the founders decided: this file passes the imported constant, and
// the only other way in is the second parameter of `autonomyOperations`, which production never
// calls and `decisions-wiring.test.ts` guards.
import { AppError } from "@proof/errors"
import { z } from "zod"

import {
  listPolicyChanges,
  loadUnlocks,
  PolicyUnreadable,
  buildEnforcement,
  decisionsHash,
  readPolicy,
  savePolicy,
} from "../data/policy"
import { pauseAgents, readPause, resumeAgents } from "../data/pause"
import { listAudit } from "../data/policy-audit"
import { POLICY_AUDIT_KINDS } from "../db/schema"
import {
  LEVELS,
  MAX_NOTE_CHARS,
  NEVER_AUTO_MERGE_GLOBS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  SIGNAL_CLASSES,
} from "../policy/constants"
import { autopilotOf, effectiveLevel } from "../policy/evaluate"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { GUARDRAIL_IDS, type GuardrailId } from "../policy/guardrails"
import type { FounderDecisions, SignalClass } from "../policy/types"
import { validatePolicy } from "../policy/validate"
import { defineOperation, type HqDeps, requireFounder } from "./shared"
import { UNTRUSTED } from "./work-read"

/** The reads, which a key with hq_run:read may call (the agent's key does). */
export const AUTONOMY_READ_OPERATIONS: readonly string[] = [
  "get_autonomy_policy",
  "validate_autonomy_policy",
  "list_policy_changes",
  "list_policy_audit",
]
/** The writes, which only a signed-in founder may call. */
export const FOUNDER_AUTONOMY_OPERATIONS: readonly string[] = ["update_autonomy_policy"]
/** The kill switch: pause and resume every agent. Founder-only, by the same two layers. */
export const KILL_SWITCH_OPERATIONS: readonly string[] = ["pause_agents", "resume_agents"]

const FOUNDER_ONLY =
  "Only a signed-in founder can call it: API keys, OAuth tokens and anyone not on the founder " +
  "list get FORBIDDEN, so never call it on your own judgement. "

/** The most violations a validation reply carries (the rest are counted by fixing these first). */
const VALIDATION_VIOLATIONS_MAX = 100

const level = z.enum(LEVELS)
const perClass = <T extends z.ZodType>(value: T) =>
  z.object(Object.fromEntries(SIGNAL_CLASSES.map((c) => [c, value])) as Record<SignalClass, T>)

const policyConfig = z
  .object({
    autonomy: perClass(level).describe("The autonomy level per signal class"),
    tiers: z.object({
      tier1: z.object({ paths: z.array(z.string()), checks: z.string() }),
      tier2: z.object({
        paths: z.array(z.string()),
        journeys: z.array(
          z.object({ id: z.string(), name: z.string(), paths: z.array(z.string()) }),
        ),
        checks: z.string(),
      }),
      tier3: z.object({ checks: z.string() }),
    }),
    attempts: z.object({
      perItem: z.number(),
      perDay: z.number(),
      turnLimit: z.number(),
      timeoutMinutes: z.number(),
    }),
    headroomReservePercent: z.number(),
    autoMerge: z.object({ maxDiffLines: z.number() }),
    flags: z.object({
      autoDispatch: z.boolean(),
      autoMergeByPolicy: z.boolean(),
      defaultAfterTimeout: z.boolean(),
      defaultAfterMinutes: z.number(),
    }),
    notifications: z.object(
      Object.fromEntries(
        NOTIFICATION_EVENTS.map((e) => [e, z.enum(NOTIFICATION_CHANNELS)]),
      ) as Record<
        (typeof NOTIFICATION_EVENTS)[number],
        z.ZodEnum<{ push: "push"; digest: "digest"; off: "off" }>
      >,
    ),
    sandboxTools: z.array(z.string()),
    guardrails: z
      .object(
        Object.fromEntries(
          GUARDRAIL_IDS.map((id) => [
            id,
            z.object({
              kind: z.enum(["guardrail", "target"]),
              direction: z.enum(["max", "min"]),
              limit: z.number(),
            }),
          ]),
        ) as Record<
          GuardrailId,
          z.ZodObject<{
            kind: z.ZodEnum<{ guardrail: "guardrail"; target: "target" }>
            direction: z.ZodEnum<{ max: "max"; min: "min" }>
            limit: z.ZodNumber
          }>
        >,
      )
      .describe("The limits the SDLC metrics judge against; only each limit is tunable"),
  })
  .describe("The policy a founder edits: counts, minutes, paths, levels, channels and tool names")

const violation = z.object({
  path: z.string().describe("Dotted path of the setting"),
  rule: z.string(),
  message: z.string(),
})

const change = z.object({ path: z.string(), before: z.unknown(), after: z.unknown() })

const unlockRow = z.object({
  level: z.enum(["observe", "open_pr", "auto_merge_tier3", "auto_merge_tier2"]),
  state: z.enum(["reached", "partial", "locked"]),
  needs: z.string(),
  missing: z.array(z.string()),
  journeys: z.object({ covered: z.number(), total: z.number() }).nullable(),
  blockedByDecision: z.boolean(),
})

const enforcement = z.enum(["enforced", "recorded"])
const repoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/name")
  .max(200)

/** An unreadable stored policy as an INTERNAL error that says so; `hint` replaces the default. */
export const unreadable = (error: PolicyUnreadable, hint?: string) =>
  new AppError("INTERNAL", error.message, {
    expose: true,
    hint:
      hint ??
      "A founder has to repair the stored policy; agents are refused until it reads again. " +
        (error.version === null
          ? ""
          : `Save a repaired policy with baseVersion and replaceUnreadable both ${error.version}.`),
  })

const iso = (d: Date | null) => (d === null ? null : d.toISOString())

export function autonomyOperations(
  deps: HqDeps,
  decisions: FounderDecisions = FOUNDER_DECISIONS,
  opts: { policyDispatchRegistered?: boolean } = {},
) {
  const { db, now } = deps

  const get_autonomy_policy = defineOperation({
    name: "get_autonomy_policy",
    method: "GET",
    path: "/v1/autonomy/policy",
    summary: "Read the autonomy policy, what the founders decided and what is enforced",
    description:
      "The current policy and its version (0 and the defaults while none is saved), what the " +
      "founders decided (the ceiling no saved policy may exceed, and a hash of it that changes if " +
      "it ever does), the paths auto-merge never covers, whether agents are paused, whether " +
      "autopilot is on, each class's effective level and what limits it, the readiness unlocks, " +
      "and which settings hq enforces and which it only records. Read-only: the policy is changed " +
      "only by a founder through update_autonomy_policy.",
    permissions: { hq_run: ["read"] },
    input: z.object({
      repo: repoName.optional().describe("Read the readiness unlocks of this repo (owner/name)"),
    }),
    output: z.object({
      version: z.number().int().describe("0 while no policy is saved"),
      policy: policyConfig,
      updatedAt: z.string().nullable(),
      updatedBy: z.string().nullable(),
      decisions: z.object({
        levelCeiling: perClass(level),
        autoDispatch: z.boolean(),
        autoMerge: z.boolean(),
        defaultAfterTimeout: z.boolean(),
      }),
      decisionsHash: z
        .string()
        .describe("SHA-256 of the founders' decisions: it changes if they do"),
      neverAutoMerge: z.array(z.string()),
      pause: z.object({
        paused: z.boolean(),
        since: z.string().nullable(),
        by: z.string().nullable(),
        note: z.string().nullable(),
      }),
      autopilot: z.object({ on: z.boolean(), reason: z.string() }),
      effective: perClass(
        z.object({
          level,
          limitedBy: z.enum(["policy", "hard_ceiling", "founder_decision", "readiness"]).nullable(),
        }),
      ),
      unlocks: z.array(unlockRow).nullable(),
      enforcement: z.object({
        attemptsPerItem: enforcement,
        attemptsPerDay: enforcement,
        autonomy: enforcement,
        turnLimit: enforcement,
        timeoutMinutes: enforcement,
        headroomReserve: enforcement,
        notifications: enforcement,
        sandboxTools: enforcement,
      }),
    }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async (input) => {
      const at = now()
      const stored = await readPolicy(db).catch((error: unknown) => {
        throw error instanceof PolicyUnreadable ? unreadable(error) : error
      })
      const pause = await readPause(db)
      const unlocks = await loadUnlocks(db, decisions, at, input.repo)
      const effective = Object.fromEntries(
        SIGNAL_CLASSES.map((cls) => [cls, effectiveLevel(cls, stored.policy, decisions, unlocks)]),
      ) as Record<SignalClass, ReturnType<typeof effectiveLevel>>
      return {
        version: stored.version,
        policy: stored.policy,
        updatedAt: iso(stored.updatedAt),
        updatedBy: stored.updatedBy,
        decisions: {
          levelCeiling: decisions.levelCeiling,
          autoDispatch: decisions.autoDispatch.allowed,
          autoMerge: decisions.autoMerge.allowed,
          defaultAfterTimeout: decisions.defaultAfterTimeout.allowed,
        },
        decisionsHash: decisionsHash(decisions),
        neverAutoMerge: [...NEVER_AUTO_MERGE_GLOBS],
        pause: {
          paused: pause.paused,
          since: iso(pause.since),
          by: pause.by,
          note: pause.note,
        },
        autopilot: autopilotOf(stored.policy, decisions, pause.paused),
        effective,
        unlocks,
        enforcement: buildEnforcement(opts.policyDispatchRegistered === true),
      }
    },
  })

  const validate_autonomy_policy = defineOperation({
    name: "validate_autonomy_policy",
    method: "POST",
    path: "/v1/autonomy/policy/validation",
    summary: "Check a policy against what the founders decided, without saving it",
    description:
      "Judges a proposed policy exactly as a save would: unknown keys, a level above the ceiling, " +
      "a flag without its decision, a count out of range. Always answers 200 with `ok` and every " +
      "violation (at most 100), writes nothing and changes nothing. It cannot save: only a " +
      "founder's update_autonomy_policy does.",
    permissions: { hq_run: ["read"] },
    input: z.object({
      policy: z
        .unknown()
        .optional()
        .describe("The policy to judge: any value, so a wrong one gets a violation"),
    }),
    output: z.object({ ok: z.boolean(), violations: z.array(violation) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { policy: null }, output: { ok: false, violations: [] } }],
    handler: async (input) => {
      const unlocks = await loadUnlocks(db, decisions, now())
      const result = validatePolicy(input.policy, { decisions, unlocks })
      return result.ok
        ? { ok: true, violations: [] }
        : { ok: false, violations: result.violations.slice(0, VALIDATION_VIOLATIONS_MAX) }
    },
  })

  const update_autonomy_policy = defineOperation({
    name: "update_autonomy_policy",
    method: "POST",
    path: "/v1/autonomy/policy",
    summary: "Save a new version of the autonomy policy (a founder's decision)",
    description:
      "Saves `policy` as the next version if `baseVersion` is the version the founder loaded " +
      "(CONFLICT otherwise, and nothing is written). The policy is judged by the founders' " +
      "decisions: a config that exceeds them is refused with every violation, whatever its shape, " +
      "and the refusal is logged; saving what is already saved is BAD_REQUEST. The saved version " +
      "carries the founder's id and the note. If the stored policy does not read (get_autonomy_policy " +
      "answers with an error naming its version), a founder repairs it by saving a valid policy " +
      "with baseVersion and replaceUnreadable both set to that version. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      baseVersion: z
        .number()
        .int()
        .min(0)
        .describe("The version this edit starts from (0 for none)"),
      policy: z
        .unknown()
        .optional()
        .describe("The whole policy; judged by the validator, never by this schema"),
      note: z.string().max(MAX_NOTE_CHARS).optional().describe("Why, shown in the change log"),
      replaceUnreadable: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Only to repair a stored policy that does not read: the stored version (the same " +
            "number as baseVersion). Without it a save over an unreadable policy is refused. " +
            "The policy is judged exactly as every other save's is.",
        ),
    }),
    output: z.object({ version: z.number().int(), changes: z.array(change) }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { baseVersion: 0, policy: {} }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return savePolicy(db, {
        baseVersion: input.baseVersion,
        policy: input.policy,
        note: input.note,
        replaceUnreadable: input.replaceUnreadable,
        founderId,
        decisions,
        now: now(),
      })
    },
  })

  const pause_agents = defineOperation({
    name: "pause_agents",
    method: "POST",
    path: "/v1/autonomy/pause",
    summary: "Pause every agent (the kill switch, a founder's decision)",
    description:
      "Stops new attempts and the next station of a running one; a station already running " +
      "finishes. Recording signals, the verification sweep, reads and chat go on. Idempotent: if " +
      "agents are already paused nothing is written and `changed` is false, with the pause that " +
      "holds. One audit row records who and the note. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      note: z.string().max(MAX_NOTE_CHARS).optional().describe("Why, shown with the pause"),
    }),
    output: z.object({
      paused: z.literal(true),
      since: z.string().describe("When the pause that holds began"),
      by: z.string().describe("The founder who paused"),
      changed: z.boolean().describe("False when agents were already paused"),
    }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: { note: "Stand down" }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const reply = await pauseAgents(db, { founderId, note: input.note, now: now() })
      return { ...reply, since: reply.since.toISOString() }
    },
  })

  const resume_agents = defineOperation({
    name: "resume_agents",
    method: "POST",
    path: "/v1/autonomy/resume",
    summary: "Resume every agent after a pause (a founder's decision)",
    description:
      "Lets agents start attempts again. Idempotent: if nothing is paused nothing is written and " +
      "`changed` is false. One audit row records who and the note. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      note: z.string().max(MAX_NOTE_CHARS).optional().describe("Why, shown in the audit"),
    }),
    output: z.object({
      paused: z.literal(false),
      changed: z.boolean().describe("False when nothing was paused"),
    }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: {}, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return resumeAgents(db, { founderId, note: input.note, now: now() })
    },
  })

  const list_policy_changes = defineOperation({
    name: "list_policy_changes",
    method: "GET",
    path: "/v1/autonomy/policy/changes",
    summary: "List the policy's change log, newest first",
    description:
      "Every saved version with who saved it (a founder id, or `system:tuning`), when, the note, " +
      "and what changed from the version before (before and after of each setting). Read-only. " +
      UNTRUSTED,
    permissions: { hq_run: ["read"] },
    input: z.object({
      cursor: z.string().max(40).optional().describe("The nextCursor of the previous page"),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }),
    output: z.object({
      changes: z.array(
        z.object({
          version: z.number().int(),
          at: z.string(),
          by: z.string(),
          note: z.string().nullable(),
          changes: z.array(change),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async (input) => {
      const page = await listPolicyChanges(db, { cursor: input.cursor, limit: input.limit })
      return {
        changes: page.changes.map((c) => ({ ...c, at: c.at.toISOString() })),
        nextCursor: page.nextCursor,
      }
    },
  })

  const list_policy_audit = defineOperation({
    name: "list_policy_audit",
    method: "GET",
    path: "/v1/autonomy/audit",
    summary: "List the policy audit, newest first",
    description:
      "What the policy decided and who changed it: saves, refused saves, refused actions and the " +
      "rest, each with who, when and why. `seq` orders the page and is not contiguous. Read-only. " +
      UNTRUSTED,
    permissions: { hq_run: ["read"] },
    input: z.object({
      kind: z.enum(POLICY_AUDIT_KINDS).optional(),
      cursor: z.string().max(40).optional().describe("The nextCursor of the previous page"),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }),
    output: z.object({
      events: z.array(
        z.object({
          seq: z.number().int(),
          at: z.string(),
          kind: z.string(),
          actorType: z.enum(["founder", "agent", "system", "policy"]),
          actorId: z.string(),
          subject: z.string().nullable(),
          reason: z.string().nullable(),
          message: z.string().nullable(),
          detail: z.record(z.string(), z.unknown()).nullable(),
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async (input) => {
      const page = await listAudit(db, input)
      return {
        events: page.events.map((e) => ({ ...e, at: e.at.toISOString() })),
        nextCursor: page.nextCursor,
      }
    },
  })

  return [
    get_autonomy_policy,
    validate_autonomy_policy,
    update_autonomy_policy,
    pause_agents,
    resume_agents,
    list_policy_changes,
    list_policy_audit,
  ]
}
