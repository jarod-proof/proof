import { computeSdlc } from "../../../src/metrics/compute"
import type { MetricId, SdlcRange } from "../../../src/metrics/constants"
import { sdlcFixture as metricsFixture } from "../../../src/metrics/fixture"
import { rangeBounds } from "../../../src/metrics/range"
import type { SdlcFacts } from "../../../src/metrics/types"
import { DEFAULT_GUARDRAILS } from "../../../src/policy/guardrails"
import type {
  AttemptView,
  AutonomyPolicyView,
  CommentView,
  DesignDetail,
  DesignVersion,
  DesignVersionDetail,
  Digest,
  DigestPipeline,
  FactoryStatus,
  GoalView,
  NeedsYou,
  Policy,
  Proposal,
  QuestionView,
  ReadinessView,
  RepoReadinessView,
  SdlcView,
  MetricValue,
  SpecDetail,
  ExperimentView,
  LadderEntryView,
  PolicyChangeView,
  TunerProposalView,
  TuningView,
  UnlockView,
  WorkBoard,
  WorkItemDetail,
  WorkItemSummary,
} from "../api/schemas"

/** A pending proposal from an agent, as `list_proposals` returns it. */
export function proposalFixture(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: "proposal-1",
    entryId: null,
    kind: "fact",
    slug: "pricing",
    baseVersion: null,
    title: "Pricing",
    body: { text: "Free, then $20 per seat." },
    reason: "Stated in the founders call",
    status: "pending",
    proposedBy: { type: "agent", id: "key-1" },
    runId: null,
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: "2026-11-17T09:00:00.000Z",
    ...overrides,
  }
}

/** The factory at rest: three runners, one run on Eve, 38% of a $10 cap spent. */
export function factoryStatusFixture(overrides: Partial<FactoryStatus> = {}): FactoryStatus {
  return {
    now: "2026-11-17T12:00:00.000Z",
    pendingProposals: 1,
    runners: [
      { runner: "eve", lastStartedAt: "2026-11-17T08:00:00.000Z", lastOutcome: "succeeded" },
      { runner: "sandbox", lastStartedAt: null, lastOutcome: null },
      { runner: "box", lastStartedAt: null, lastOutcome: null },
    ],
    allowance: {
      day: "2026-11-17",
      spentUsd: 3.8,
      reservedUsd: 0,
      capUsd: 10,
      grantedUsd: 0,
      remainingUsd: 6.2,
    },
    work: { inFlight: 0, needsYou: 0, pendingMergeApprovals: 0, openQuestions: 0 },
    autonomy: { paused: false },
    intent: { activeGoals: 0, specsAwaitingItems: 0, pickup: "ask" },
    designs: { waitingForYou: 0 },
    tuning: { waitingForYou: 0 },
    ...overrides,
  }
}

/** One quiet day: a run that succeeded, a pending proposal, a little spend. */
export function digestFixture(overrides: Partial<Digest> = {}): Digest {
  return {
    since: "2026-11-16T00:00:00.000Z",
    until: "2026-11-17T12:00:00.000Z",
    hours: 36,
    summary: { tone: "quiet", runsFinished: 1, runsFailed: 0, pendingProposals: 1 },
    decisions: [
      {
        proposalId: "proposal-1",
        entryKind: "fact",
        title: "Pricing",
        reason: "Stated in the founders call",
        createdAt: "2026-11-17T09:00:00.000Z",
      },
    ],
    events: [
      {
        at: "2026-11-17T08:30:00.000Z",
        kind: "run",
        ref: "run-1",
        text: "Triage the inbox",
        result: "succeeded",
        costUsd: 0.4,
      },
    ],
    spend: { totalUsd: 3.8, estimatedUsd: 0, bySource: [{ source: "eve", amountUsd: 3.8 }] },
    health: { stuckRuns: 0, lastRunStartedAt: "2026-11-17T08:00:00.000Z" },
    productHealth: { connected: false },
    deploys: { connected: false },
    // A fresh hq with its work tables and no work: zeros and empty lists, not null.
    pipeline: emptyDigestPipeline(),
    ...overrides,
  }
}

/** What a fresh hq (work tables, no work) answers for `get_digest`'s `pipeline`, value for value. */
export function emptyDigestPipeline(): DigestPipeline {
  return {
    opened: 0,
    resolved: 0,
    reopened: 0,
    stuckAttempts: 0,
    needsYou: [],
    needsYouTotal: 0,
    merged: [],
    events: [],
  }
}

/**
 * What a fresh hq replies to `get_policy`, value for value (the contract test compares them):
 * the constants hq enforces, a $50 Slack default, one founder and the three person-only `hq_`
 * actions of `PERSON_ONLY_ACTIONS`.
 */
