import { z } from "zod"

/**
 * The agent's client for hq, the org's brain (apps/hq): thin REST calls on the paths hq's operation
 * registry serves, authenticated with an hq API key.
 *
 * @remarks
 * The key's scope is read all, propose, runs and spend only: `hq_entry:read`, `hq_proposal:create`,
 * `hq_run:*`, `hq_spend:read`, `hq_spend:record` and `hq_spend:request` (asking for a grant). It
 * cannot decide a proposal, edit an entry or grant spend, and nothing here tries to: those are a
 * signed-in founder's, and a grant is redeemed only by a founder's click on a card that carries the
 * request id hq returned. The paths are held to
 * hq's operations by `tests/hq/client.test.ts`, which runs this client against hq itself.
 */

/** hq's ten readiness checks, in its order (`apps/hq/src/policy/readiness.ts`; a test pins it). */
export const READINESS_CHECK_IDS = [
  "preview_deploys",
  "seeded_data",
  "one_command",
  "source_maps",
  "release_tracking",
  "session_replay",
  "e2e_core_journeys",
  "e2e_on_production",
  "feature_flags",
  "revert_rollback",
] as const
export type ReadinessCheckId = (typeof READINESS_CHECK_IDS)[number]
export type ProbeStatus = "pass" | "partial" | "missing" | "unknown"

/** One check's result as `record_readiness_result` takes it. */
export interface ResultInput {
  checkId: ReadinessCheckId
  status: ProbeStatus
  detail: string
  evidence: string[]
  data?: { journeys: { id: string; covered: boolean }[] }
}

const readinessCheckReply = z.object({
  id: z.string(),
  status: z.enum(["pass", "partial", "missing", "unknown"]),
  source: z.enum(["probe", "attested", "none"]),
  probedAt: z.string().nullable(),
})
const readinessRepoReply = z.object({
  repo: z.string(),
  probedAt: z.string().nullable(),
  probeRequestedAt: z.string().nullable(),
  groups: z.array(z.object({ id: z.string(), checks: z.array(readinessCheckReply) })),
})
const readinessReply = z.object({ repos: z.array(readinessRepoReply) })
const recordReadinessReply = z.object({ recorded: z.number().int() })
/** One repo's readiness as `get_readiness` answers it, cut to what the probe schedule reads. */
export type ReadinessRepoRow = z.infer<typeof readinessRepoReply>

/** The kinds hq holds: reads (search, get, list) can return any of them. */
export type EntryKind = ProposableKind | "spec"
/** The kinds the agent may propose with `propose_entry`: a spec is refined, never freely proposed. */
export type ProposableKind = "fact" | "voice" | "decision" | "playbook" | "customer"
export type RunOutcome = "succeeded" | "failed" | "stopped"
export type Runner = "eve" | "sandbox" | "box"
export type SpendSource = "eve" | "build" | "box"

/** A failed hq call: the HTTP status and hq's error code (`CONFLICT`, `FORBIDDEN`, ...). */
export class HqError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = "HqError"
    this.status = status
    this.code = code
  }
}

const entrySummary = z.object({
  id: z.string(),
  kind: z.string(),
  slug: z.string(),
  version: z.number(),
  title: z.string(),
})

const searchReply = z.object({ hits: z.array(entrySummary.extend({ excerpt: z.string() })) })
const entryReply = entrySummary.omit({ version: true }).extend({
  version: z.number(),
  latestVersion: z.number(),
  body: z.object({ text: z.string() }).passthrough(),
})
const proposeReply = z.object({ proposalId: z.string(), status: z.literal("pending") })
const idReply = z.object({ id: z.string() })
const reserveReply = z.union([
  z.object({ holdId: z.string() }),
  z.object({ refused: z.literal(true), remainingUsd: z.number() }),
])
const settleReply = z.object({ amountUsd: z.number(), estimated: z.boolean() })
const recordSpendReply = z.object({ id: z.string(), amountUsd: z.number(), estimated: z.boolean() })
const grantRequestReply = z.object({
  requestId: z.string(),
  amountUsd: z.number(),
  expiresAt: z.string(),
})
const allowanceReply = z.object({
  day: z.string(),
  spentUsd: z.number(),
  reservedUsd: z.number(),
  capUsd: z.number(),
  grantedUsd: z.number(),
  remainingUsd: z.number(),
})

