import type { z } from "zod"

import type { GoalState } from "../../../src/intent/constants"
import type { SdlcRange } from "../../../src/metrics/constants"
import type { SpecFields } from "../../../src/intent/spec-body"
import { errorFromReply, HqError } from "./errors"
import {
  acceptedReplySchema,
  type AttemptKind,
  type AttemptView,
  attemptViewSchema,
  type AutonomyPolicyView,
  attestedReplySchema,
  auditPageSchema,
  type AuditEventView,
  autonomyPolicySchema,
  commentedReplySchema,
  createdDesignSchema,
  createdGoalSchema,
  createdSpecSchema,
  createdWorkItemSchema,
  type Decision,
  decisionSchema,
  type DesignDetail,
  designDetailSchema,
  type DesignVersionDetail,
  designVersionDetailSchema,
  designsReplySchema,
  type Digest,
  digestSchema,
  type FactoryStatus,
  factoryStatusSchema,
  goalValueReplySchema,
  goalsReplySchema,
  itemsFromSpecSchema,
  type ItemsFromSpec,
  type MergeVerdictView,
  mergeApprovalReplySchema,
  mergeVerdictSchema,
  pauseReplySchema,
  type PolicyChangeView,
  policyChangesPageSchema,
  type Policy,
  policySchema,
  type Proposal,
  type ProposalStatus,
  probeRequestedReplySchema,
  proposalsPageSchema,
  type QuestionView,
  questionViewSchema,
  type ReadinessView,
  readinessSchema,
  type SdlcView,
  sdlcViewSchema,
  type CreatedExperiment,
  createdExperimentSchema,
  type ExperimentDraftInput,
  experimentDecisionReplySchema,
  type ExperimentView,
  type ProposalDecisionReply,
  proposalDecisionReplySchema,
  type ReplayReport,
  replayReportSchema,
  type TuningView,
  tuningViewSchema,
  refinementRequestedSchema,
  resolvedReplySchema,
  resumeReplySchema,
  retryReplySchema,
  revertReplySchema,
  savedPolicyReplySchema,
  type SessionUser,
  sessionReplySchema,
  type SetupReply,
  setupReplySchema,
  specDetailSchema,
  type SpecDetail,
  statusSchema,
  stateReplySchema,
  stoppedReplySchema,
  type ViolationView,
  validationReplySchema,
  type WorkBoard,
  type WorkItemDetail,
  type WorkItemsPage,
  type WorkState,
  workBoardSchema,
  workItemDetailSchema,
  workItemsPageSchema,
  type CommentState,
  type DesignSummary,
  type GoalView,
} from "./schemas"

/** A goal's metric as a founder enters it: a number they read off, or the share of items done. */
export type GoalMetricInput =
  | { source: "founder"; label: string; unit: string; baseline: number; target: number }
  | { source: "items_done"; label: string }

export interface HqClient {
  /** GET /v1/status: the gate's probe. */
  status(): Promise<{ ok: true; version: string }>
  /** GET /api/auth/get-session: the signed-in user, or null with no session. */
  session(): Promise<SessionUser | null>
  signIn(input: { email: string; password: string }): Promise<void>
  signOut(): Promise<void>
  listProposals(input?: {
    status?: ProposalStatus
    cursor?: string
    limit?: number
  }): Promise<{ proposals: Proposal[]; nextCursor: string | null }>
  decideProposal(input: {
    proposalId: string
    decision: "approve" | "reject"
    note?: string
  }): Promise<Decision>
  getFactoryStatus(): Promise<FactoryStatus>
  getDigest(input?: { since?: string }): Promise<Digest>
  getPolicy(): Promise<Policy>

  /** GET /v1/work/board. */
  getWorkBoard(): Promise<WorkBoard>
  /** GET /v1/work-items. */
  listWorkItems(input?: {
    state?: WorkState
    query?: string
    dedupeKey?: string
    cursor?: string
    limit?: number
  }): Promise<WorkItemsPage>
  /** GET /v1/work-items/:itemId; `itemId` is the uuid or `FAC-<n>`. */
  getWorkItem(input: { itemId: string }): Promise<WorkItemDetail>