export function policyFixture(overrides: Partial<Policy> = {}): Policy {
  return {
    spend: {
      dailyCapUsd: 10,
      maxGrantRequestUsd: 25,
      maxGrantRequestsPerDay: 10,
      staleHoldMinutes: 15,
      slackDailyGrantCapUsd: 50,
      grantedTodayUsd: 0,
    },
    approvals: {
      personOnly: [
        { resource: "hq_entry", actions: ["update"] },
        { resource: "hq_proposal", actions: ["decide"] },
        { resource: "hq_spend", actions: ["grant"] },
      ],
    },
    founders: 1,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------------------------
// The work pipeline. Built from the shapes real hq answers for the board scripts/seed-work.mjs
// makes (the contract test compares their keys, and the values of what a decision changes, with a
// real hq), so a screen's test never sees a looser reply than the app gets. Ids are real uuids and
// shas real hex because hq's own input checks run on them in the fake.
// ---------------------------------------------------------------------------------------------

/** The instant every work fixture is "now": the clock of the contract test's hq. */
export const WORK_NOW = "2026-11-17T12:00:00.000Z"
const WORK_REPO = "acme/web"
const REVIEW_PR = 106

/** Ids of the fixture items, questions and pull requests. */
export const WORK_IDS = {
  triage: "24e8049a-5a15-4fe6-8388-a433d252e7c3",
  asking: "d640afee-8c9a-4488-8131-688cc9efd185",
  exhausted: "c08bdcf7-b2cf-4ba0-8b70-396a4d3c75b9",
  review: "47334031-ce5e-421f-b072-040cdd201835",
  verifying: "e3026e46-3286-4963-9c1e-76223e1b4477",
  done: "c22068c9-5336-4095-b102-27ec55c76475",
  building: "7c2f5e1a-3d4b-4a6e-9c1d-2b8e0f4a6d13",
  question: "3e20b5f9-737c-4983-ac3f-58b7736e1308",
} as const
/** The head of the review item's open pull request (FAC-6, pull request 106). */
export const WORK_HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6a"

const STAGES = ["signal", "triage", "plan", "attempt", "review", "deploy", "verify"] as const
/** The seven stages with the current one marked: every earlier one done, every later one todo. */
function stagesAt(stage: (typeof STAGES)[number] | null): WorkItemDetail["stages"] {
  const now = stage === null ? STAGES.length : STAGES.indexOf(stage)
  return STAGES.map((name, i) => ({
    stage: name,
    status:
      stage === null || i < now
        ? ("done" as const)
        : i === now
          ? ("now" as const)
          : ("todo" as const),
  }))
}

const summaryBase = (n: number, id: string, title: string): WorkItemSummary => ({
  id,
  number: n,
  displayId: `FAC-${n}`,
  title,
  repo: WORK_REPO,
  source: "github_issue",
  state: "triage",
  cycle: 1,
  card: { label: "queued", tone: "dim", detail: "waits for a founder to start" },
  attention: null,
  waitingSince: null,
  attempts: { used: 0, limit: null, running: false },
  pullRequest: null,
  summary: `${title}.`,
  createdAt: WORK_NOW,
  stateChangedAt: WORK_NOW,
})

/** FAC-6: a fix approved by the reviewer, its pull request open, a merge approval waiting. */
export function workSummaryFixture(overrides: Partial<WorkItemSummary> = {}): WorkItemSummary {
  return {
    ...summaryBase(6, WORK_IDS.review, "Empty cart crashes the checkout"),
    state: "review",
    card: { label: "needs you", tone: "amber", detail: "merge approval" },
    attention: "merge_approval",
    waitingSince: "2026-11-17T12:00:00.001Z",
    attempts: { used: 1, limit: 3, running: false },
    pullRequest: {
      number: 106,
      url: "https://github.com/acme/web/pull/106",
      state: "open",
      isDraft: false,
    },
    stateChangedAt: "2026-11-17T12:00:00.001Z",
    ...overrides,
  }
}

const signalOf = (
  n: number,
  summary: string,
  occurrences = 1,
): NonNullable<WorkItemDetail["signal"]> => ({
  id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`,
  source: "github_issue",
  externalId: `github-issue:${WORK_REPO}#10${n}:opened`,
  url: `https://github.com/${WORK_REPO}/issues/10${n}`,
  urlChecked: true,
  summary,
  occurrences,
  firstSeenAt: WORK_NOW,
  lastSeenAt: WORK_NOW,
  evidence: `${summary} Reported by a customer.`,
})

const attemptBase = (n: number, kind: AttemptView["kind"]): AttemptView => ({
  id: `00000000-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`,
  number: n,
  cycle: 1,
  kind,
  status: "finished",
  result: kind === "fix" ? "approved" : "investigated",
  requestedBy: null,
  instructions: null,
  startedAt: WORK_NOW,
  finishedAt: WORK_NOW,
  durationMs: 0,
  files: [],
  note: null,
  branch: null,
  reviewer: null,
  runId: null,
  sessionId: null,
  externalRef: null,
  leaseExpiresAt: "2026-11-17T12:45:00.000Z",
  costUsd: null,
  costEstimated: false,
  endReason: null,
})

const contractOf = (status: "pending" | "passing"): WorkItemDetail["contract"] => [
  {
    id: `00000000-0000-4000-8000-00000000030${status === "pending" ? 1 : 3}`,
    text: "The reported flow works again",
    verifier: { kind: "reviewer", label: "reviewer" },
    status,
    evidence: status === "passing" ? "The reviewer approved fix attempt 2." : null,
    checkedAt: status === "passing" ? WORK_NOW : null,
  },
  {
    id: `00000000-0000-4000-8000-00000000030${status === "pending" ? 2 : 4}`,
    text: "The checks of the pull request pass",
    verifier: { kind: "ci", label: "ci" },
    status,
    evidence: status === "passing" ? "All 2 checks passed." : null,
    checkedAt: status === "passing" ? WORK_NOW : null,
  },
]

const detailBase = (summary: WorkItemSummary): WorkItemDetail => ({
  ...summary,
  pullRequest: null,
  signal: signalOf(summary.number, summary.summary),
  stages: stagesAt("triage"),
  contract: [],
  attemptList: [],
  questions: [],
  mergeApproval: null,
  window: null,
  founderNotes: [],
  events: [
    {
      id: `00000000-0000-4000-8000-0000000004${String(summary.number).padStart(2, "0")}`,
      at: WORK_NOW,
      kind: "transition",
      fromState: "signal",
      toState: "triage",
      actorType: "system",
      actorId: "hq",
      reason: "ingested",
      note: null,
      detail: null,
      cycle: 1,
      summary: "Moved from signal to triage (ingested).",
    },
  ],
  truncated: { attempts: false, questions: false, events: false },
  actions: {
    canStop: true,
    canReopen: false,
    canRevert: false,
    canRetry: false,
    canRequestAttempt: false,
  },
})

const reviewPullRequest = (n: number, sha: string): NonNullable<WorkItemDetail["pullRequest"]> => ({
  number: n,
  url: `https://github.com/${WORK_REPO}/pull/${n}`,
  branch: `factory/fix-${n}`,
  base: "main",
  headSha: sha,
  isDraft: false,
  state: "open",
  additions: 24,
  deletions: 6,
  files: 2,
  checks: [
    { name: "build", state: "passed" },
    { name: "test", state: "passed" },
  ],
  mergedAt: null,
  mergedBy: null,
})

/** FAC-6 in full: the item a founder approves a merge for. */
export function workItemFixture(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  const summary = workSummaryFixture()
  return {
    ...detailBase(summary),
    pullRequest: reviewPullRequest(106, WORK_HEAD_SHA),
    stages: stagesAt("review"),
    contract: contractOf("pending"),
    attemptList: [
      {
        ...attemptBase(1, "investigate"),
        files: ["src/checkout/cart.ts"],
        note: "Reproduced it and found the cause.",
        externalRef: "seed-106-investigate",
      },
      {
        ...attemptBase(2, "fix"),
        files: ["src/checkout/cart.ts", "src/checkout/cart.test.ts"],
        note: "The fix is in the pull request.",
        branch: "factory/fix-106",
        reviewer: {
          verdict: "approve",
          summary: "The guard is right and tested.",
          headSha: WORK_HEAD_SHA,
        },
        externalRef: "seed-106-fix-1",
      },
    ],
    mergeApproval: {
      id: "00000000-0000-4000-8000-000000000501",
      status: "pending",
      headSha: WORK_HEAD_SHA,
      requestedAt: "2026-11-17T12:00:00.001Z",
      decidedBy: null,
      decidedAt: null,
      note: null,
    },
    events: [
      {
        id: "00000000-0000-4000-8000-000000000411",
        at: "2026-11-17T12:00:00.001Z",
        kind: "merge_approval_requested",
        fromState: null,
        toState: null,
        actorType: "system",
        actorId: "hq",
        reason: null,
        note: null,
        detail: { headSha: WORK_HEAD_SHA, pullRequestNumber: 106 },
        cycle: 1,
        summary: "Merge approval requested.",
      },
      {
        id: "00000000-0000-4000-8000-000000000412",
        at: "2026-11-17T12:00:00.000Z",
        kind: "transition",
        fromState: "triage",
        toState: "plan",
        actorType: "agent",
        actorId: "agent-key-1",
        reason: "investigation_started",
        note: null,
        detail: { via: "key" },
        cycle: 1,
        summary: "Moved from triage to plan (investigation started).",
      },
    ],
    actions: {
      canStop: true,
      canReopen: false,
      canRevert: false,
      canRetry: false,
      canRequestAttempt: false,
    },
    ...overrides,
  }
}

/** FAC-8: merged 241 minutes ago, 134 minutes left of its window, one recurrence bar. */
export function verifyingItemFixture(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6c"
  const summary: WorkItemSummary = {
    ...summaryBase(8, WORK_IDS.verifying, "Webhook retries flood the queue"),
    state: "verify",
    card: { label: "watching", tone: "teal", detail: "verifier \u00b7 2h14m left" },
    attempts: { used: 1, limit: 3, running: false },
    pullRequest: {
      number: 108,
      url: "https://github.com/acme/web/pull/108",
      state: "merged",
      isDraft: false,
    },
    stateChangedAt: "2026-11-17T12:00:00.003Z",
  }
  return {
    ...detailBase(summary),
    pullRequest: {
      ...reviewPullRequest(108, sha),
      state: "merged",
      mergedAt: "2026-11-17T07:59:00.000Z",
      mergedBy: "founder-login",
    },
    signal: signalOf(8, summary.summary, 5),
    stages: stagesAt("verify"),
    contract: contractOf("passing"),
    attemptList: [
      { ...attemptBase(1, "investigate"), files: ["src/webhooks/queue.ts"] },
      { ...attemptBase(2, "fix"), branch: "factory/fix-108", files: ["src/webhooks/queue.ts"] },
    ],
    mergeApproval: {
      id: "00000000-0000-4000-8000-000000000502",
      status: "void",
      headSha: sha,
      requestedAt: "2026-11-17T12:00:00.001Z",
      decidedBy: null,
      decidedAt: null,
      note: null,
    },
    window: {
      status: "running",
      startsAt: "2026-11-17T08:14:00.000Z",
      endsAt: "2026-11-17T14:14:00.000Z",
      remainingMinutes: 134,
      mergedAt: "2026-11-17T07:59:00.000Z",
      pastEnd: false,
      waitingOn: [],
      buckets: [
        { at: "2026-11-17T06:29:00.000Z", count: 1 },
        { at: "2026-11-17T06:59:00.000Z", count: 2 },
        { at: "2026-11-17T07:29:00.000Z", count: 1 },
        { at: "2026-11-17T07:59:00.000Z", count: 0 },
      ],
    },
    actions: {
      canStop: true,
      canReopen: true,
      canRevert: true,
      canRetry: false,
      canRequestAttempt: false,
    },
    ...overrides,
  }
}

/** FAC-2: still in triage, the agent asked a question and waits. */
export function askingItemFixture(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  const summary: WorkItemSummary = {
    ...summaryBase(2, WORK_IDS.asking, "Invoices are rounded the wrong way"),
    card: { label: "asking you", tone: "amber", detail: "waits for your answer" },
    attention: "agent_question",
    waitingSince: WORK_NOW,
    stateChangedAt: "2026-11-17T12:00:00.001Z",
  }
  return {
    ...detailBase(summary),
    questions: [questionFixture()],
    ...overrides,
  }
}

/** FAC-5: three fix attempts failed of three; waits for a founder to grant one more. */
export function exhaustedItemFixture(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  const summary: WorkItemSummary = {
    ...summaryBase(5, WORK_IDS.exhausted, "Export times out on large workspaces"),
    state: "attempt",
    card: { label: "needs you", tone: "amber", detail: "attempt 3 of 3" },
    attention: "attempt_budget",
    waitingSince: WORK_NOW,
    attempts: { used: 3, limit: 3, running: false },
  }
  const failed = (n: number): AttemptView => ({
    ...attemptBase(n, "fix"),
    result: "failed",
    note: `Attempt ${n - 1}: the export still timed out after the change.`,
  })
  return {
    ...detailBase(summary),
    stages: stagesAt("attempt"),
    contract: contractOf("pending"),
    attemptList: [
      { ...attemptBase(1, "investigate"), files: ["src/export/run.ts"] },
      failed(2),
      failed(3),
      failed(4),
    ],
    actions: {
      canStop: true,
      canReopen: false,
      canRevert: false,
      canRetry: true,
      canRequestAttempt: false,
    },
    ...overrides,
  }
}

/** FAC-1: a signal waiting in triage with nothing started. */
export function triageItemFixture(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  return {
    ...detailBase({ ...summaryBase(1, WORK_IDS.triage, "Checkout shows a blank page") }),
    ...overrides,
  }
}

/** FAC-10: merged, verified and done. */
export function doneItemFixture(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  const summary: WorkItemSummary = {
    ...summaryBase(10, WORK_IDS.done, "Avatar upload rejects large PNGs"),
    state: "done",
    card: { label: "verified", tone: "teal", detail: "window passed \u00b7 reviewer, ci" },
    attempts: { used: 1, limit: 3, running: false },
    pullRequest: {
      number: 110,
      url: "https://github.com/acme/web/pull/110",
      state: "merged",
      isDraft: false,
    },
    stateChangedAt: "2026-11-17T12:00:00.005Z",
  }
  return {
    ...detailBase(summary),
    pullRequest: {
      ...reviewPullRequest(110, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6e"),
      state: "merged",
      mergedAt: "2026-11-17T05:00:00.000Z",
      mergedBy: "founder-login",
    },
    stages: stagesAt(null),
    contract: contractOf("passing"),
    attemptList: [
      { ...attemptBase(1, "investigate"), files: ["src/profile/avatar.ts"] },
      { ...attemptBase(2, "fix"), branch: "factory/fix-110", files: ["src/profile/avatar.ts"] },
    ],
    mergeApproval: {
      id: "00000000-0000-4000-8000-000000000503",
      status: "void",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6e",
      requestedAt: "2026-11-17T12:00:00.001Z",
      decidedBy: null,
      decidedAt: null,
      note: null,
    },
    window: {
      status: "passed",
      startsAt: "2026-11-17T05:15:00.000Z",
      endsAt: "2026-11-17T11:15:00.000Z",
      remainingMinutes: null,
      mergedAt: "2026-11-17T05:00:00.000Z",
      pastEnd: false,
      waitingOn: [],
      buckets: [
        { at: "2026-11-17T05:00:00.000Z", count: 0 },
        { at: "2026-11-17T05:30:00.000Z", count: 0 },
      ],
    },
    actions: {
      canStop: false,
      canReopen: true,
      canRevert: true,
      canRetry: false,
      canRequestAttempt: false,
    },
    ...overrides,
  }
}

/** FAC-2's question, open, with the agent's recommendation. */
export function questionFixture(overrides: Partial<QuestionView> = {}): QuestionView {
  return {
    id: WORK_IDS.question,
    attemptId: null,
    prompt: "Round half up, or half to even as the ledger does?",
    options: [
      { id: "up", label: "Half up", detail: "What customers expect on a receipt." },
      { id: "even", label: "Half to even", detail: "What the ledger already does." },
    ],
    defaultOptionId: "up",
    status: "open",
    answeredOptionId: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: WORK_NOW,
    ...overrides,
  }
}

/** One card of the board's Needs you list, per kind, as hq builds it. */
export function needsYouFixture(
  kind: NeedsYou["kind"],
  overrides: Partial<NeedsYou> = {},
): NeedsYou {
  const base = { kind, since: WORK_NOW }
  switch (kind) {
    case "merge_approval":
      return {
        ...base,
        itemId: WORK_IDS.review,
        displayId: "FAC-6",
        title: "Empty cart crashes the checkout",
        // Not written as one literal: web-sources.test.ts reads a hash plus digits as a colour.
        reason: `Merge approval waits for a founder: pull request #${REVIEW_PR} at aaaaaaa.`,
        since: "2026-11-17T12:00:00.001Z",
        merge: {
          pullRequestUrl: "https://github.com/acme/web/pull/106",
          headSha: WORK_HEAD_SHA,
          number: 106,
          isDraft: false,
        },
        ...overrides,
      }
    case "agent_question":
      return {
        ...base,
        itemId: WORK_IDS.asking,
        displayId: "FAC-2",
        title: "Invoices are rounded the wrong way",
        reason: "The agent asked a question and waits for your answer.",
        question: {
          questionId: WORK_IDS.question,
          prompt: questionFixture().prompt,
          options: questionFixture().options,
          defaultOptionId: "up",
        },
        ...overrides,
      }
    case "attempt_budget":
      return {
        ...base,
        itemId: WORK_IDS.exhausted,
        displayId: "FAC-5",
        title: "Export times out on large workspaces",
        reason: "Used 3 of 3 fix attempts this cycle; the newest failed.",
        ...overrides,
      }
    case "stuck_attempt":
      return {
        ...base,
        itemId: WORK_IDS.building,
        displayId: "FAC-4",
        title: "Search ignores accents",
        // hq's words (work-board.ts), and the instant the attempt's lease ran out
        reason: "Attempt 2 has not reported since its lease ran out.",
        ...overrides,
      }
  }
}

const summaryOf = (detail: WorkItemDetail): WorkItemSummary => {
  const {
    signal: _signal,
    stages: _stages,
    contract: _contract,
    attemptList: _attemptList,
    questions: _questions,
    mergeApproval: _mergeApproval,
    window: _window,
    founderNotes: _founderNotes,
    events: _events,
    truncated: _truncated,
    actions: _actions,
    pullRequest,
    ...summary
  } = detail
  return {
    ...summary,
    pullRequest: pullRequest
      ? {
          number: pullRequest.number,
          url: pullRequest.url,
          state: pullRequest.state,
          isDraft: pullRequest.isDraft,
        }
      : null,
  }
}

/** The six items of the default board, by id: what `FakeHqState.workItems` starts as. */
export function workItemsFixture(): Record<string, WorkItemDetail> {
  return Object.fromEntries(
    [
      triageItemFixture(),
      askingItemFixture(),
      exhaustedItemFixture(),
      workItemFixture(),
      verifyingItemFixture(),
      doneItemFixture(),
    ].map((item) => [item.id, item]),
  )
}

/**
 * The board of those six items: one or two cards per column, three things waiting for a founder
 * (a question, an exhausted item, a merge approval), as hq sorts them (oldest first).
 */
export function workBoardFixture(overrides: Partial<WorkBoard> = {}): WorkBoard {
  const items = workItemsFixture()
  const card = (id: string) => summaryOf(items[id] as WorkItemDetail)
  return {
    now: WORK_NOW,
    repos: [WORK_REPO],
    dispatch: "label",
    columns: [
      {
        key: "triage",
        label: "Triage",
        count: 2,
        items: [card(WORK_IDS.asking), card(WORK_IDS.triage)],
      },
      { key: "fixing", label: "Fixing", count: 1, items: [card(WORK_IDS.exhausted)] },
      { key: "in_review", label: "In review", count: 1, items: [card(WORK_IDS.review)] },
      { key: "verifying", label: "Verifying", count: 1, items: [card(WORK_IDS.verifying)] },
      { key: "done_today", label: "Done today", count: 1, items: [card(WORK_IDS.done)] },
    ],
    stats: {
      inFlight: 5,
      runningAttempts: 0,
      needsYou: 3,
      oldestWaitingMinutes: 0,
      resolvedToday: 2,
      verifiedToday: 1,
      watching: 1,
      reopened: 0,
      latestReopened: null,
    },
    needsYou: [
      needsYouFixture("agent_question"),
      needsYouFixture("attempt_budget"),
      needsYouFixture("merge_approval"),
    ],
    ...overrides,
  }
}

/**
 * `get_digest`'s `pipeline` for the board scripts/seed-work.mjs makes, read on the seed's own day:
 * ten items opened, one verified, one reopened, three waiting on a founder (the board's three
 * cards), four pull requests merged, one for each word the digest has for one. The contract test
 * compares it with a real hq on everything a seed fixes (times and uuids aside).
 */
export function digestPipelineFixture(overrides: Partial<DigestPipeline> = {}): DigestPipeline {
  const needs = (kind: NeedsYou["kind"]) => {
    const { itemId, displayId, title, reason, since } = needsYouFixture(kind)
    return { kind, itemId, displayId, title, reason, since }
  }
  const event = (
    minute: number,
    displayId: string,
    text: string,
    result: DigestPipeline["events"][number]["result"],
  ) => ({ at: `2026-11-17T11:${String(minute).padStart(2, "0")}:00.000Z`, displayId, text, result })
  const merged = (
    at: string,
    displayId: string,
    title: string,
    pr: number,
    state: DigestPipeline["merged"][number]["state"],
  ) => ({
    at,
    displayId,
    title,
    pullRequestUrl: `https://github.com/${WORK_REPO}/pull/${pr}`,
    repo: WORK_REPO,
    number: pr,
    state,
  })
  const titles: [string, string][] = [
    ["FAC-1", "Checkout shows a blank page"],
    ["FAC-2", "Invoices are rounded the wrong way"],
    ["FAC-3", "Password reset mail arrives twice"],
    ["FAC-4", "Search ignores accents"],
    ["FAC-5", "Export times out on large workspaces"],
    ["FAC-6", "Empty cart crashes the checkout"],
    ["FAC-7", "Sign-in link opens the wrong page"],
    ["FAC-8", "Webhook retries flood the queue"],
    ["FAC-9", "Dashboard totals drift after a refund"],
    ["FAC-10", "Avatar upload rejects large PNGs"],
  ]
  const title = (id: string) => titles.find(([d]) => d === id)?.[1] ?? id
  return {
    opened: 10,
    resolved: 1,
    reopened: 1,
    stuckAttempts: 0,
    needsYou: [needs("agent_question"), needs("attempt_budget"), needs("merge_approval")],
    needsYouTotal: 3,
    merged: [
      merged("2026-11-17T11:55:00.000Z", "FAC-7", title("FAC-7"), 107, "merged"),
      merged("2026-11-17T08:40:00.000Z", "FAC-9", title("FAC-9"), 109, "reopened"),
      merged("2026-11-17T07:59:00.000Z", "FAC-8", title("FAC-8"), 108, "verifying"),
      merged("2026-11-17T05:00:00.000Z", "FAC-10", title("FAC-10"), 110, "verified"),
    ],
    events: [
      event(59, "FAC-10", title("FAC-10"), "verified"),
      ...(["FAC-9", "FAC-8", "FAC-10", "FAC-7"] as const).map((id, i) =>
        event(58 - i, id, title(id), "merged"),
      ),
      event(50, "FAC-9", title("FAC-9"), "reopened"),
      ...titles.map(([id, text], i) => event(40 - i, id, text, "opened")),
    ],
    ...overrides,
  }
}

// ---- the autonomy policy and readiness (Phase 5) ------------------------------------------------

/**
 * What a fresh hq replies to `get_autonomy_policy`, value for value (the contract test compares
 * them): no policy saved (version 0, the defaults), every class observe, nobody paused, no readiness
 * result, and the founders' decisions as they stand. Autopilot is never on under them.
 */
export function autonomyPolicyFixture(
  overrides: Partial<AutonomyPolicyView> = {},
): AutonomyPolicyView {
  const fresh: AutonomyPolicyView = {
    version: 0,
    policy: {
      autonomy: {
        github_issue: "observe",
        ci_failure: "observe",
        manual: "observe",
        sentry: "observe",
        posthog: "observe",
        readiness_setup: "observe",
      },
      tiers: {
        tier1: {
          paths: [],
          checks: "e2e plus targeted lower-level tests.",
        },
        tier2: {
          paths: [],
          journeys: [],
          checks:
            "e2e, plus one regression test per fix at the lowest level that reproduces the bug.",
        },
        tier3: {
          checks: "No pre-merge tests. The verification window catches problems.",
        },
      },
      attempts: {
        perItem: 3,
        perDay: 40,
        turnLimit: 60,
        timeoutMinutes: 20,
      },
      headroomReservePercent: 0,
      autoMerge: {
        maxDiffLines: 200,
      },
      flags: {
        autoDispatch: false,
        autoMergeByPolicy: false,
        defaultAfterTimeout: false,
        defaultAfterMinutes: 25,
      },
      notifications: {
        tier1_approval: "push",
        guardrail_tripped: "push",
        factory_silent: "push",
        question_no_default: "push",
        everything_else: "digest",
      },
      sandboxTools: [
        "Read",
        "Grep",
        "Edit",
        "Write",
        "Bash(pnpm test *)",
        "Bash(git *)",
        "Sentry MCP, read only",
        "PostHog MCP, read only",
      ],
      guardrails: {
        changeFailRate: { kind: "guardrail", direction: "max", limit: 10 },
        reworkRate: { kind: "guardrail", direction: "max", limit: 10 },
        failedRecovery: { kind: "target", direction: "max", limit: 15 },
        attemptsPerFix: { kind: "target", direction: "max", limit: 1.5 },
        stillResolved24h: { kind: "guardrail", direction: "min", limit: 85 },
      },
    },
    updatedAt: null,
    updatedBy: null,
    decisions: {
      levelCeiling: {
        github_issue: "open_pr",
        ci_failure: "open_pr",
        manual: "open_pr",
        sentry: "open_pr",
        posthog: "open_pr",
        readiness_setup: "open_pr",
      },
      autoDispatch: false,
      autoMerge: false,
      defaultAfterTimeout: false,
    },
    decisionsHash: "b4db50d3991f9454d86de162a8ec78504baad2344f562e64e46bdc03e34a11dc",
    neverAutoMerge: [
      "payments/**",
      "**/payments/**",
      "**/billing/**",
      "auth/**",
      "**/auth/**",
      "packages/auth/**",
      "packages/env/**",
      "**/migrations/**",
      "**/drizzle/**",
      "**/*.sql",
      "**/.env*",
      "**/*secret*",
      "**/*.pem",
      "**/*.key",
      "apps/hq/**",
      "apps/agent/**",
      "factory/**",
      ".github/**",
      ".github",
      "e2e/acceptance/**",
      "baseline.toml",
      "lefthook.yml",
    ],
    pause: {
      paused: false,
      since: null,
      by: null,
      note: null,
    },
    autopilot: {
      on: false,
      reason: "Agents start work only when a founder asks",
    },
    effective: {
      github_issue: {
        level: "observe",
        limitedBy: "policy",
      },
      ci_failure: {
        level: "observe",
        limitedBy: "policy",
      },
      manual: {
        level: "observe",
        limitedBy: "policy",
      },
      sentry: {
        level: "observe",
        limitedBy: "policy",
      },
      posthog: {
        level: "observe",
        limitedBy: "policy",
      },
      readiness_setup: {
        level: "observe",
        limitedBy: "policy",
      },
    },
    unlocks: null,
    enforcement: {
      attemptsPerItem: "enforced",
      attemptsPerDay: "enforced",
      autonomy: "recorded",
      turnLimit: "recorded",
      timeoutMinutes: "recorded",
      headroomReserve: "recorded",
      notifications: "recorded",
      sandboxTools: "recorded",
    },
  }
  return { ...fresh, ...overrides }
}

/** One unlock row, as `get_readiness` lists them: Observe, always reached, unless overridden. */
export function unlockFixture(overrides: Partial<UnlockView> = {}): UnlockView {
  return {
    level: "observe",
    state: "reached",
    needs: "Always on.",
    missing: [],
    journeys: null,
    blockedByDecision: false,
    ...overrides,
  }
}

// group, id, name, the static line, the probe kind, attestable: the ten checks, in hq's order
const READINESS_ROWS: [string, string, string, string, string | null, boolean][] = [
  [
    "reproduce",
    "preview_deploys",
    "Preview deploy for every PR",
    "A preview URL is posted on each pull request",
    "github_deployments",
    true,
  ],
  [
    "reproduce",
    "seeded_data",
    "Seeded test data and accounts",
    "A reset script gives every run the same data",
    "repo_files",
    true,
  ],
  [
    "reproduce",
    "one_command",
    "One-command run and test",
    "One command runs the app and one runs the tests",
    "repo_files",
    true,
  ],
  [
    "detect",
    "source_maps",
    "Source maps uploaded to Sentry",
    "Stack traces show the original files",
    "sentry",
    true,
  ],
  [
    "detect",
    "release_tracking",
    "Release tracking on every deploy",
    "Each error ties back to a commit",
    "sentry",
    true,
  ],
  [
    "detect",
    "session_replay",
    "Session replay in PostHog",
    "Rage clicks link to a recording",
    "posthog",
    true,
  ],
  [
    "verify",
    "e2e_core_journeys",
    "e2e tests on core journeys",
    "Every core journey has an end-to-end test",
    "repo_files",
    false,
  ],
  [
    "verify",
    "e2e_on_production",
    "e2e suite run against production on a schedule",
    "Without it, silent failures after a deploy go uncaught.",
    "github_actions",
    true,
  ],
  [
    "undo",
    "feature_flags",
    "Feature flags for risky changes",
    "The flag provider is wired in and new flags default to off",
    "repo_files",
    true,
  ],
  [
    "undo",
    "revert_rollback",
    "One-command revert and rollback",
    "A bad change can be undone with one command",
    "github_actions",
    true,
  ],
]
const GROUPS: Record<string, { name: string; why: string }> = {
  reproduce: { name: "Can reproduce", why: "An agent that cannot reproduce a bug can only guess" },
  detect: { name: "Can detect", why: "Signals must point at the code" },
  verify: {
    name: "Can verify",
    why: "A fix is only done when something independent checks it",
  },
  undo: { name: "Can undo", why: "Every automatic change must be reversible" },
}

/**
 * One repo hq knows by its work and has never probed: every check unknown, nothing attested, the
 * unlocks at Observe and Open PR only, and the one setup a fresh repo is offered.
 */
export function repoReadinessFixture(
  overrides: Partial<RepoReadinessView> = {},
): RepoReadinessView {
  const groupIds = ["reproduce", "detect", "verify", "undo"] as const
  return {
    repo: "acme/web",
    probedAt: null,
    passing: 0,
    total: 10,
    groups: groupIds.map((id) => ({
      id,
      ...(GROUPS[id] as { name: string; why: string }),
      checks: READINESS_ROWS.filter((row) => row[0] === id).map(
        ([, checkId, name, detail, probeKind, attestable]) => ({
          id: checkId as string,
          name: name as string,
          detail: detail as string,
          finding: null,
          status: "unknown" as const,
          source: "none" as const,
          evidence: [],
          probedAt: null,
          attestedBy: null,
          expiresAt: null,
          probeKind,
          attestable,
        }),
      ),
    })),
    unlocks: [
      {
        level: "observe",
        state: "reached",
        needs: "Always on.",
        missing: [],
        journeys: null,
        blockedByDecision: false,
      },
      {
        level: "open_pr",
        state: "reached",
        needs: "No readiness check: a founder starts it and approves the merge.",
        missing: [],
        journeys: null,
        blockedByDecision: false,
      },
      {
        level: "auto_merge_tier3",
        state: "locked",
        needs: "Feature flags and one-command revert both pass, each with a founder's attestation.",
        missing: ["feature_flags", "revert_rollback"],
        journeys: null,
        blockedByDecision: true,
      },
      {
        level: "auto_merge_tier2",
        state: "locked",
        needs: "Tier 3, plus e2e covers that journey. Uncovered journeys stay at Open PR.",
        missing: ["feature_flags", "revert_rollback", "e2e_core_journeys"],
        journeys: null,
        blockedByDecision: true,
      },
    ],
    setups: [
      {
        checkId: "e2e_on_production",
        journeyId: null,
        title: "Run the e2e suite against production on a schedule",
        open: null,
      },
    ],
    probeRequestedAt: null,
    ...overrides,
  }
}

/** What a fresh hq replies to `get_readiness` for the repo its work names (acme/web). */
export function readinessFixture(overrides: Partial<ReadinessView> = {}): ReadinessView {
  return { repos: [repoReadinessFixture()], ...overrides }
}

// ---- intent and designs (Phase 6) ----------------------------------------------------------------
// The world scripts/seed-intent.mjs makes in a fresh hq, as hq answers it: web-contract.test.ts
// compares each of these with a real seed value for value (ids named by appearance, times aside),
// so a fixture can never be looser than, or different from, what hq returns.

export const INTENT_IDS = {
  goalActivation: "5a0f5e64-0b0d-4c53-9d9f-2a1c0d6e7001",
  goalCheckout: "5a0f5e64-0b0d-4c53-9d9f-2a1c0d6e7002",
  goalBilling: "5a0f5e64-0b0d-4c53-9d9f-2a1c0d6e7003",
  specChecklist: "6b1a6f75-1c1e-4d64-8eae-3b2d1e7f8001",
  specCheckout: "6b1a6f75-1c1e-4d64-8eae-3b2d1e7f8002",
} as const

export const DESIGN_IDS = {
  checklist: "7c2b7a86-2d2f-4e75-9fbf-4c3e2f8a9001",
  notes: "7c2b7a86-2d2f-4e75-9fbf-4c3e2f8a9002",
  comments: [
    "8d3c8b97-3e3a-4f86-80c0-5d4f3a9bb001",
    "8d3c8b97-3e3a-4f86-80c0-5d4f3a9bb002",
    "8d3c8b97-3e3a-4f86-80c0-5d4f3a9bb003",
    "8d3c8b97-3e3a-4f86-80c0-5d4f3a9bb004",
    "8d3c8b97-3e3a-4f86-80c0-5d4f3a9bb005",
  ],
  replies: [
    "9e4d9ca8-4f4b-4097-91d1-6e5a4bacc001",
    "9e4d9ca8-4f4b-4097-91d1-6e5a4bacc002",
    "9e4d9ca8-4f4b-4097-91d1-6e5a4bacc003",
    "9e4d9ca8-4f4b-4097-91d1-6e5a4bacc004",
    "9e4d9ca8-4f4b-4097-91d1-6e5a4bacc005",
  ],
} as const

/** The head of each version: 40 hex characters. */
export const DESIGN_SHAS = {
  checklist: { v1: "a1".repeat(20), v2: "b2".repeat(20), v3: "c3".repeat(20) },
  notes: { v1: "d4".repeat(20), v2: "e5".repeat(20) },
} as const
/** The pull request recorded on the checklist's v3. */
export const DESIGN_PR_NUMBER = 214

/** Goal and spec times are earlier than hq's `now` in the fake (2026-11-17T12:00:00Z). */
const T = (hhmm: string, day = "17") => `2026-11-${day}T${hhmm}:00.000Z`

export function goalFixture(overrides: Partial<GoalView> = {}): GoalView {
  return {
    id: INTENT_IDS.goalActivation,
    name: "Onboarding activation",
    metric: {
      label: "Activation within 7 days",
      unit: "%",
      baseline: 38,
      target: 50,
      source: "founder",
      current: 41,
      currentAt: T("08:00"),
    },
    state: "active",
    progressPct: 25,
    specs: [{ slug: "onboarding-checklist", title: "Onboarding checklist" }],
    items: { linked: 0, done: 0, inFlight: 0 },
    createdAt: T("08:00"),
    updatedAt: T("08:00"),
    ...overrides,
  }
}

/** The mock's three goals, as the seed enters them. */
export function goalsFixture(): GoalView[] {
  return [
    goalFixture(),
    goalFixture({
      id: INTENT_IDS.goalCheckout,
      name: "Fewer checkout drop-offs",
      metric: {
        label: "Checkout completion",
        unit: "%",
        baseline: 93.5,
        target: 96,
        source: "founder",
        current: 94.2,
        currentAt: T("08:00"),
      },
      progressPct: 28,
      specs: [{ slug: "checkout-summary", title: "Checkout summary" }],
    }),
    goalFixture({
      id: INTENT_IDS.goalBilling,
      name: "Self-serve billing",
      metric: {
        label: "Billing tickets per week",
        unit: "tickets",
        baseline: 14,
        target: 5,
        source: "founder",
        current: 12,
        currentAt: T("08:00"),
      },
      progressPct: 22,
      specs: [],
    }),
  ]
}

const checklistFields = (): NonNullable<SpecDetail["fields"]> => ({
  outcome: "A new workspace sees a short checklist on first load and finishes setup without help.",
  outOfScope: ["Email nudges", "Admin-configurable steps"],
  riskTier: 2,
  riskNote: "Core journey. Merge stays a founder approval.",
  checks: [
    { key: "first-load", text: "A new workspace sees the checklist on first load", method: "e2e" },
    {
      key: "live-progress",
      text: "Completing a step updates the progress bar without a reload",
      method: "e2e",
    },
    {
      key: "dismiss",
      text: "The checklist can be dismissed and does not come back",
      method: "e2e",
    },
    {
      key: "activation",
      text: "Activation within 7 days reaches 50%",
      method: "metric",
      detail: "14 days",
    },
  ],
  steps: [
    { key: "design", text: "Finish the checklist design (v4)", role: "design agent" },
    {
      key: "build",
      text: "Build the checklist component",
      role: "builder",
      detail: "about 2 attempts",
    },
    { key: "e2e", text: "Add e2e tests for the three acceptance checks", role: "builder" },
    { key: "event", text: "Add an activation event", role: "builder" },
    { key: "verify", text: "Check activation after 14 days", role: "verifier" },
  ],
})

const checkoutFields = (): NonNullable<SpecDetail["fields"]> => ({
  outcome: "The order summary shows the total, tax and delivery before the customer pays.",
  outOfScope: [],
  riskTier: 1,
  riskNote: "Touches what a customer is charged. Every change is a founder approval.",
  checks: [
    { key: "totals", text: "The summary total equals the amount charged", method: "e2e" },
    {
      key: "completion",
      text: "Checkout completion reaches 96%",
      method: "metric",
      detail: "14 days",
    },
  ],
  steps: [
    { key: "build", text: "Build the order summary", role: "builder" },
    { key: "e2e", text: "Add e2e tests for the totals", role: "builder" },
    { key: "verify", text: "Check completion after 14 days", role: "verifier" },
  ],
})

/** The checklist spec: readable, version 1, five planned steps, no item made yet. */
export function specFixture(overrides: Partial<SpecDetail> = {}): SpecDetail {
  const fields = checklistFields()
  return {
    id: INTENT_IDS.specChecklist,
    slug: "onboarding-checklist",
    title: "Onboarding checklist",
    goal: { id: INTENT_IDS.goalActivation, name: "Onboarding activation" },
    repo: "acme/web",
    version: 1,
    refinedByAgent: false,
    readable: true,
    fields,
    steps: fields.steps.map((step) => ({ ...step, item: null })),
    removedLinks: [],
    itemsCreated: 0,
    itemsPlanned: 5,
    refinement: null,
    createdAt: T("08:00"),
    ...overrides,
  }
}

export function specsFixture(): SpecDetail[] {
  const fields = checkoutFields()
  return [
    specFixture(),
    specFixture({
      id: INTENT_IDS.specCheckout,
      slug: "checkout-summary",
      title: "Checkout summary",
      goal: { id: INTENT_IDS.goalCheckout, name: "Fewer checkout drop-offs" },
      fields,
      steps: fields.steps.map((step) => ({ ...step, item: null })),
      itemsPlanned: 3,
    }),
  ]
}

/**
 * The checklist as svg at version `n`, the seed's own (scripts/seed-intent.mjs, byte for byte): the
 * mock's "Finish setup" card. v1 and v2 carry what the five comments ask about; v3 answers them.
 */
export const checklistSvg = (n: number): string => {
  const done = n === 3
  const rows: [string, number][] = [
    ["Connect your repository", 1],
    ["Add your Sentry project", 1],
    ["Invite a teammate", 0],
    ["Set autonomy level", 0],
    ["Run your first fix", 0],
  ]
  const rowSvg = rows
    .map(([label, ticked], i) => {
      const y = 110 + i * 52
      const strong = done && i >= 3
      const fill = ticked ? "gainsboro" : "white"
      const edge = strong ? "royalblue" : ticked ? "gainsboro" : "lightgray"
      const box = ticked ? "royalblue" : done ? "slategray" : "silver"
      return (
        `<rect x="24" y="${y}" width="352" height="44" rx="10" fill="${fill}" stroke="${edge}"/>` +
        `<rect x="40" y="${y + 13}" width="18" height="18" rx="5" fill="${ticked ? "royalblue" : "none"}" stroke="${box}" stroke-width="2"/>` +
        `<text x="70" y="${y + 27}" font-family="sans-serif" font-size="14" font-weight="${strong ? 600 : 400}" fill="${ticked ? "dimgray" : "darkslategray"}">${label}</text>`
      )
    })
    .join("\n")
  const progress = done
    ? `<rect x="24" y="72" width="296" height="4" rx="2" fill="lightgray"/>\n` +
      `<rect x="24" y="72" width="118" height="4" rx="2" fill="royalblue"/>\n` +
      `<text x="332" y="78" font-family="sans-serif" font-size="12" fill="dimgray">2 of 5</text>`
    : `<text x="24" y="82" font-family="sans-serif" font-size="12" fill="dimgray">2 of 5 steps done</text>`
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 440" role="img">`,
    `<title>Onboarding checklist</title>`,
    `<desc>Version ${n}</desc>`,
    `<rect width="400" height="440" rx="14" fill="whitesmoke"/>`,
    `<text x="24" y="50" font-family="sans-serif" font-size="20" font-weight="600" fill="darkslategray">${done ? "Finish setup" : "Finish setting up your workspace today"}</text>`,
    progress,
    rowSvg,
    `<rect x="24" y="380" width="352" height="44" rx="10" fill="royalblue"/>`,
    `<text x="200" y="407" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="600" fill="white">${done ? "Invite a teammate" : "Continue"}</text>`,
    `</svg>`,
  ].join("\n")
}
export const NOTES_HTML =
  "<html><body><h1>Onboarding notes</h1><p>First pass at the first-run copy.</p></body></html>"
const bytes = (text: string) => new TextEncoder().encode(text).length

export function commentFixture(overrides: Partial<CommentView> = {}): CommentView {
  return {
    id: DESIGN_IDS.comments[0],
    number: 1,
    versionNumber: 2,
    anchor: { x: 90, y: 10 },
    body: "The title is too long. Can it fit on one line at this width?",
    author: "person",
    state: "resolved",
    resolvedInVersion: 3,
    replies: [
      {
        id: DESIGN_IDS.replies[0],
        body: 'Shortened to "Finish setup". Fixed in v3.',
        author: "agent",
        inVersion: 3,
        asksFounder: false,
        createdAt: T("09:10"),
      },
    ],
    createdAt: T("08:40"),
    ...overrides,
  }
}

/** One version as get_design lists it (no file bytes). */
export function designVersionView(overrides: Partial<DesignVersion> = {}): DesignVersion {
  return {
    number: 3,
    branch: "agent/design-onboarding-checklist-v3",
    headSha: DESIGN_SHAS.checklist.v3,
    summary: "Shorter title, a progress bar, stronger rows and a named button.",
    createdAt: T("09:00"),
    sizeBytes: bytes(checklistSvg(3)),
    hasContent: true,
    pullRequest: {
      number: DESIGN_PR_NUMBER,
      url: `https://github.com/acme/web/pull/${DESIGN_PR_NUMBER}`,
      state: "open",
      mergedAt: null,
      headSha: DESIGN_SHAS.checklist.v3,
    },
    moved: false,
    accepted: null,
    ...overrides,
  }
}

/** A version with its file, as get_design_version answers it (the checklist's v3 by default). */
export function designVersionFixture(
  overrides: Partial<DesignVersionDetail> = {},
): DesignVersionDetail {
  return {
    ...designVersionView(),
    contentType: "image/svg+xml",
    content: checklistSvg(3),
    ...overrides,
  }
}

/** The checklist design (svg, v1 to v3, five comments, the open pull request on v3) by default. */
export function designFixture(overrides: Partial<DesignDetail> = {}): DesignDetail {
  return { ...(designsFixture()[0] as DesignDetail), ...overrides }
}

/** The seed's two designs: the svg checklist and the html notes. */
export function designsFixture(): DesignDetail[] {
  const reply = (
    n: number,
    body: string,
    asksFounder: boolean,
  ): CommentView["replies"][number] => ({
    id: DESIGN_IDS.replies[n] as string,
    body,
    author: "agent",
    inVersion: 3,
    asksFounder,
    createdAt: T(`09:1${n}`),
  })
  const comments: CommentView[] = [
    commentFixture(),
    commentFixture({
      id: DESIGN_IDS.comments[1],
      number: 2,
      anchor: { x: 95, y: 20 },
      body: "Progress should be a bar, not only text.",
      replies: [reply(1, "Added a 4 px bar and kept the count beside it. Fixed in v3.", false)],
      createdAt: T("08:41"),
    }),
    commentFixture({
      id: DESIGN_IDS.comments[2],
      number: 3,
      anchor: { x: 95, y: 70 },
      body: 'Why do "Set autonomy level" and "Run your first fix" look like every other row?',
      state: "waiting_for_you",
      resolvedInVersion: null,
      replies: [
        reply(
          2,
          'They matter most, so v3 gives them a stronger border and weight. Should they also move above "Invite a teammate"?',
          true,
        ),
      ],
      createdAt: T("08:42"),
    }),
    commentFixture({
      id: DESIGN_IDS.comments[3],
      number: 4,
      anchor: { x: 5, y: 95 },
      body: "The button should say what happens next.",
      replies: [reply(3, 'It now names the next step, "Invite a teammate". Fixed in v3.', false)],
      createdAt: T("08:43"),
    }),
    commentFixture({
      id: DESIGN_IDS.comments[4],
      number: 5,
      anchor: { x: 5, y: 45 },
      body: "Checkbox contrast is too low.",
      replies: [
        reply(4, "Raised the checkbox border to 4.5:1 against the row. Fixed in v3.", false),
      ],
      createdAt: T("08:44"),
    }),
  ]
  const noPr = { pullRequest: null } as const
  return [
    {
      id: DESIGN_IDS.checklist,
      slug: "onboarding-checklist",
      name: "Onboarding checklist",
      path: "design/onboarding-checklist.svg",
      status: { state: "in_review", label: "v3 in review · 1 open", tone: "amber" },
      openComments: 1,
      newestVersion: 3,
      repo: "acme/web",
      extension: "svg",
      brief: "A short checklist for a new workspace's first run: five steps and a progress bar.",
      specSlug: "onboarding-checklist",
      versions: [
        designVersionView({
          number: 1,
          branch: "agent/design-onboarding-checklist-v1",
          headSha: DESIGN_SHAS.checklist.v1,
          summary: "First draft: the five steps and a count.",
          createdAt: T("08:05"),
          sizeBytes: bytes(checklistSvg(1)),
          ...noPr,
        }),
        designVersionView({
          number: 2,
          branch: "agent/design-onboarding-checklist-v2",
          headSha: DESIGN_SHAS.checklist.v2,
          summary: "Labels and spacing tightened.",
          createdAt: T("08:30"),
          sizeBytes: bytes(checklistSvg(2)),
          ...noPr,
        }),
        designVersionView(),
      ],
      comments,
      counts: { open: 1, resolved: 4 },
    },
    {
      id: DESIGN_IDS.notes,
      slug: "onboarding-notes",
      name: "Onboarding notes",
      path: "design/onboarding-notes.html",
      status: { state: "in_review", label: "v2 in review", tone: "amber" },
      openComments: 0,
      newestVersion: 2,
      repo: "acme/web",
      extension: "html",
      brief: "The first-run copy, as notes.",
      specSlug: null,
      versions: [
        designVersionView({
          number: 1,
          branch: "agent/design-onboarding-notes-v1",
          headSha: DESIGN_SHAS.notes.v1,
          summary: "First pass at the copy.",
          createdAt: T("07:30"),
          sizeBytes: bytes(NOTES_HTML),
          ...noPr,
        }),
        designVersionView({
          number: 2,
          branch: "agent/design-onboarding-notes-v2",
          headSha: DESIGN_SHAS.notes.v2,
          summary: "A second pass; the file is too big to store.",
          createdAt: T("07:45"),
          sizeBytes: 0,
          hasContent: false,
          ...noPr,
        }),
      ],
      comments: [],
      counts: { open: 0, resolved: 0 },
    },
  ]
}

/** The stored file of each version, by design id and number: null is a version with no snapshot. */
export function designFilesFixture(): Record<string, Record<number, string | null>> {
  return {
    [DESIGN_IDS.checklist]: { 1: checklistSvg(1), 2: checklistSvg(2), 3: checklistSvg(3) },
    [DESIGN_IDS.notes]: { 1: NOTES_HTML, 2: null },
  }
}

// ---- the mock's four files (a separate world: the seed never accepts) ---------------------------------
// The Design mock lists four files beside the checklist: an svg and an md that are accepted and
// merged, and an html with no version yet. The seed cannot make them (it never accepts), so they are
// NOT part of `designsFixture()`; a test that wants the mock's nav starts the fake from these.

export const MOCK_DESIGN_IDS = {
  checkout: "7c2b7a86-2d2f-4e75-9fbf-4c3e2f8a9003",
  billing: "7c2b7a86-2d2f-4e75-9fbf-4c3e2f8a9004",
  empty: "7c2b7a86-2d2f-4e75-9fbf-4c3e2f8a9005",
} as const

export const CHECKOUT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" role="img">' +
  "<title>Checkout summary</title>" +
  '<rect width="400" height="200" fill="whitesmoke"/>' +
  '<text x="24" y="60" font-family="sans-serif" font-size="18" fill="darkslategray">Total: $42.00</text>' +
  "</svg>"
export const EMPTY_STATES_MD = "# Empty states\n\nShort lines that say what to do next.\n"

/** An accepted version whose pull request merged at the accepted head. */
function mergedVersion(
  sha: string,
  pr: number,
  overrides: Partial<DesignVersion> = {},
): DesignVersion {
  return designVersionView({
    number: 1,
    headSha: sha,
    createdAt: T("07:00", "16"),
    pullRequest: {
      number: pr,
      url: `https://github.com/acme/web/pull/${pr}`,
      state: "merged",
      mergedAt: T("10:00", "16"),
      headSha: sha,
    },
    accepted: { by: "user-1", at: T("09:00", "16"), headSha: sha },
    ...overrides,
  })
}

/** The checklist, then the mock's other three files: `accepted`, `agent drafting v1`, `accepted`. */
export function mockDesignsFixture(): DesignDetail[] {
  const checklist = designsFixture()[0] as DesignDetail
  const base = (): Pick<DesignDetail, "repo" | "brief" | "specSlug" | "comments" | "counts"> => ({
    repo: "acme/web",
    brief: null,
    specSlug: null,
    comments: [],
    counts: { open: 0, resolved: 0 },
  })
  const checkoutSha = "f6".repeat(20)
  const emptySha = "a7".repeat(20)
  return [
    checklist,
    {
      ...base(),
      id: MOCK_DESIGN_IDS.checkout,
      slug: "checkout-summary",
      name: "Checkout summary",
      path: "design/checkout-summary.svg",
      extension: "svg",
      status: { state: "accepted", label: "accepted", tone: "teal" },
      openComments: 0,
      newestVersion: 1,
      versions: [
        mergedVersion(checkoutSha, 187, {
          branch: "agent/design-checkout-summary-v1",
          summary: "The total, tax and delivery.",
          sizeBytes: bytes(CHECKOUT_SVG),
        }),
      ],
    },
    {
      ...base(),
      id: MOCK_DESIGN_IDS.billing,
      slug: "settings-billing",
      name: "Settings billing",
      path: "design/settings-billing.html",
      extension: "html",
      status: { state: "drafting", label: "agent drafting v1", tone: "blue" },
      openComments: 0,
      newestVersion: null,
      versions: [],
    },
    {
      ...base(),
      id: MOCK_DESIGN_IDS.empty,
      slug: "empty-states",
      name: "Empty states",
      path: "design/empty-states.md",
      extension: "md",
      status: { state: "accepted", label: "accepted", tone: "teal" },
      openComments: 0,
      newestVersion: 1,
      versions: [
        mergedVersion(emptySha, 191, {
          branch: "agent/design-empty-states-v1",
          summary: "Copy for the empty screens.",
          sizeBytes: bytes(EMPTY_STATES_MD),
        }),
      ],
    },
  ]
}

/** The files of `mockDesignsFixture()`: the checklist's and the three others', and no more. */
export function mockDesignFilesFixture(): Record<string, Record<number, string | null>> {
  return {
    [DESIGN_IDS.checklist]: designFilesFixture()[DESIGN_IDS.checklist] as Record<
      number,
      string | null
    >,
    [MOCK_DESIGN_IDS.checkout]: { 1: CHECKOUT_SVG },
    [MOCK_DESIGN_IDS.billing]: {},
    [MOCK_DESIGN_IDS.empty]: { 1: EMPTY_STATES_MD },
  }
}

// get_sdlc. `sdlcFixture(range)` is what hq answers for the metrics fixture's six items (the facts
// of metrics/fixture.ts, selected for a range as the loader does, over the default guardrails and
// no goals): the contract test holds it equal to the real body, value for value. Nothing here is a
// number from the mock.

/** The facts of one period as `loadFacts` selects them: items created in it or with an event in it. */
function factsOf(
  facts: SdlcFacts,
  window: { from: Date; to: Date },
  goals: SdlcFacts["goals"] = [],
): SdlcFacts {
  const inWindow = (d: Date) => d >= window.from && d < window.to
  const ids = new Set(
    facts.items
      .filter(
        (i) =>
          inWindow(i.createdAt) || facts.events.some((e) => e.itemId === i.id && inWindow(e.at)),
      )
      .filter((i) => i.createdAt < window.to)
      .map((i) => i.id),
  )
  return {
    items: facts.items.filter((i) => ids.has(i.id)),
    events: facts.events.filter((e) => ids.has(e.itemId) && e.at < window.to),
    attempts: facts.attempts.filter(
      (a) => ids.has(a.itemId) && (a.startedAt ?? a.finishedAt ?? window.from) < window.to,
    ),
    goals,
    connected: facts.connected,
  }
}

/** The one active goal of the fixture: what the contract test creates as real rows. */
export const SDLC_GOAL = {
  name: "Onboarding activation",
  label: "Activation within 7 days",
  unit: "%",
  baseline: 38,
  target: 50,
  current: 41,
}

/** The goal as `list_goals` serves it; `id` is the real row's in the contract test. */
function sdlcGoalFixture(id: string): GoalView {
  return {
    id,
    name: SDLC_GOAL.name,
    metric: {
      label: SDLC_GOAL.label,
      unit: SDLC_GOAL.unit,
      baseline: SDLC_GOAL.baseline,
      target: SDLC_GOAL.target,
      source: "founder",
      current: SDLC_GOAL.current,
      currentAt: "2026-11-17T12:00:00.000Z",
    },
    state: "active",
    progressPct: 25,
    specs: [],
    items: { linked: 0, done: 0, inFlight: 0 },
    createdAt: "2026-11-17T12:00:00.000Z",
    updatedAt: "2026-11-17T12:00:00.000Z",
  }
}

export function sdlcFixture(range: SdlcRange = "7d", goalId = "goal-1"): SdlcView {
  const { facts, now } = metricsFixture()
  const bounds = rangeBounds(range, now)
  return computeSdlc(factsOf(facts, bounds, [sdlcGoalFixture(goalId)]), {
    range,
    now,
    guardrails: DEFAULT_GUARDRAILS,
    prevFacts: factsOf(facts, { from: bounds.prevFrom, to: bounds.prevTo }),
  })
}

/** The state the fake starts with: the fixture for each of the three ranges. */
export function sdlcByRangeFixture(): Record<SdlcRange, SdlcView> {
  return { "24h": sdlcFixture("24h"), "7d": sdlcFixture("7d"), "30d": sdlcFixture("30d") }
}

/** One tile of the 7 day fixture by id, with the given fields replaced. */
export function sdlcTileFixture(id: MetricId, over: Partial<MetricValue> = {}): MetricValue {
  const tile = sdlcFixture("7d")
    .groups.flatMap((g) => g.tiles)
    .find((t) => t.id === id)
  if (!tile) throw new Error(`the fixture has no tile ${id}`)
  return { ...tile, ...over }
}

/** A view with some tiles replaced (fields merged into the tile of that id). */
export function sdlcWithTiles(
  view: SdlcView,
  patches: Partial<Record<MetricId, Partial<MetricValue>>>,
): SdlcView {
  return {
    ...view,
    groups: view.groups.map((g) => ({
      ...g,
      tiles: g.tiles.map((t) => ({ ...t, ...patches[t.id] })),
    })),
  }
}

/** A range with nothing in it: no items, so every tile is no data and Deploy is not connected. */
export function emptySdlcFixture(range: SdlcRange = "7d"): SdlcView {
  const { now } = metricsFixture()
  return computeSdlc(
    { items: [], events: [], attempts: [], goals: [], connected: metricsFixture().facts.connected },
    {
      range,
      now,
      guardrails: DEFAULT_GUARDRAILS,
      prevFacts: {
        items: [],
        events: [],
        attempts: [],
        goals: [],
        connected: metricsFixture().facts.connected,
      },
    },
  )
}

// ---- Tuning (Phase 7) ----------------------------------------------------------------------------

const LADDER_RULE_OBSERVE =
  "Open PR after 10 correct detections in a row: a fix attempt, never stopped"

function ladderRow(
  cls: LadderEntryView["cls"],
  over: Partial<LadderEntryView> = {},
): LadderEntryView {
  const connected = cls === "github_issue" || cls === "ci_failure"
  return {
    cls,
    label:
      { github_issue: "GitHub issues", ci_failure: "CI failures", sentry: "Sentry" }[
        cls as "github_issue" | "ci_failure" | "sentry"
      ] ?? "PostHog",
    connected,
    level: "observe",
    nextLevel: "open_pr",
    rule: LADDER_RULE_OBSERVE,
    progress: { have: 0, need: 10, label: connected ? "0 of 10" : "Not connected" },
    eligible: false,
    blockedBy: null,
    demotionDue: false,
    anchorItemId: null,
    counted: [],
    enforced: false,
    ...over,
  }
}

/** A fresh hq's get_tuning (the contract test compares it value for value): nothing yet, Observe everywhere. */
export function emptyTuningFixture(): TuningView {
  return {
    now: WORK_NOW,
    experiments: [],
    proposals: [],
    ladder: (["github_issue", "ci_failure", "sentry", "posthog"] as const).map((c) => ladderRow(c)),
    changeLog: [],
    guardrails: structuredClone(DEFAULT_GUARDRAILS) as TuningView["guardrails"],
    experimentPaths: ["attempts.perItem", "attempts.perDay"],
  }
}

/** A running experiment, 9 of 15 items in: attempts per day 40 to 20 (the mock's progress bar). */
export function experimentFixture(over: Partial<ExperimentView> = {}): ExperimentView {
  return {
    id: "exp-1",
    number: 1,
    title: "Fewer attempts a day",
    hypothesis: "A tighter daily cap loses no merged work",
    status: "running",
    label: "Running",
    tone: "ok",
    changeText: "attempts.perDay 40 to 20",
    scopeText: "Every class",
    progress: { done: 9, of: 15, pct: 60, label: "9 of 15 items" },
    sofar: "changeFailRate 4.2 against a baseline of 5",
    guardrails: [
      { id: "changeFailRate", text: "Change failure rate under 10%", state: "within" },
      { id: "stillResolved24h", text: "Still resolved after 24 h over 85%", state: "no_data" },
    ],
    widening: false,
    decision: null,
    startedAt: "2026-11-15T09:00:00.000Z",
    awaitingFounder: false,
    expiresAt: null,
    ...over,
  }
}

/** A pending proposal: by default the tuner's rule R1, an experiment on the attempts per item. */
export function proposalViewFixture(over: Partial<TunerProposalView> = {}): TunerProposalView {
  return {
    id: "proposal-exp-1",
    kind: "experiment",
    source: "tuner",
    title: "Allow 2 attempts per item instead of 3",
    evidence: "0 of 12 approved items needed a third attempt",
    risk: "Narrowing: an item that would have needed another attempt stops sooner and waits for a founder.",
    changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
    createdAt: "2026-11-16T07:00:00.000Z",
    ...over,
  }
}

/** The promotion the ladder earned: GitHub issues from Observe to Open PR. */
export function promotionProposalFixture(over: Partial<TunerProposalView> = {}): TunerProposalView {
  return proposalViewFixture({
    id: "proposal-promo-1",
    kind: "promotion",
    source: "earned_autonomy",
    title: "Promote GitHub issues to Open PR",
    evidence: `${LADDER_RULE_OBSERVE}. Counted: FAC-1, FAC-2, FAC-3, FAC-4, FAC-5, FAC-6, FAC-7, FAC-8, FAC-9, FAC-10`,
    risk: "Widening: this class may open pull requests. A founder still starts every attempt and approves every merge.",
    changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
    createdAt: "2026-11-16T07:00:00.000Z",
    ...over,
  })
}

/**
 * The Tuning screen's world: one running experiment, two proposals, the ladder with GitHub issues
 * eligible and a change log naming the experiment. Pair it with `tuningWorldFixture()`, which makes
 * the autonomy policy hold what the experiment saved.
 */
export function tuningFixture(): TuningView {
  const experiment = experimentFixture()
  return {
    ...emptyTuningFixture(),
    experiments: [experiment],
    proposals: [promotionProposalFixture(), proposalViewFixture()],
    ladder: [
      ladderRow("github_issue", {
        progress: { have: 10, need: 10, label: "10 of 10" },
        eligible: true,
        anchorItemId: "item-10",
        counted: Array.from({ length: 10 }, (_, i) => ({
          displayId: `FAC-${i + 1}`,
          prNumber: null,
        })),
      }),
      ladderRow("ci_failure", { progress: { have: 4, need: 10, label: "4 of 10" } }),
      ladderRow("sentry"),
      ladderRow("posthog"),
    ],
    changeLog: [
      {
        version: 1,
        at: experiment.startedAt,
        by: "user-1",
        note: `Experiment #${experiment.number}: ${experiment.title}`,
        changes: [{ path: "attempts.perDay", before: 40, after: 20 }],
        experiment: {
          id: experiment.id,
          number: experiment.number,
          title: experiment.title,
          status: experiment.status,
        },
      },
    ],
  }
}

/** The changes the fake saved for `tuningFixture()`'s experiment, and the policy log that holds them. */
export function tuningWorldFixture(): {
  tuning: TuningView
  tuningExperiments: Record<
    string,
    {
      changes: { path: string; before: unknown; after: unknown }[]
      appliedVersion: number | null
      endedVersion: number | null
    }
  >
  autonomy: AutonomyPolicyView
  policyChanges: PolicyChangeView[]
  tuningNextNumber: number
} {
  const tuning = tuningFixture()
  const autonomy = autonomyPolicyFixture()
  autonomy.version = 1
  autonomy.policy = {
    ...autonomy.policy,
    attempts: { ...autonomy.policy.attempts, perDay: 20 },
  }
  autonomy.updatedAt = "2026-11-15T09:00:00.000Z"
  autonomy.updatedBy = "user-1"
  return {
    tuning,
    tuningExperiments: {
      "exp-1": {
        changes: [{ path: "attempts.perDay", before: 40, after: 20 }],
        appliedVersion: 1,
        endedVersion: null,
      },
    },
    autonomy,
    policyChanges: tuning.changeLog.map(({ experiment: _experiment, ...entry }) => entry),
    tuningNextNumber: 2,
  }
}