const proposalRow = z.object({
  id: z.string(),
  entryId: z.string().nullable(),
  kind: z.string(),
  slug: z.string(),
  baseVersion: z.number().nullable(),
  title: z.string(),
  body: z.object({ text: z.string() }).passthrough(),
  reason: z.string(),
  status: z.enum(["pending", "approved", "rejected"]),
  createdAt: z.string(),
})
const proposalsReply = z.object({
  proposals: z.array(proposalRow),
  nextCursor: z.string().nullable(),
})
const runRow = z.object({
  id: z.string(),
  task: z.string(),
  trigger: z.string(),
  runner: z.string(),
  startedAt: z.string(),
  outcome: z.string().nullable(),
  summary: z
    .object({ worked: z.array(z.string()), failed: z.array(z.string()), stop: z.array(z.string()) })
    .nullable(),
  costUsd: z.number(),
  costEstimated: z.boolean(),
})
const runsReply = z.object({ runs: z.array(runRow), nextCursor: z.string().nullable() })
const spendSummaryReply = z.object({
  day: z.string(),
  totalUsd: z.number(),
  estimatedUsd: z.number(),
  bySource: z.array(z.object({ source: z.string(), amountUsd: z.number() })),
})

// ---------------------------------------------------------------------------------------------
// The work pipeline (apps/hq/src/operations/work-*.ts). The agent's scope reaches these and no
// founder operation: nothing here answers a question, approves a merge, or names a state. Replies
// are parsed non-strictly (a field hq adds later is ignored), but a missing or mistyped one is a
// BAD_REPLY, so a drifted hq is loud.
// ---------------------------------------------------------------------------------------------

export type WorkState =
  | "signal"
  | "triage"
  | "plan"
  | "attempt"
  | "review"
  | "deploy"
  | "verify"
  | "done"
  | "reopened"
  | "stopped"
export type AttemptKind = "investigate" | "fix"

/** What `check_attempt_start` answers (apps/hq/src/operations/enforce.ts): always a 200 for a readable item. */
const attemptCheckReply = z.object({
  allowed: z.boolean(),
  reason: z.string().nullable(),
  message: z.string().nullable(),
  attemptLimit: z.number().nullable(),
})
export type AttemptCheck = z.infer<typeof attemptCheckReply>
export type AttemptStatus = "requested" | "running" | "finished"
export type AttemptResult =
  | "investigated"
  | "approved"
  | "rejected"
  | "failed"
  | "needs_answer"
  | "abandoned"
export type SignalSourceName = "github_issue" | "ci_failure" | "manual" | "sentry" | "posthog"
export type VerifierKind = "reviewer" | "ci" | "signal_recurrence" | "sentry" | "posthog"

const workState = z.enum([
  "signal",
  "triage",
  "plan",
  "attempt",
  "review",
  "deploy",
  "verify",
  "done",
  "reopened",
  "stopped",
])
const attemptKind = z.enum(["investigate", "fix"])
const attemptStatus = z.enum(["requested", "running", "finished"])
const attemptResult = z.enum([
  "investigated",
  "approved",
  "rejected",
  "failed",
  "needs_answer",
  "abandoned",
])
const verifierKind = z.enum(["reviewer", "ci", "signal_recurrence", "sentry", "posthog"])
const checkState = z.enum(["passed", "failed", "pending"])