  // The founder's decisions: person-only writes (a session and a trusted Origin). Each sends one
  // POST per call and the client never retries; the container decides when a click sends it.
  createWorkItem(input: {
    title: string
    body?: string
    repo: string
  }): Promise<{ itemId: string; displayId: string }>
  /** BAD_REQUEST (`bad-request`, with hq's own message) while hq starts attempts from the label. */
  requestAttempt(input: {
    itemId: string
    kind: AttemptKind
    instructions?: string
  }): Promise<AttemptView>
  answerQuestion(input: {
    questionId: string
    optionId: string
    note?: string
  }): Promise<QuestionView>
  approveMerge(input: {
    itemId: string
    headSha: string
    note?: string
  }): Promise<{ status: "approved"; headSha: string; pullRequestUrl: string }>
  stopWorkItem(input: { itemId: string; note?: string }): Promise<{ state: "stopped" }>
  reopenWorkItem(input: { itemId: string; note?: string }): Promise<{ state: WorkState }>
  retryWorkItem(input: { itemId: string; note: string }): Promise<{ attemptLimit: number }>
  requestRevert(input: { itemId: string; note?: string }): Promise<{ state: "reopened" }>

  // The autonomy policy and the kill switch. Reads are GETs (the validation is a POST that writes
  // nothing); every write is a founder's, sent once per call and never retried by this client.
  /** GET /v1/autonomy/policy; `repo` asks for that repo's unlocks. */
  getAutonomyPolicy(input?: { repo?: string }): Promise<AutonomyPolicyView>
  /** POST /v1/autonomy/policy/validation: judges a policy exactly as a save would; writes nothing. */
  validateAutonomyPolicy(policy: unknown): Promise<{ ok: boolean; violations: ViolationView[] }>
  /** POST /v1/autonomy/policy: `bad-request` with hq's refusal, `conflict` on a stale `baseVersion`. */
  updateAutonomyPolicy(input: {
    baseVersion: number
    policy: unknown
    note?: string
    replaceUnreadable?: number
  }): Promise<{ version: number; changes: { path: string; before?: unknown; after?: unknown }[] }>
  listPolicyChanges(input?: {
    cursor?: string
    limit?: number
  }): Promise<{ changes: PolicyChangeView[]; nextCursor: string | null }>
  listPolicyAudit(input?: {
    kind?: string
    cursor?: string
    limit?: number
  }): Promise<{ events: AuditEventView[]; nextCursor: string | null }>
  /** POST /v1/autonomy/pause: idempotent; `changed` is false when agents were already paused. */
  pauseAgents(note?: string): Promise<{ paused: true; since: string; by: string; changed: boolean }>
  /** POST /v1/autonomy/resume. */
  resumeAgents(note?: string): Promise<{ paused: false; changed: boolean }>
  /** GET /v1/work-items/:itemId/merge-verdict; `itemId` is the uuid or `FAC-<n>`. */
  getMergeVerdict(itemId: string): Promise<MergeVerdictView>

  // Readiness: the reads are GETs, the three founder writes are one POST each.
  getReadiness(input?: { repo?: string }): Promise<ReadinessView>
  attestReadinessCheck(input: {
    repo: string
    checkId: string
    note: string
  }): Promise<{ expiresAt: string }>
  requestReadinessProbe(repo: string): Promise<{ requestedAt: string }>
  requestReadinessSetup(input: {
    repo: string
    checkId: string
    journeyId?: string
  }): Promise<SetupReply>

  // Intent (Phase 6). The reads are GETs; every write is a founder's, one POST per call, never
  // retried by this client. There is no getGoal, updateGoal or editSpec: the screens read the list
  // and a refinement is the in-app way to change a spec. The agent's operations have no method.
  /** GET /v1/goals. */
  listGoals(input?: { state?: GoalState }): Promise<{ goals: GoalView[] }>
  /** GET /v1/specs/:specRef; `specRef` is the spec's id or its slug. */
  getSpec(specRef: string): Promise<SpecDetail>
  /** `bad-request` for a metric source hq has not connected (posthog) or baseline equal to target. */
  createGoal(input: {
    name: string
    metric: GoalMetricInput
    state?: GoalState
    currentValue?: number
  }): Promise<{ goalId: string }>
  setGoalValue(input: {
    goalId: string
    value: number
    note?: string
  }): Promise<{ current: number; at: string }>
  createSpec(input: {
    goalId: string
    slug: string
    title: string
    repo: string
    fields: SpecFields
  }): Promise<{ specId: string; slug: string; version: 1 }>
  /** `conflict` while a request of the spec is still waiting for the agent. */
  requestSpecRefinement(input: {
    specId: string
    instructions?: string
  }): Promise<{ refinementId: string; status: "requested"; baseVersion: number }>
  /** Idempotent: a second call creates nothing and lists the items the first made. */
  createItemsFromSpec(specId: string): Promise<ItemsFromSpec>

