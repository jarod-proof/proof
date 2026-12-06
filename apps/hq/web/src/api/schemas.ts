import "../zod-config"

import { z } from "zod"

import {
  LEVELS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  type NotificationEvent,
  SIGNAL_CLASSES,
  type SignalClass,
} from "../../../src/policy/constants"
import { GUARDRAIL_IDS, type GuardrailId } from "../../../src/policy/guardrails"
import { TIER_IDS } from "../../../src/policy/constants"
import { EXPERIMENT_DECISIONS, EXPERIMENT_STATUSES } from "../../../src/tuning/constants"
import { METRIC_IDS, SDLC_RANGES } from "../../../src/metrics/constants"
import type { MetricValue, SdlcView } from "../../../src/metrics/types"
import { SIGNAL_SOURCES } from "../../../src/work/machine"

import {
  commentState,
  designDetail,
  designSummary,
  designVersionDetail,
} from "../../../src/operations/design-schemas"
import { goalView, specDetail, stepItemView } from "../../../src/operations/intent-schemas"
import {
  attemptView,
  contractItemView,
  digestPipeline,
  eventView,
  needsYou,
  pullRequestSummary,
  pullRequestView,
  questionView,
  workBoard,
  workItemDetail,
  workItemSummary,
} from "../../../src/operations/work-schemas"

// The wire shapes of hq, as the client parses them. The contract test
// (apps/hq/src/web-contract.test.ts) parses real replies and the fake's with these same schemas.

const iso = z.string()

export const sessionUserSchema = z.object({ id: z.string(), email: z.string(), name: z.string() })
export type SessionUser = z.infer<typeof sessionUserSchema>

/** better-auth's get-session: `null` with no cookie, `{ session, user }` with one. */
export const sessionReplySchema = z
  .object({ session: z.unknown(), user: sessionUserSchema })
  .nullable()

export const statusSchema = z.object({ ok: z.literal(true), version: z.string() })

export const ENTRY_KINDS = ["fact", "voice", "decision", "playbook", "customer", "spec"] as const
export type EntryKind = (typeof ENTRY_KINDS)[number]
export const PROPOSAL_STATUSES = ["pending", "approved", "rejected"] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

export const proposalSchema = z.object({
  id: z.string(),
  entryId: z.string().nullable(),
  kind: z.enum(ENTRY_KINDS),
  slug: z.string(),
  baseVersion: z.number().int().nullable(),
  title: z.string(),
  body: z.object({ text: z.string() }).catchall(z.unknown()),
  reason: z.string(),
  status: z.enum(PROPOSAL_STATUSES),
  proposedBy: z.object({ type: z.enum(["person", "agent"]), id: z.string() }),
  runId: z.string().nullable(),
  decidedBy: z.string().nullable(),
  decidedAt: iso.nullable(),
  decisionNote: z.string().nullable(),
  createdAt: iso,
})
export type Proposal = z.infer<typeof proposalSchema>

export const proposalsPageSchema = z.object({
  proposals: z.array(proposalSchema),
  nextCursor: z.string().nullable(),
})

export const decisionSchema = z.object({
  status: z.enum(["approved", "rejected"]),
  entryId: z.string().optional(),
  version: z.number().int().optional(),
})
export type Decision = z.infer<typeof decisionSchema>

const runnerName = z.enum(["eve", "sandbox", "box"])
const runOutcome = z.enum(["succeeded", "failed", "stopped"])