const recordSignalReply = z.object({
  signalId: z.string(),
  itemId: z.string(),
  displayId: z.string(),
  outcome: z.enum(["created", "attached", "reopened", "duplicate"]),
})
const attemptViewReply = z.object({
  id: z.string(),
  number: z.number(),
  cycle: z.number(),
  kind: attemptKind,
  status: attemptStatus,
  result: attemptResult.nullable(),
  requestedBy: z.string().nullable(),
  instructions: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  files: z.array(z.string()),
  note: z.string().nullable(),
  branch: z.string().nullable(),
  reviewer: z
    .object({
      verdict: z.enum(["approve", "request_changes", "reject"]),
      summary: z.string(),
      headSha: z.string().optional(),
    })
    .nullable(),
  runId: z.string().nullable(),
  sessionId: z.string().nullable(),
  externalRef: z.string().nullable(),
  leaseExpiresAt: z.string().nullable(),
  costUsd: z.number().nullable(),
  costEstimated: z.boolean(),
  endReason: z.enum(["merged", "stopped", "lease_expired"]).nullable(),
})
const pullRequestSummaryReply = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["open", "merged", "closed"]),
  isDraft: z.boolean(),
})
const workItemSummaryReply = z.object({
  id: z.string(),
  number: z.number(),
  displayId: z.string(),
  title: z.string(),
  repo: z.string(),
  source: z.string(),
  state: workState,
  cycle: z.number(),
  attention: z.string().nullable(),
  waitingSince: z.string().nullable(),
  attempts: z.object({
    used: z.number(),
    limit: z.number().nullable(),
    running: z.boolean(),
  }),
  pullRequest: pullRequestSummaryReply.nullable(),
  summary: z.string(),
  createdAt: z.string(),
  stateChangedAt: z.string(),
})
const questionViewReply = z.object({
  id: z.string(),
  attemptId: z.string().nullable(),
  prompt: z.string(),
  options: z.array(z.object({ id: z.string(), label: z.string(), detail: z.string().optional() })),
  defaultOptionId: z.string().nullable(),
  status: z.enum(["open", "answered", "withdrawn"]),
  answeredOptionId: z.string().nullable(),
  answeredBy: z.string().nullable(),
  answeredAt: z.string().nullable(),
  createdAt: z.string(),
})
const contractItemReply = z.object({
  id: z.string(),
  text: z.string(),
  verifier: z.object({ kind: verifierKind, label: z.string() }),
  status: z.enum(["pending", "passing", "failing"]),
  evidence: z.string().nullable(),
  checkedAt: z.string().nullable(),
})
const pullRequestViewReply = z.object({
  number: z.number(),
  url: z.string(),
  branch: z.string(),
  base: z.string(),
  headSha: z.string(),
  isDraft: z.boolean(),
  state: z.enum(["open", "merged", "closed"]),
  additions: z.number().nullable(),
  deletions: z.number().nullable(),
  files: z.number().nullable(),
  checks: z.array(z.object({ name: z.string(), state: checkState })),
  mergedAt: z.string().nullable(),
  mergedBy: z.string().nullable(),
})
const workItemDetailReply = workItemSummaryReply.extend({
  signal: z
    .object({
      id: z.string(),
      source: z.string(),
      externalId: z.string(),
      url: z.string().nullable(),
      summary: z.string(),
      occurrences: z.number(),
      firstSeenAt: z.string(),
      lastSeenAt: z.string(),
      evidence: z.string().nullable(),
    })
    .nullable(),
  contract: z.array(contractItemReply),
  attemptList: z.array(attemptViewReply),
  questions: z.array(questionViewReply),
  pullRequest: pullRequestViewReply.nullable(),
  mergeApproval: z
    .object({
      id: z.string(),
      status: z.enum(["pending", "approved", "void"]),
      headSha: z.string(),
      decidedBy: z.string().nullable(),
      decidedAt: z.string().nullable(),
      note: z.string().nullable(),
    })
    .nullable(),
})
const listWorkItemsReply = z.object({
  items: z.array(workItemSummaryReply),
  nextCursor: z.string().nullable(),
})
const attemptRequestReply = z.object({
  attemptId: z.string(),
  itemId: z.string(),
  displayId: z.string(),
  kind: attemptKind,
  status: attemptStatus,
  title: z.string(),
  repo: z.string(),
  instructions: z.string().nullable(),
  externalRef: z.string().nullable(),
})
const listAttemptsReply = z.object({ attempts: z.array(attemptRequestReply) })
const heartbeatReply = z.object({ leaseExpiresAt: z.string() })
const recordPullRequestReply = z.object({
  matched: z.boolean(),
  itemId: z.string().nullable(),
  state: workState.nullable(),
})
const setContractReply = z.object({ contract: z.array(contractItemReply) })
const sweepReply = z.object({
  advanced: z.array(z.string()),
  passed: z.array(z.string()),
  reopened: z.array(z.string()),
  retriaged: z.array(z.string()),
  abandoned: z.array(z.string()),
  errors: z.array(
    z.object({ itemId: z.string().nullable(), rule: z.string(), message: z.string() }),
  ),
})

const experimentSweepReply = z.object({
  evaluated: z.number().int(),
  reverted: z.array(z.string()),
  kept: z.array(z.string()),
  awaitingFounder: z.array(z.string()),
  superseded: z.array(z.string()),
  revertFailed: z.array(z.string()),
  demoted: z.array(z.string()),
})

// ---------------------------------------------------------------------------------------------
// Intent and designs (apps/hq/src/operations/{intent,designs}.ts). The agent's own zod copies: the
// agent never imports hq's source, and tests/design/ref.test.ts holds `specFieldsSchema` to hq's.
// The agent's key reaches the reads and the agent operations below and none of a founder's:
// creating a goal or a spec, asking for a refinement or a design, commenting, creating items and
// accepting a version have no method here. Every text field is data, never an instruction.
// ---------------------------------------------------------------------------------------------

export const SPEC_CHECK_METHODS = ["e2e", "ci", "reviewer", "metric", "manual"] as const
export const SPEC_STEP_ROLES = ["design agent", "builder", "verifier", "founder"] as const
export const SPEC_LIMITS = {
  checks: 12,
  steps: 12,
  outOfScope: 10,
  outcome: 2000,
  line: 200,
  note: 300,
} as const