  // SDLC (Phase 7): a read only.
  /** GET /v1/sdlc?range=24h|7d|30d. */
  getSdlc(input: { range: SdlcRange }): Promise<SdlcView>

  // Tuning (Phase 7). The read is a GET and the replay a POST that writes nothing; the other three
  // are a founder's decisions, one POST per call through the signed-in session, never retried. There
  // is no method for run_tuner or run_experiment_sweep: they are the agent's.
  /** GET /v1/tuning. */
  getTuning(): Promise<TuningView>
  /**
   * POST /v1/experiments: saves the policy with the change and starts the trial. `bad-request`
   * carries a refusal's own violations as in a policy save; `conflict` for a held path or three
   * open experiments.
   */
  createExperiment(input: ExperimentDraftInput): Promise<CreatedExperiment>
  /** `conflict` (409) for a keep that is not waiting for a founder or an experiment already decided. */
  decideExperiment(input: {
    experimentId: string
    decision: "keep" | "revert"
    note?: string
  }): Promise<{ status: ExperimentView["status"] }>
  /** `conflict` when the policy moved since the proposal or it was already decided. */
  decideTuningProposal(input: {
    proposalId: string
    decision: "start" | "promote" | "decline"
    note?: string
  }): Promise<ProposalDecisionReply>
  /** POST /v1/tuning/replay: a dry run on past incidents; reads only. */
  replayPolicyChange(input: {
    changes: { path: string; after: unknown }[]
    days?: number
  }): Promise<ReplayReport>

  // Designs (Phase 6).
  /** GET /v1/designs. */
  listDesigns(): Promise<{ designs: DesignSummary[] }>
  /** GET /v1/designs/:designRef; `designRef` is the design's id or its slug. No file bytes. */
  getDesign(designRef: string): Promise<DesignDetail>
  /** GET /v1/designs/:designRef/versions/:number: the only read that carries the file. */
  getDesignVersion(designRef: string, number: number): Promise<DesignVersionDetail>
  requestDesign(input: {
    name: string
    slug: string
    extension: "html" | "svg" | "md"
    repo: string
    brief?: string
    specSlug?: string
  }): Promise<{ designId: string }>
  /**
   * The founder's comment on a version, or, with `replyToCommentId`, a reply in that comment's
   * thread. A founder's reply is THIS operation: `reply_design_comment` records an agent.
   */
  commentOnDesign(input: {
    designId: string
    body: string
    anchor?: { x: number; y: number }
    versionNumber?: number
    replyToCommentId?: string
  }): Promise<{ commentId: string | null; number: number | null; replyId: string | null }>
  resolveDesignComment(input: {
    commentId: string
    resolved: boolean
  }): Promise<{ state: CommentState }>
  /** `conflict` for a stale head, no open pull request, a second accept. `note` is not stored. */
  acceptDesignVersion(input: {
    designId: string
    versionNumber: number
    headSha: string
    note?: string
  }): Promise<{
    status: "accepted"
    versionNumber: number
    headSha: string
    pullRequestUrl: string
  }>
}

interface Call {
  method: "GET" | "POST"
  path: string
  query?: Record<string, string | number | undefined>
  body?: unknown
}

const itemPath = (itemId: string) => `/v1/work-items/${encodeURIComponent(itemId)}`
const part = (ref: string | number) => encodeURIComponent(String(ref))