export const factoryStatusSchema = z.object({
  now: iso,
  pendingProposals: z.number().int(),
  runners: z.array(
    z.object({
      runner: runnerName,
      lastStartedAt: iso.nullable(),
      lastOutcome: runOutcome.nullable(),
    }),
  ),
  allowance: z.object({
    day: z.string(),
    spentUsd: z.number(),
    reservedUsd: z.number(),
    capUsd: z.number(),
    grantedUsd: z.number(),
    remainingUsd: z.number(),
  }),
  // The pipeline's counts; null before hq's work tables exist. Optional so an older hq, which
  // sends no `work` key at all, still parses (zod strips a key the schema lacks, so it is named).
  work: z
    .object({
      inFlight: z.number().int(),
      needsYou: z.number().int(),
      pendingMergeApprovals: z.number().int(),
      openQuestions: z.number().int(),
    })
    .nullable()
    .optional(),
  // The kill switch, always sent (hq's own read of it, so it needs no readable policy).
  autonomy: z.object({ paused: z.boolean() }),
  // Intent (Phase 6): the active goals, the specs that wait for their items, and how a refinement
  // request is picked up. Optional so an hq older than Phase 6, which sends no `intent`, parses.
  intent: z
    .object({
      activeGoals: z.number().int(),
      specsAwaitingItems: z.number().int(),
      pickup: z.enum(["dispatch", "ask"]),
    })
    .optional(),
  // Designs (Phase 6): how many wait for a founder (in review, not merged without acceptance).
  // Optional so an hq older than Phase 6 parses.
  designs: z.object({ waitingForYou: z.number().int() }).optional(),
  // Tuning (Phase 7): experiments waiting for a founder plus pending promotions. Optional so an hq
  // older than Phase 7 parses; the Approvals badge counts it.
  tuning: z.object({ waitingForYou: z.number().int() }).optional(),
})
export type FactoryStatus = z.infer<typeof factoryStatusSchema>

// ---- intent and designs (Phase 6) ---------------------------------------------------------------
// hq's own output schemas (pure zod: operations/intent-schemas.ts and design-schemas.ts hold no
// database), parsed as the client reads them: a key hq adds is ignored, a state or an extension it
// adds is a `server` error. The strict twins in test/fake-intent.ts and test/fake-designs.ts, and
// the contract test, hold them to the real replies key for key. Every text field is data from a
// founder, an agent or someone outside hq: a screen renders it as text, never as markup.
export const goalViewSchema = goalView
export type GoalView = z.infer<typeof goalViewSchema>
export const goalsReplySchema = z.object({ goals: z.array(goalViewSchema) })

export const specDetailSchema = specDetail
export type SpecDetail = z.infer<typeof specDetailSchema>

export const designSummarySchema = designSummary
export type DesignSummary = z.infer<typeof designSummarySchema>
export const designsReplySchema = z.object({ designs: z.array(designSummarySchema) })

export const designDetailSchema = designDetail
export type DesignDetail = z.infer<typeof designDetailSchema>
export type DesignVersion = DesignDetail["versions"][number]
export type CommentView = DesignDetail["comments"][number]
export type CommentState = z.infer<typeof commentState>

export const designVersionDetailSchema = designVersionDetail
export type DesignVersionDetail = z.infer<typeof designVersionDetailSchema>

export const createdGoalSchema = z.object({ goalId: z.string() })
export const goalValueReplySchema = z.object({ current: z.number(), at: iso })
export const createdSpecSchema = z.object({
  specId: z.string(),
  slug: z.string(),
  version: z.literal(1),
})
export const refinementRequestedSchema = z.object({
  refinementId: z.string(),
  status: z.literal("requested"),
  baseVersion: z.number().int(),
})
export const itemsFromSpecSchema = z.object({
  created: z.array(stepItemView),
  existing: z.array(stepItemView),
})
export type ItemsFromSpec = z.infer<typeof itemsFromSpecSchema>
export const createdDesignSchema = z.object({ designId: z.string() })
export const commentedReplySchema = z.object({
  commentId: z.string().nullable(),
  number: z.number().int().nullable(),
  replyId: z.string().nullable(),
})
export const resolvedReplySchema = z.object({ state: commentState })
export const acceptedReplySchema = z.object({
  status: z.literal("accepted"),
  versionNumber: z.number().int(),
  headSha: z.string(),
  pullRequestUrl: z.string(),
})