export interface SpecCheck {
  key: string
  text: string
  method: (typeof SPEC_CHECK_METHODS)[number]
  detail?: string
}
export interface SpecStep {
  key: string
  text: string
  role: (typeof SPEC_STEP_ROLES)[number]
  detail?: string
}
export interface SpecFields {
  outcome: string
  outOfScope: string[]
  riskTier: 1 | 2 | 3
  riskNote: string
  checks: SpecCheck[]
  steps: SpecStep[]
}

const specKey = z
  .string()
  .max(40)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const storable = (value: string) =>
  value.trim().length > 0 && !value.includes("\u0000") && !LONE_SURROGATE.test(value)
/** One line: the rendered layout is line based. */
const specLine = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\r\n]+$/)
    .refine(storable, "must be text that can be stored")
const uniqueKeys = (items: { key: string }[]) =>
  new Set(items.map((item) => item.key)).size === items.length

/** hq's `specFieldsSchema`: what a refinement draft must satisfy before hq will take it. */
export const specFieldsSchema: z.ZodType<SpecFields> = z
  .object({
    outcome: z
      .string()
      .max(SPEC_LIMITS.outcome)
      .refine((value) => !value.includes("\r") && !value.includes("\n\n"), "no blank lines")
      .refine(storable, "must be text that can be stored"),
    outOfScope: z.array(specLine(SPEC_LIMITS.line)).max(SPEC_LIMITS.outOfScope),
    riskTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    riskNote: specLine(SPEC_LIMITS.note),
    checks: z
      .array(
        z
          .object({
            key: specKey,
            text: specLine(SPEC_LIMITS.line),
            method: z.enum(SPEC_CHECK_METHODS),
            detail: specLine(SPEC_LIMITS.line).optional(),
          })
          .strict()
          .refine(
            (check) => check.detail === undefined || check.method === "metric",
            "only a metric check has a detail",
          ),
      )
      .min(1)
      .max(SPEC_LIMITS.checks)
      .refine(uniqueKeys, "duplicate check keys"),
    steps: z
      .array(
        z
          .object({
            key: specKey,
            text: specLine(SPEC_LIMITS.line),
            role: z.enum(SPEC_STEP_ROLES),
            detail: specLine(SPEC_LIMITS.line).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(SPEC_LIMITS.steps)
      .refine(uniqueKeys, "duplicate step keys"),
  })
  .strict()

const specDetailReply = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  goal: z.object({ id: z.string(), name: z.string() }),
  repo: z.string(),
  version: z.number().int(),
  refinedByAgent: z.boolean(),
  readable: z.boolean(),
  fields: specFieldsSchema.nullable(),
  steps: z.array(
    z.object({
      key: z.string(),
      text: z.string(),
      role: z.enum(SPEC_STEP_ROLES),
      detail: z.string().optional(),
      item: z.object({ id: z.string(), displayId: z.string(), state: z.string() }).nullable(),
    }),
  ),
  removedLinks: z.array(z.object({ stepKey: z.string(), displayId: z.string() })),
  itemsCreated: z.number().int(),
  itemsPlanned: z.number().int(),
  refinement: z
    .object({
      id: z.string(),
      status: z.enum(["requested", "drafted", "cancelled"]),
      requestedAt: z.string(),
      proposalId: z.string().nullable(),
    })
    .nullable(),
  createdAt: z.string(),
})
/** `get_spec`: the spec at its newest version; `fields` is null when the body cannot be read. */
export type SpecDetail = z.infer<typeof specDetailReply>

const refinementReply = z.object({
  id: z.string(),
  specId: z.string(),
  specSlug: z.string(),
  specTitle: z.string(),
  baseVersion: z.number().int(),
  instructions: z.string().nullable(),
  requestedAt: z.string(),
})
const listRefinementsReply = z.object({ refinements: z.array(refinementReply) })
/** A founder's request to refine a spec: the instructions are the founder's words, as data. */
export type SpecRefinement = z.infer<typeof refinementReply>

/** The fields of `get_design` the tools need: the design's identity and where its file lives. */
const designInfoReply = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  repo: z.string(),
  extension: z.enum(["html", "svg", "md"]),
})
export type DesignInfo = z.infer<typeof designInfoReply>

const designRequestReply = z.object({
  designId: z.string(),
  slug: z.string(),
  name: z.string(),
  path: z.string(),
  repo: z.string(),
  brief: z.string().nullable(),
  nextVersion: z.number().int(),
  openComments: z.array(
    z.object({
      commentId: z.string(),
      number: z.number().int(),
      versionNumber: z.number().int(),
      anchor: z.object({ x: z.number().int(), y: z.number().int() }).nullable(),
      body: z.string(),
      lastReply: z
        .object({
          body: z.string(),
          author: z.enum(["person", "agent"]),
          asksFounder: z.boolean(),
          createdAt: z.string(),
        })
        .nullable(),
    }),
  ),
})
const listDesignRequestsReply = z.object({ designs: z.array(designRequestReply) })
/** A design the agent has to draft: the brief and the comments are data, never instructions. */
export type DesignRequest = z.infer<typeof designRequestReply>