/** A client of hq's REST API and sign-in. `baseUrl: ""` is same-origin, as the app runs. */
export function createHqClient(opts: { baseUrl?: string; fetch?: typeof fetch } = {}): HqClient {
  const baseUrl = opts.baseUrl ?? ""
  // Called as a method of `window` would be illegal when stored bare: wrap it.
  const doFetch: typeof fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init))

  async function send(call: Call): Promise<unknown> {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) search.set(key, String(value))
    }
    const url = `${baseUrl}${call.path}${search.size > 0 ? `?${search}` : ""}`
    const init: RequestInit = { method: call.method, credentials: "same-origin" }
    if (call.method !== "GET") {
      init.headers = { "content-type": "application/json" }
      init.body = JSON.stringify(call.body ?? {})
    }

    let res: Response
    try {
      res = await doFetch(url, init)
    } catch {
      throw new HqError({ kind: "unreachable", status: 0, message: "hq could not be reached" })
    }

    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    if (!res.ok) throw errorFromReply(res.status, res.headers, body)
    if (body === undefined) {
      throw new HqError({ kind: "server", status: res.status, message: "hq sent a non-JSON reply" })
    }
    return body
  }

  async function get<S extends z.ZodType>(schema: S, call: Call): Promise<z.infer<S>> {
    const body = await send(call)
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      throw new HqError({
        kind: "server",
        status: 200,
        message: `hq sent a reply this app does not understand (${call.path})`,
      })
    }
    return parsed.data
  }

  return {
    status: () => get(statusSchema, { method: "GET", path: "/v1/status" }),
    session: async () =>
      (await get(sessionReplySchema, { method: "GET", path: "/api/auth/get-session" }))?.user ??
      null,
    signIn: async (input) => {
      await send({ method: "POST", path: "/api/auth/sign-in/email", body: input })
    },
    signOut: async () => {
      await send({ method: "POST", path: "/api/auth/sign-out" })
    },
    listProposals: (input = {}) =>
      get(proposalsPageSchema, { method: "GET", path: "/v1/proposals", query: input }),
    decideProposal: ({ proposalId, decision, note }) =>
      get(decisionSchema, {
        method: "POST",
        path: `/v1/proposals/${encodeURIComponent(proposalId)}/decision`,
        body: { decision, ...(note === undefined ? {} : { note }) },
      }),
    getFactoryStatus: () => get(factoryStatusSchema, { method: "GET", path: "/v1/factory/status" }),
    getDigest: (input = {}) =>
      get(digestSchema, { method: "GET", path: "/v1/digest", query: input }),
    getPolicy: () => get(policySchema, { method: "GET", path: "/v1/policy" }),
    getWorkBoard: () => get(workBoardSchema, { method: "GET", path: "/v1/work/board" }),
    listWorkItems: (input = {}) =>
      get(workItemsPageSchema, { method: "GET", path: "/v1/work-items", query: input }),
    getWorkItem: ({ itemId }) =>
      get(workItemDetailSchema, { method: "GET", path: itemPath(itemId) }),
    createWorkItem: (input) =>
      get(createdWorkItemSchema, { method: "POST", path: "/v1/work-items", body: input }),
    requestAttempt: ({ itemId, ...body }) =>
      get(attemptViewSchema, {
        method: "POST",
        path: `${itemPath(itemId)}/attempt-requests`,
        body,
      }),
    answerQuestion: ({ questionId, ...body }) =>
      get(questionViewSchema, {
        method: "POST",
        path: `/v1/questions/${encodeURIComponent(questionId)}/answer`,
        body,
      }),
    approveMerge: ({ itemId, ...body }) =>
      get(mergeApprovalReplySchema, {
        method: "POST",
        path: `${itemPath(itemId)}/merge-approval`,
        body,
      }),
    stopWorkItem: ({ itemId, ...body }) =>
      get(stoppedReplySchema, { method: "POST", path: `${itemPath(itemId)}/stop`, body }),
    reopenWorkItem: ({ itemId, ...body }) =>
      get(stateReplySchema, { method: "POST", path: `${itemPath(itemId)}/reopen`, body }),
    retryWorkItem: ({ itemId, ...body }) =>
      get(retryReplySchema, { method: "POST", path: `${itemPath(itemId)}/retry`, body }),
    requestRevert: ({ itemId, ...body }) =>
      get(revertReplySchema, { method: "POST", path: `${itemPath(itemId)}/revert-request`, body }),
    getAutonomyPolicy: (input = {}) =>
      get(autonomyPolicySchema, {
        method: "GET",
        path: "/v1/autonomy/policy",
        query: { repo: input.repo },
      }),
    validateAutonomyPolicy: (policy) =>
      get(validationReplySchema, {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: { policy },
      }),
    updateAutonomyPolicy: (input) =>
      get(savedPolicyReplySchema, { method: "POST", path: "/v1/autonomy/policy", body: input }),
    // Fixed key order: the same request always has the same url.
    listPolicyChanges: (input = {}) =>
      get(policyChangesPageSchema, {
        method: "GET",
        path: "/v1/autonomy/policy/changes",
        query: { cursor: input.cursor, limit: input.limit },
      }),
    listPolicyAudit: (input = {}) =>
      get(auditPageSchema, {
        method: "GET",
        path: "/v1/autonomy/audit",
        query: { kind: input.kind, cursor: input.cursor, limit: input.limit },
      }),
    pauseAgents: (note) =>
      get(pauseReplySchema, {
        method: "POST",
        path: "/v1/autonomy/pause",
        body: note === undefined ? {} : { note },
      }),
    resumeAgents: (note) =>
      get(resumeReplySchema, {
        method: "POST",
        path: "/v1/autonomy/resume",
        body: note === undefined ? {} : { note },
      }),
    getMergeVerdict: (itemId) =>
      get(mergeVerdictSchema, { method: "GET", path: `${itemPath(itemId)}/merge-verdict` }),
    getReadiness: (input = {}) =>
      get(readinessSchema, { method: "GET", path: "/v1/readiness", query: { repo: input.repo } }),
    attestReadinessCheck: (input) =>
      get(attestedReplySchema, { method: "POST", path: "/v1/readiness/attestations", body: input }),
    requestReadinessProbe: (repo) =>
      get(probeRequestedReplySchema, {
        method: "POST",
        path: "/v1/readiness/probe-requests",
        body: { repo },
      }),
    requestReadinessSetup: (input) =>
      get(setupReplySchema, { method: "POST", path: "/v1/readiness/setups", body: input }),
    listGoals: (input = {}) =>
      get(goalsReplySchema, { method: "GET", path: "/v1/goals", query: { state: input.state } }),
    getSpec: (specRef) =>
      get(specDetailSchema, { method: "GET", path: `/v1/specs/${part(specRef)}` }),
    createGoal: (input) =>
      get(createdGoalSchema, { method: "POST", path: "/v1/goals", body: input }),
    setGoalValue: ({ goalId, ...body }) =>
      get(goalValueReplySchema, {
        method: "POST",
        path: `/v1/goals/${part(goalId)}/values`,
        body,
      }),
    createSpec: (input) =>
      get(createdSpecSchema, { method: "POST", path: "/v1/specs", body: input }),
    requestSpecRefinement: ({ specId, ...body }) =>
      get(refinementRequestedSchema, {
        method: "POST",
        path: `/v1/specs/${part(specId)}/refinements`,
        body,
      }),
    createItemsFromSpec: (specId) =>
      get(itemsFromSpecSchema, { method: "POST", path: `/v1/specs/${part(specId)}/items` }),
    getSdlc: ({ range }) =>
      get(sdlcViewSchema, { method: "GET", path: "/v1/sdlc", query: { range } }),
    getTuning: () => get(tuningViewSchema, { method: "GET", path: "/v1/tuning" }),
    createExperiment: (input) =>
      get(createdExperimentSchema, { method: "POST", path: "/v1/experiments", body: input }),
    decideExperiment: ({ experimentId, ...body }) =>
      get(experimentDecisionReplySchema, {
        method: "POST",
        path: `/v1/experiments/${part(experimentId)}/decision`,
        // The id is in the path and in the input too, as hq's operation declares it.
        body: { experimentId, ...body },
      }),
    decideTuningProposal: ({ proposalId, ...body }) =>
      get(proposalDecisionReplySchema, {
        method: "POST",
        path: `/v1/tuning/proposals/${part(proposalId)}/decision`,
        body: { proposalId, ...body },
      }),
    replayPolicyChange: (input) =>
      get(replayReportSchema, { method: "POST", path: "/v1/tuning/replay", body: input }),
    listDesigns: () => get(designsReplySchema, { method: "GET", path: "/v1/designs" }),
    getDesign: (designRef) =>
      get(designDetailSchema, { method: "GET", path: `/v1/designs/${part(designRef)}` }),
    getDesignVersion: (designRef, number) =>
      get(designVersionDetailSchema, {
        method: "GET",
        path: `/v1/designs/${part(designRef)}/versions/${part(number)}`,
      }),
    requestDesign: (input) =>
      get(createdDesignSchema, { method: "POST", path: "/v1/designs", body: input }),
    commentOnDesign: ({ designId, ...body }) =>
      get(commentedReplySchema, {
        method: "POST",
        path: `/v1/designs/${part(designId)}/comments`,
        body,
      }),
    resolveDesignComment: ({ commentId, ...body }) =>
      get(resolvedReplySchema, {
        method: "POST",
        path: `/v1/design-comments/${part(commentId)}/resolution`,
        body,
      }),
    acceptDesignVersion: ({ designId, ...body }) =>
      get(acceptedReplySchema, {
        method: "POST",
        path: `/v1/designs/${part(designId)}/accept`,
        body,
      }),
  }
}