export const digestSchema = z.object({
  since: iso,
  until: iso,
  hours: z.number().int(),
  summary: z.object({
    tone: z.enum(["quiet", "attention"]),
    runsFinished: z.number().int(),
    runsFailed: z.number().int(),
    pendingProposals: z.number().int(),
  }),
  decisions: z.array(
    z.object({
      proposalId: z.string(),
      entryKind: z.enum(ENTRY_KINDS),
      title: z.string(),
      reason: z.string(),
      createdAt: iso,
    }),
  ),
  events: z.array(
    z.object({
      at: iso,
      kind: z.enum(["run", "proposal"]),
      ref: z.string(),
      text: z.string(),
      result: z.enum([
        "started",
        "succeeded",
        "failed",
        "stopped",
        "proposed",
        "approved",
        "rejected",
      ]),
      costUsd: z.number().nullable(),
    }),
  ),
  spend: z.object({
    totalUsd: z.number(),
    estimatedUsd: z.number(),
    bySource: z.array(z.object({ source: z.enum(["eve", "build", "box"]), amountUsd: z.number() })),
  }),
  health: z.object({ stuckRuns: z.number().int(), lastRunStartedAt: iso.nullable() }),
  productHealth: z.object({ connected: z.literal(false) }),
  deploys: z.object({ connected: z.literal(false) }),
  // The pipeline's part (hq's own schema); null before hq's work tables exist. Optional so an
  // older hq, which sends no `pipeline` key at all, still parses.
  pipeline: digestPipeline.nullable().optional(),
})
export type Digest = z.infer<typeof digestSchema>
export type DigestPipeline = z.infer<typeof digestPipeline>

export const policySchema = z.object({
  spend: z.object({
    dailyCapUsd: z.number(),
    maxGrantRequestUsd: z.number(),
    maxGrantRequestsPerDay: z.number().int(),
    staleHoldMinutes: z.number().int(),
    slackDailyGrantCapUsd: z.number(),
    grantedTodayUsd: z.number(),
  }),
  approvals: z.object({
    personOnly: z.array(z.object({ resource: z.string(), actions: z.array(z.string()) })),
  }),
  founders: z.number().int(),
})
export type Policy = z.infer<typeof policySchema>

// The work pipeline. These ARE hq's own output schemas (operations/work-schemas.ts, which holds
// only zod and the pure vocabulary of work/*, so it ships to the browser): the app parses exactly
// what hq promises, enums included, so a state or kind hq adds without the app fails loudly as a
// `server` error instead of rendering as something else.
export const workBoardSchema = workBoard
export type WorkBoard = z.infer<typeof workBoardSchema>
export const workItemSummarySchema = workItemSummary
export type WorkItemSummary = z.infer<typeof workItemSummarySchema>
export const workItemDetailSchema = workItemDetail
export type WorkItemDetail = z.infer<typeof workItemDetailSchema>
export const needsYouSchema = needsYou
export type NeedsYou = z.infer<typeof needsYouSchema>
export const attemptViewSchema = attemptView
export type AttemptView = z.infer<typeof attemptViewSchema>
export const questionViewSchema = questionView
export type QuestionView = z.infer<typeof questionViewSchema>
export const contractItemViewSchema = contractItemView
export type ContractItemView = z.infer<typeof contractItemViewSchema>
export const pullRequestViewSchema = pullRequestView
export type PullRequestView = z.infer<typeof pullRequestViewSchema>
export const pullRequestSummarySchema = pullRequestSummary
export const eventViewSchema = eventView
export type EventView = z.infer<typeof eventViewSchema>

export const workItemsPageSchema = z.object({
  items: z.array(workItemSummarySchema),
  nextCursor: z.string().nullable(),
})
export type WorkItemsPage = z.infer<typeof workItemsPageSchema>

/** What each founder operation answers (work-founder.ts). */
export const createdWorkItemSchema = z.object({ itemId: z.string(), displayId: z.string() })
export const mergeApprovalReplySchema = z.object({
  status: z.literal("approved"),
  headSha: z.string(),
  pullRequestUrl: z.string(),
})
export const stateReplySchema = z.object({ state: workItemSummarySchema.shape.state })
export const stoppedReplySchema = z.object({ state: z.literal("stopped") })
export const retryReplySchema = z.object({ attemptLimit: z.number().int() })
export const revertReplySchema = z.object({ state: z.literal("reopened") })

export type WorkState = WorkItemSummary["state"]
export type AttemptKind = AttemptView["kind"]

/** hq's `{ error: { code, message, hint? } }` (an AppError). */
export const errorEnvelopeSchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), hint: z.string().optional() }),
})
/** better-auth's own error body, as `/api/auth/*` answers it. */
export const authErrorSchema = z.object({ message: z.string(), code: z.string().optional() })
/** What a refused boot answers: a string `error`, no code. */
export const refusedBodySchema = z.object({ error: z.literal("service unavailable") })