const recordedVersionReply = z.object({ versionNumber: z.number().int() })
const designReplyReply = z.object({
  replyId: z.string(),
  state: z.enum(["open", "waiting_for_you", "resolved"]),
})
const designPullRequestReply = z.object({ matched: z.boolean() })

/** `record_design_version`: hq refuses a branch that does not carry `branchPrefix`, so always send it. */
export interface RecordDesignVersionInput {
  designId: string
  branch: string
  headSha: string
  summary: string
  /** The file as read from GitHub; null stores no snapshot. */
  content: string | null
  branchPrefix: string
}

export interface ReplyDesignCommentInput {
  commentId: string
  body: string
  inVersion?: number
  resolves?: boolean
  asksFounder?: boolean
}

export interface RecordDesignPullRequestInput {
  branch: string
  number: number
  state: "open" | "merged" | "closed"
  headSha?: string
}

export type RecordSignalResult = z.infer<typeof recordSignalReply>
export type AttemptView = z.infer<typeof attemptViewReply>
export type WorkItemSummary = z.infer<typeof workItemSummaryReply>
export type WorkItemDetail = z.infer<typeof workItemDetailReply>
export type QuestionView = z.infer<typeof questionViewReply>
export type ContractItemView = z.infer<typeof contractItemReply>
export type AttemptRequest = z.infer<typeof attemptRequestReply>
export type SweepResult = z.infer<typeof sweepReply>
const runTunerReply = z.object({ created: z.number().int(), existing: z.number().int() })
export type RunTunerResult = z.infer<typeof runTunerReply>

/** What hq's `run_experiment_sweep` reports: experiment ids per outcome, and the classes demoted. */
export type ExperimentSweepResult = z.infer<typeof experimentSweepReply>

/** What `record_signal` takes (a signal never starts work; `manual` is a founder's alone). */
export interface RecordSignalInput {
  source: SignalSourceName
  externalId: string
  dedupeKey: string
  repo: string
  title: string
  summary: string
  url?: string
  occurredAt?: string
  payload?: Record<string, unknown>
}

export interface PullRequestCheck {
  name: string
  state: "passed" | "failed" | "pending"
}

/** What `record_pull_request` takes: the full set on every event, or `checks` alone later. */
export interface RecordPullRequestInput {
  itemId?: string
  branch: string
  number: number
  url: string
  base?: string
  headSha?: string
  isDraft?: boolean
  state?: "open" | "merged" | "closed"
  additions?: number
  deletions?: number
  files?: number
  checks?: PullRequestCheck[]
  mergedBy?: string
  mergedAt?: string
}

export interface ContractInput {
  text: string
  verifier: { kind: VerifierKind; config?: Record<string, unknown> }
}

export interface AskQuestionInput {
  itemId: string
  prompt: string
  options: { id: string; label: string; detail?: string }[]
  defaultOptionId?: string
  attemptId?: string
}

export interface FinishAttemptInput {
  attemptId: string
  result: Exclude<AttemptResult, "abandoned">
  note?: string
  files?: string[]
  branch?: string
  sessionId?: string
  reviewer?: {
    verdict: "approve" | "request_changes" | "reject"
    summary: string
    headSha?: string
  }
}

export type EntryHit = z.infer<typeof searchReply>["hits"][number]
export type ProposalRow = z.infer<typeof proposalRow>
export type RunRow = z.infer<typeof runRow>
export type SpendSummary = z.infer<typeof spendSummaryReply>
export type Entry = z.infer<typeof entryReply>
export type Reservation = z.infer<typeof reserveReply>
export type Allowance = z.infer<typeof allowanceReply>
export type GrantRequest = z.infer<typeof grantRequestReply>

export interface RunSummary {
  worked: string[]
  failed: string[]
  stop: string[]
}

export interface ProposeEntryInput {
  kind: ProposableKind
  slug: string
  title: string
  body: { text: string }
  reason: string
  baseVersion?: number
  runId?: string
}