// ---- autonomy and readiness (Phase 5) ---------------------------------------------------------
// What hq's operations of operations/autonomy.ts, enforce.ts and readiness.ts answer, as the client
// parses it. They cannot be hq's own output schemas (those files import the data layer), so the
// strict twins in test/fake-autonomy.ts and the contract test hold these to the real replies. The
// vocabulary (levels, signal classes, notification events) is the pure engine's own, so a level or
// class hq adds without the app fails loudly as a `server` error instead of rendering as another.
// `finding` and every `evidence` item are plain text hq stored capped: a screen renders them as text,
// never as markup, a link or an image.

const level = z.enum(LEVELS)
const perClass = <T extends z.ZodType>(value: T) =>
  z.object(Object.fromEntries(SIGNAL_CLASSES.map((c) => [c, value])) as Record<SignalClass, T>)
const enforcement = z.enum(["enforced", "recorded"])

export const policyConfigSchema = z.object({
  autonomy: perClass(level),
  tiers: z.object({
    tier1: z.object({ paths: z.array(z.string()), checks: z.string() }),
    tier2: z.object({
      paths: z.array(z.string()),
      journeys: z.array(z.object({ id: z.string(), name: z.string(), paths: z.array(z.string()) })),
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
    ) as Record<NotificationEvent, z.ZodEnum<{ push: "push"; digest: "digest"; off: "off" }>>,
  ),
  sandboxTools: z.array(z.string()),
  guardrails: z.object(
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
  ),
})
export type PolicyConfigView = z.infer<typeof policyConfigSchema>

export const unlockRowSchema = z.object({
  level: z.enum(["observe", "open_pr", "auto_merge_tier3", "auto_merge_tier2"]),
  state: z.enum(["reached", "partial", "locked"]),
  needs: z.string(),
  missing: z.array(z.string()),
  journeys: z.object({ covered: z.number(), total: z.number() }).nullable(),
  blockedByDecision: z.boolean(),
})
export type UnlockView = z.infer<typeof unlockRowSchema>

export const pauseStateSchema = z.object({
  paused: z.boolean(),
  since: iso.nullable(),
  by: z.string().nullable(),
  note: z.string().nullable(),
})

export const autonomyPolicySchema = z.object({
  version: z.number().int(),
  policy: policyConfigSchema,
  updatedAt: iso.nullable(),
  updatedBy: z.string().nullable(),
  decisions: z.object({
    levelCeiling: perClass(level),
    autoDispatch: z.boolean(),
    autoMerge: z.boolean(),
    defaultAfterTimeout: z.boolean(),
  }),
  decisionsHash: z.string(),
  neverAutoMerge: z.array(z.string()),
  pause: pauseStateSchema,
  autopilot: z.object({ on: z.boolean(), reason: z.string() }),
  effective: perClass(
    z.object({
      level,
      limitedBy: z.enum(["policy", "hard_ceiling", "founder_decision", "readiness"]).nullable(),
    }),
  ),
  unlocks: z.array(unlockRowSchema).nullable(),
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
})
export type AutonomyPolicyView = z.infer<typeof autonomyPolicySchema>

/** One thing a policy does that the founders' decisions do not allow. */
export const violationSchema = z.object({ path: z.string(), rule: z.string(), message: z.string() })
export type ViolationView = z.infer<typeof violationSchema>
export const validationReplySchema = z.object({
  ok: z.boolean(),
  violations: z.array(violationSchema),
})

// `before` is missing when the leaf did not exist before (a repair over an unreadable stored policy
// diffs against what is stored, which has none of the keys): JSON drops an undefined, so the key may
// be absent and is still a change. (Found on the live screen: a required `before` read hq's 200 as a
// server error after the repair had saved.)
const policyChangeSchema = z.object({
  path: z.string(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
})
export const savedPolicyReplySchema = z.object({
  version: z.number().int(),
  changes: z.array(policyChangeSchema),
})
export const policyChangeEntrySchema = z.object({
  version: z.number().int(),
  at: iso,
  by: z.string(),
  note: z.string().nullable(),
  changes: z.array(policyChangeSchema),
})
export type PolicyChangeView = z.infer<typeof policyChangeEntrySchema>
export const policyChangesPageSchema = z.object({
  changes: z.array(policyChangeEntrySchema),
  nextCursor: z.string().nullable(),
})

export const auditEventSchema = z.object({
  seq: z.number().int(),
  at: iso,
  kind: z.string(),
  actorType: z.enum(["founder", "agent", "system", "policy"]),
  actorId: z.string(),
  subject: z.string().nullable(),
  reason: z.string().nullable(),
  message: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
})
export type AuditEventView = z.infer<typeof auditEventSchema>
export const auditPageSchema = z.object({
  events: z.array(auditEventSchema),
  nextCursor: z.string().nullable(),
})

export const pauseReplySchema = z.object({
  paused: z.literal(true),
  since: iso,
  by: z.string(),
  changed: z.boolean(),
})
export const resumeReplySchema = z.object({ paused: z.literal(false), changed: z.boolean() })

export const mergeVerdictSchema = z.object({
  itemId: z.string(),
  displayId: z.string(),
  signalClass: z.string(),
  requires: z.enum(["founder", "policy"]),
  tier: z.enum(["tier1", "tier2", "tier3"]),
  reasons: z.array(z.string()),
  pathsKnown: z.boolean(),
  autoMergeEnabled: z.boolean(),
  policyMerged: z.object({ policyVersion: z.number().int(), at: iso }).nullable(),
})
export type MergeVerdictView = z.infer<typeof mergeVerdictSchema>

const probeStatus = z.enum(["pass", "partial", "missing", "unknown"])
const readinessCheckSchema = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  // Plain text, capped by hq, never markup: render it as text.
  finding: z.string().nullable(),
  status: probeStatus,
  source: z.enum(["probe", "attested", "none"]),
  evidence: z.array(z.string()),
  probedAt: iso.nullable(),
  attestedBy: z.string().nullable(),
  expiresAt: iso.nullable(),
  probeKind: z.string().nullable(),
  attestable: z.boolean(),
})
export type ReadinessCheckView = z.infer<typeof readinessCheckSchema>
const repoReadinessSchema = z.object({
  repo: z.string(),
  probedAt: iso.nullable(),
  passing: z.number().int(),
  total: z.literal(10),
  groups: z.array(
    z.object({
      id: z.enum(["reproduce", "detect", "verify", "undo"]),
      name: z.string(),
      why: z.string(),
      checks: z.array(readinessCheckSchema),
    }),
  ),
  unlocks: z.array(unlockRowSchema),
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
export type RepoReadinessView = z.infer<typeof repoReadinessSchema>
export const readinessSchema = z.object({ repos: z.array(repoReadinessSchema) })
export type ReadinessView = z.infer<typeof readinessSchema>

export const attestedReplySchema = z.object({ expiresAt: iso })
export const probeRequestedReplySchema = z.object({ requestedAt: iso })
export const setupReplySchema = z.object({
  itemId: z.string(),
  displayId: z.string(),
  brief: z.string(),
  started: z.boolean(),
  dispatch: z.enum(["label", "claim"]),
  message: z.string().nullable(),
})
export type SetupReply = z.infer<typeof setupReplySchema>

// get_sdlc (Phase 7): the web's mirror of `sdlcViewSchema` in operations/sdlc.ts (that file imports
// hq's data layer, which the browser bundle cannot). The contract test parses the real body with
// both and compares the fixture to it value for value.
export type { MetricValue, SdlcView }
const sdlcNumber = z.number().nullable()
const metricValueSchema = z.object({
  id: z.enum(METRIC_IDS),
  label: z.string(),
  state: z.enum(["value", "no_data", "not_connected"]),
  value: sdlcNumber,
  unit: z.enum(["percent", "minutes", "count", "ratio", "usd"]),
  n: z.number().int().nullable(),
  lowSample: z.boolean(),
  previous: sdlcNumber,
  trend: z.enum(["better", "worse", "same"]).nullable(),
  guardrail: z
    .object({
      state: z.enum(["within", "watch", "breached", "no_data"]),
      kind: z.enum(["guardrail", "target"]),
      direction: z.enum(["max", "min"]),
      limit: z.number(),
    })
    .nullable(),
  note: z.string(),
})
export const sdlcViewSchema = z.object({
  range: z.enum(SDLC_RANGES),
  from: iso,
  to: iso,
  generatedAt: iso,
  groups: z.array(
    z.object({
      id: z.enum(["instability", "throughput", "efficiency", "outcome"]),
      title: z.string(),
      sub: z.string(),
      tiles: z.array(metricValueSchema),
    }),
  ),
  goals: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      label: z.string(),
      unit: z.string(),
      current: sdlcNumber,
      target: z.number(),
      progressPct: sdlcNumber,
    }),
  ),
  stages: z.array(
    z.object({
      stage: z.enum(["triage", "plan", "attempt", "review"]),
      medianMinutes: sdlcNumber,
      n: z.number().int(),
    }),
  ),
  deploy: z.object({ connected: z.literal(false) }),
  series: z.array(z.object({ start: iso, label: z.string(), count: z.number().int() })),
  sources: z.array(
    z.object({
      source: z.enum(SIGNAL_SOURCES),
      connected: z.boolean(),
      items: z.number().int().nullable(),
      autoResolvedPct: sdlcNumber,
      medianMinutes: sdlcNumber,
      reopened: z.number().int().nullable(),
    }),
  ),
  roles: z.array(
    z.object({
      role: z.enum(["triager", "fixer", "reviewer", "verifier"]),
      count: z.number().int(),
      detail: z.array(z.object({ label: z.string(), count: z.number().int() })),
    }),
  ),
}) satisfies z.ZodType<SdlcView>