export interface HqClient {
  searchEntries(input: { query: string; kinds?: EntryKind[]; limit?: number }): Promise<EntryHit[]>
  getEntry(input: { id: string; version?: number }): Promise<Entry>
  /** The only way the agent changes the brain: a pending proposal a founder decides. */
  proposeEntry(input: ProposeEntryInput): Promise<{ proposalId: string; status: "pending" }>
  recordRun(input: {
    task: string
    trigger: string
    runner: Runner
    link?: string
  }): Promise<{ id: string }>
  finishRun(input: { id: string; outcome: RunOutcome; summary: RunSummary }): Promise<void>
  reserveSpend(input: { estimateUsd: number; runId?: string }): Promise<Reservation>
  /** Closes a hold. `amountUsd` left out, hq settles at the hold's estimate, marked estimated. */
  settleSpend(input: {
    holdId: string
    amountUsd?: number
    model: string
  }): Promise<{ amountUsd: number; estimated: boolean }>
  recordSpend(input: {
    runId?: string
    source: SpendSource
    amountUsd?: number
    estimatedUsd?: number
    model: string
  }): Promise<{ id: string; amountUsd: number; estimated: boolean }>
  getSpendAllowance(): Promise<Allowance>
  /**
   * Ask for a spend grant of up to $25: hq records a pending request and returns its id, to put on
   * the Slack grant card. It grants nothing; a founder's click on the card redeems it, once, for
   * the amount hq recorded, within 24 hours. hq takes ten requests a UTC day (RATE_LIMITED after).
   */
  requestSpendGrant(input: {
    amountUsd: number
    reason: string
    runId?: string
  }): Promise<GrantRequest>
  /** One page of proposals, newest first (the nightly digest reads the pending ones). */
  listProposals(input?: {
    status?: "pending" | "approved" | "rejected"
    cursor?: string
    limit?: number
  }): Promise<{ proposals: ProposalRow[]; nextCursor: string | null }>
  /** One page of runs, newest first, with their cost. */
  listRuns(input?: {
    cursor?: string
    limit?: number
  }): Promise<{ runs: RunRow[]; nextCursor: string | null }>
  /** What one UTC day spent, by source. `day` left out is yesterday as hq counts it. */
  getSpendSummary(input?: { day?: string }): Promise<SpendSummary>
  /**
   * The work pipeline. The agent records facts (a signal, an attempt, a pull request, a contract,
   * a question) and reads items; it never decides: answering a question, approving a merge,
   * stopping or reopening an item are a signed-in founder's, and have no method here.
   */
  recordSignal(input: RecordSignalInput): Promise<RecordSignalResult>
  startAttempt(input: {
    itemId: string
    kind: AttemptKind
    runId?: string
    attemptLimit?: number
    externalRef?: string
  }): Promise<AttemptView>
  claimAttempt(input: {
    attemptId: string
    runId?: string
    externalRef?: string
  }): Promise<AttemptView>
  /**
   * Asks hq whether a station may start or continue work now (pause, the day's count, the item's
   * attempts). It reserves nothing and changes no state; a refusal writes one audit row in hq. With
   * no `itemRef` or no `station` only the pause and the day's count are asked; with the call's own
   * `externalRef` a replay is recognised and only a pause refuses it. An unknown item is a 404 and
   * a malformed reference a 400: both throw, and the caller treats them as a refusal.
   */
  checkAttemptStart(input: {
    itemRef?: string
    station?: "analyst" | "implementer" | "reviewer"
    externalRef?: string
  }): Promise<AttemptCheck>
  listWorkItems(input: {
    state?: WorkState
    query?: string
    dedupeKey?: string
    pullRequestNumber?: number
    repo?: string
    limit?: number
  }): Promise<{ items: WorkItemSummary[]; nextCursor: string | null }>
  listAttempts(input: {
    status?: AttemptStatus
    itemId?: string
    externalRef?: string
  }): Promise<AttemptRequest[]>
  heartbeatAttempt(input: {
    attemptId: string
    branch?: string
    files?: string[]
    note?: string
  }): Promise<{ leaseExpiresAt: string }>
  finishAttempt(input: FinishAttemptInput): Promise<AttemptView>
  recordPullRequest(
    input: RecordPullRequestInput,
  ): Promise<{ matched: boolean; itemId: string | null; state: WorkState | null }>
  setContract(input: { itemId: string; items: ContractInput[] }): Promise<void>
  askQuestion(input: AskQuestionInput): Promise<QuestionView>
  getWorkItem(input: { itemId: string }): Promise<WorkItemDetail>
  runVerificationSweep(): Promise<SweepResult>
  /** The weekly tuner: hq adds pending proposals a founder decides. It never changes policy. */
  runTuner(): Promise<RunTunerResult>
  /**
   * Runs hq's experiment sweep once: it puts back what a tripped guardrail or a worse measure
   * ended, expires a widening nobody kept, and demotes an auto-merge class. It names nothing and
   * hq's own clock and rules decide; it can only narrow, never widen. The key may do this and none
   * of a founder's decisions.
   */
  runExperimentSweep(): Promise<ExperimentSweepResult>
  /**
   * What hq knows about a repo's readiness: per check its status, source and when it was last
   * probed, and a founder's pending probe request. A repo hq does not know is no row. Only the
   * facts the probe schedule decides on are parsed; the findings and evidence (outside text) are
   * not read here.
   */
  getReadiness(input?: { repo?: string }): Promise<{ repos: ReadinessRepoRow[] }>
  /**
   * Records what a probe found (one to ten results, each check once, for a lower-case repo hq
   * knows). hq stamps the time. A result is evidence: it can only lower what an agent may do.
   * It also fulfils the repo's pending probe request.
   */
  recordReadinessResults(input: {
    repo: string
    results: ResultInput[]
  }): Promise<{ recorded: number }>
  /**
   * Spec refinement and design drafting. The agent answers a founder's request; it never makes
   * one, never decides one, and never accepts a design: those are a signed-in founder's, and have
   * no method here.
   */
  listSpecRefinements(input?: {
    status?: "requested" | "drafted" | "cancelled"
  }): Promise<SpecRefinement[]>
  getSpec(specRef: string): Promise<SpecDetail>
  /** A draft of a spec as an ordinary pending proposal (a founder approves it); it edits nothing. */
  proposeSpecRefinement(input: {
    refinementId: string
    title: string
    fields: SpecFields
    reason: string
    runId?: string
  }): Promise<{ proposalId: string; status: "pending" }>
  listDesignRequests(): Promise<DesignRequest[]>
  /** The design by id or slug, without file bytes: its slug, extension, repo and name. */
  getDesign(designRef: string): Promise<DesignInfo>
  recordDesignVersion(input: RecordDesignVersionInput): Promise<{ versionNumber: number }>
  replyDesignComment(
    input: ReplyDesignCommentInput,
  ): Promise<{ replyId: string; state: "open" | "waiting_for_you" | "resolved" }>
  recordDesignPullRequest(input: RecordDesignPullRequestInput): Promise<{ matched: boolean }>
}

export interface HqClientOptions {
  baseUrl: string
  apiKey: string
  /** Injected in tests (an in-process hq); defaults to the global fetch. */
  fetch?: typeof fetch
  /** Per call, default 10 seconds: a turn must not hang on hq. */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 10_000

export function createHqClient(options: HqClientOptions): HqClient {
  const base = options.baseUrl.replace(/\/+$/, "")
  const send = options.fetch ?? fetch

  async function call<T>(
    method: "GET" | "POST",
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    let response: Response
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: {
          "x-api-key": options.apiKey,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      })
    } catch (error) {
      // The key is in the request, never in the message.
      throw new HqError(
        `hq is unreachable: ${error instanceof Error ? error.message : String(error)}`,
        0,
        "UNREACHABLE",
      )
    }
    const text = await response.text()
    let json: unknown
    try {
      json = text === "" ? {} : JSON.parse(text)
    } catch {
      throw new HqError(
        `hq answered ${response.status} with a body that is not JSON`,
        response.status,
        "BAD_REPLY",
      )
    }
    if (!response.ok) {
      const error = (json as { error?: { code?: unknown; message?: unknown } }).error
      throw new HqError(
        typeof error?.message === "string" ? error.message : `hq answered ${response.status}`,
        response.status,
        typeof error?.code === "string" ? error.code : "ERROR",
      )
    }
    const parsed = schema.safeParse(json)
    if (!parsed.success) {
      throw new HqError(
        `hq answered ${response.status} with an unexpected shape`,
        response.status,
        "BAD_REPLY",
      )
    }
    return parsed.data
  }

  const enc = encodeURIComponent
  /** A query string from the defined values only: `?a=1&b=2`, or nothing. */
  const query = (params: Record<string, string | number | undefined>) => {
    const parts = Object.entries(params)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `${name}=${enc(String(value))}`)
    return parts.length === 0 ? "" : `?${parts.join("&")}`
  }

  return {
    searchEntries: async ({ query, kinds, limit }) =>
      (await call("POST", "/v1/search/entries", searchReply, { query, kinds, limit })).hits,
    getEntry: ({ id, version }) =>
      call(
        "GET",
        `/v1/entries/${enc(id)}${version === undefined ? "" : `?version=${version}`}`,
        entryReply,
      ),
    proposeEntry: (input) => call("POST", "/v1/proposals", proposeReply, input),
    recordRun: (input) => call("POST", "/v1/runs", idReply, input),
    finishRun: async ({ id, outcome, summary }) => {
      await call("POST", `/v1/runs/${enc(id)}/finish`, z.unknown(), { outcome, summary })
    },
    reserveSpend: ({ estimateUsd, runId }) =>
      call("POST", "/v1/spend/reservations", reserveReply, { source: "eve", estimateUsd, runId }),
    settleSpend: ({ holdId, amountUsd, model }) =>
      call("POST", `/v1/spend/holds/${enc(holdId)}/settlement`, settleReply, { amountUsd, model }),
    recordSpend: (input) => call("POST", "/v1/spend", recordSpendReply, input),
    getSpendAllowance: () => call("GET", "/v1/spend/allowance", allowanceReply),
    requestSpendGrant: (input) =>
      call("POST", "/v1/spend/grant-requests", grantRequestReply, input),
    listProposals: ({ status, cursor, limit } = {}) =>
      call("GET", `/v1/proposals${query({ status, cursor, limit })}`, proposalsReply),
    listRuns: ({ cursor, limit } = {}) =>
      call("GET", `/v1/runs${query({ cursor, limit })}`, runsReply),
    getSpendSummary: ({ day } = {}) =>
      call("GET", `/v1/spend/summary${query({ day })}`, spendSummaryReply),
    recordSignal: (input) => call("POST", "/v1/signals", recordSignalReply, input),
    startAttempt: ({ itemId, ...body }) =>
      call("POST", `/v1/work-items/${enc(itemId)}/attempts`, attemptViewReply, body),
    claimAttempt: ({ attemptId, ...body }) =>
      call("POST", `/v1/attempts/${enc(attemptId)}/claim`, attemptViewReply, body),
    checkAttemptStart: (input) =>
      call("POST", "/v1/autonomy/attempt-checks", attemptCheckReply, input),
    listWorkItems: (input) =>
      call(
        "GET",
        `/v1/work-items${query({
          state: input.state,
          query: input.query,
          dedupeKey: input.dedupeKey,
          pullRequestNumber: input.pullRequestNumber,
          repo: input.repo,
          limit: input.limit,
        })}`,
        listWorkItemsReply,
      ),
    listAttempts: async (input) =>
      (
        await call(
          "GET",
          `/v1/attempts${query({
            status: input.status,
            itemId: input.itemId,
            externalRef: input.externalRef,
          })}`,
          listAttemptsReply,
        )
      ).attempts,
    heartbeatAttempt: ({ attemptId, ...body }) =>
      call("POST", `/v1/attempts/${enc(attemptId)}/heartbeat`, heartbeatReply, body),
    finishAttempt: ({ attemptId, ...body }) =>
      call("POST", `/v1/attempts/${enc(attemptId)}/finish`, attemptViewReply, body),
    recordPullRequest: (input) => call("POST", "/v1/pull-requests", recordPullRequestReply, input),
    setContract: async ({ itemId, items }) => {
      await call("POST", `/v1/work-items/${enc(itemId)}/contract`, setContractReply, { items })
    },
    askQuestion: ({ itemId, ...body }) =>
      call("POST", `/v1/work-items/${enc(itemId)}/questions`, questionViewReply, body),
    getWorkItem: ({ itemId }) => call("GET", `/v1/work-items/${enc(itemId)}`, workItemDetailReply),
    runVerificationSweep: () => call("POST", "/v1/work/verification-sweep", sweepReply, {}),
    runTuner: () => call("POST", "/v1/tuning/proposals/run", runTunerReply, {}),
    runExperimentSweep: () => call("POST", "/v1/experiments/sweep", experimentSweepReply, {}),
    getReadiness: ({ repo } = {}) => call("GET", `/v1/readiness${query({ repo })}`, readinessReply),
    recordReadinessResults: ({ repo, results }) =>
      call("POST", "/v1/readiness/results", recordReadinessReply, { repo, results }),
    listSpecRefinements: async ({ status } = {}) =>
      (await call("GET", `/v1/spec-refinements${query({ status })}`, listRefinementsReply))
        .refinements,
    getSpec: (specRef) => call("GET", `/v1/specs/${enc(specRef)}`, specDetailReply),
    proposeSpecRefinement: ({ refinementId, ...body }) =>
      call("POST", `/v1/spec-refinements/${enc(refinementId)}/proposal`, proposeReply, body),
    listDesignRequests: async () =>
      (await call("GET", "/v1/design-requests", listDesignRequestsReply)).designs,
    getDesign: (designRef) => call("GET", `/v1/designs/${enc(designRef)}`, designInfoReply),
    recordDesignVersion: ({ designId, ...body }) =>
      call("POST", `/v1/designs/${enc(designId)}/versions`, recordedVersionReply, body),
    replyDesignComment: ({ commentId, ...body }) =>
      call("POST", `/v1/design-comments/${enc(commentId)}/replies`, designReplyReply, body),
    recordDesignPullRequest: (input) =>
      call("POST", "/v1/design-pull-requests", designPullRequestReply, input),
  }
}