// ---- Tuning (Phase 7) ----------------------------------------------------------------------------
// The web's mirror of operations/tuning.ts and operations/tuning-proposals.ts (those files
// import the database, so the browser cannot). The vocabularies come from the same constant
// modules hq's schemas use, never retyped; the ones that live only in db/schema (a proposal's
// kind and source, an experiment's window kind, a proposal's decided statuses) are pinned to it
// by web-contract.test.ts. The contract rows parse hq's replies and the fake's with these.

export const PROPOSAL_KINDS = ["experiment", "promotion"] as const
export const PROPOSAL_SOURCES = ["tuner", "earned_autonomy"] as const
export const GUARDRAIL_STATES = ["within", "watch", "breached", "no_data"] as const
export const EXPERIMENT_TONES = ["ok", "attention", "bad"] as const
export const WINDOW_KINDS = ["items", "days"] as const
/** What a decision leaves a proposal as: the stored statuses but `pending`. */
export const PROPOSAL_DECIDED_STATUSES = ["accepted", "declined"] as const

export const experimentViewSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  hypothesis: z.string(),
  status: z.enum(EXPERIMENT_STATUSES),
  label: z.string(),
  tone: z.enum(EXPERIMENT_TONES),
  changeText: z.string(),
  scopeText: z.string(),
  progress: z.object({
    done: z.number(),
    of: z.number(),
    pct: z.number(),
    label: z.string(),
  }),
  sofar: z.string(),
  guardrails: z.array(
    z.object({
      id: z.enum(GUARDRAIL_IDS),
      text: z.string(),
      state: z.enum(GUARDRAIL_STATES),
    }),
  ),
  widening: z.boolean(),
  decision: z.enum(EXPERIMENT_DECISIONS).nullable(),
  startedAt: iso,
  awaitingFounder: z.boolean(),
  expiresAt: iso.nullable(),
})
export type ExperimentView = z.infer<typeof experimentViewSchema>

export const tunerProposalViewSchema = z.object({
  id: z.string(),
  kind: z.enum(PROPOSAL_KINDS),
  source: z.enum(PROPOSAL_SOURCES),
  title: z.string(),
  evidence: z.string(),
  risk: z.string(),
  changes: z.array(policyChangeSchema),
  createdAt: iso,
})
export type TunerProposalView = z.infer<typeof tunerProposalViewSchema>

export const ladderEntryViewSchema = z.object({
  cls: z.enum(SIGNAL_CLASSES),
  label: z.string(),
  connected: z.boolean(),
  level: z.enum(LEVELS),
  nextLevel: z.enum(LEVELS).nullable(),
  rule: z.string(),
  progress: z.object({ have: z.number(), need: z.number(), label: z.string() }),
  eligible: z.boolean(),
  blockedBy: z.enum(["founder_decision", "readiness"]).nullable(),
  demotionDue: z.boolean(),
  anchorItemId: z.string().nullable(),
  counted: z.array(z.object({ displayId: z.string(), prNumber: z.number().int().nullable() })),
  enforced: z.boolean(),
})
export type LadderEntryView = z.infer<typeof ladderEntryViewSchema>

const guardrailConfigSchema = z.object({
  kind: z.enum(["guardrail", "target"]),
  direction: z.enum(["max", "min"]),
  limit: z.number(),
})
export type GuardrailConfigView = z.infer<typeof guardrailConfigSchema>

export const tuningViewSchema = z.object({
  now: iso,
  experiments: z.array(experimentViewSchema),
  proposals: z.array(tunerProposalViewSchema),
  ladder: z.array(ladderEntryViewSchema),
  changeLog: z.array(
    policyChangeEntrySchema.extend({
      experiment: z
        .object({ id: z.string(), number: z.number().int(), title: z.string(), status: z.string() })
        .nullable(),
    }),
  ),
  guardrails: z.object({
    changeFailRate: guardrailConfigSchema,
    reworkRate: guardrailConfigSchema,
    failedRecovery: guardrailConfigSchema,
    attemptsPerFix: guardrailConfigSchema,
    stillResolved24h: guardrailConfigSchema,
  }),
  experimentPaths: z.array(z.string()),
})
export type TuningView = z.infer<typeof tuningViewSchema>
export type TuningChangeLogEntry = TuningView["changeLog"][number]

export const createdExperimentSchema = z.object({
  experimentId: z.string(),
  number: z.number().int(),
  status: z.literal("running"),
  policyVersion: z.number().int(),
  widening: z.boolean(),
})
export type CreatedExperiment = z.infer<typeof createdExperimentSchema>
export const experimentDecisionReplySchema = z.object({ status: z.enum(EXPERIMENT_STATUSES) })
export const proposalDecisionReplySchema = z.object({
  status: z.enum(PROPOSAL_DECIDED_STATUSES),
  experimentId: z.string().optional(),
  policyVersion: z.number().int().optional(),
})
export type ProposalDecisionReply = z.infer<typeof proposalDecisionReplySchema>

/** The input of `create_experiment`: what the client sends and what the fake validates again. */
export interface ExperimentDraftInput {
  title: string
  hypothesis: string
  changes: { path: string; after: number | string }[]
  primaryMetric: (typeof METRIC_IDS)[number]
  guardrails: { id: GuardrailId; limit?: number }[]
  window: { kind: (typeof WINDOW_KINDS)[number]; n: number }
  autoKeep?: boolean
  proposalId?: string
}

// replay_policy_change (T13's shape, C8): a dry run, labelled "would have" on the screen.
export const replayRowSchema = z.object({
  itemId: z.string(),
  displayId: z.string(),
  title: z.string(),
  cls: z.enum(SIGNAL_CLASSES),
  at: iso,
  outcome: z.enum(["done", "reopened", "stopped", "open"]),
  start: z.object({ before: z.string(), after: z.string() }),
  dispatch: z.object({ before: z.string(), after: z.string() }),
  merge: z
    .object({
      before: z.enum(["founder", "policy"]),
      after: z.enum(["founder", "policy"]),
      tier: z.enum(TIER_IDS),
      reasons: z.array(z.string()),
    })
    .nullable(),
  what: z.string(),
})
export const replayReportSchema = z.object({
  days: z.number().int(),
  from: iso,
  to: iso,
  baseVersion: z.number().int(),
  evaluated: z.number().int(),
  headline: z.string(),
  blocked: z.object({ message: z.string(), violations: z.array(violationSchema) }).nullable(),
  notes: z.array(z.string()),
  changes: z.array(policyChangeSchema),
  cannotReplay: z.array(z.string()),
  limits: z.string(),
  startsRefused: z.number().int(),
  startsNewlyAllowed: z.number().int(),
  dispatch: z.object({ allowedBefore: z.number().int(), allowedAfter: z.number().int() }),
  mergeByPolicyBefore: z.number().int(),
  mergeByPolicy: z.number().int(),
  mergeByPolicyLaterReopened: z.number().int(),
  mergeStaysFounder: z.object({
    total: z.number().int(),
    tiers: z.record(z.string(), z.number().int()),
    reasons: z.record(z.string(), z.number().int()),
  }),
  rowsTotal: z.number().int(),
  rows: z.array(replayRowSchema),
})
export type ReplayReport = z.infer<typeof replayReportSchema>
export type ReplayRowView = z.infer<typeof replayRowSchema>
