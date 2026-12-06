import { z } from "zod"

import { parseSpecBody } from "../../../src/intent/spec-body"
import { digestPipelineStrict } from "../../../src/operations/work-schemas"
import { ENTRY_KINDS } from "../api/schemas"
import type {
  AuditEventView,
  AutonomyPolicyView,
  DesignDetail,
  Digest,
  FactoryStatus,
  GoalView,
  MergeVerdictView,
  Policy,
  PolicyChangeView,
  Proposal,
  ReadinessView,
  SdlcView,
  SessionUser,
  TuningView,
  SpecDetail,
  WorkBoard,
  WorkItemDetail,
} from "../api/schemas"
import { autonomyRoutes, isAutonomyPath } from "./fake-autonomy"
import { designRoutes, designsWaitingOf, isUnroutedDesignPath } from "./fake-designs"
import type { SdlcRange } from "../../../src/metrics/constants"
import { isSdlcRange, sdlcStrict } from "./fake-sdlc"
import {
  enforcementViewOf,
  isUnroutedTuningPath,
  tuningRoutes,
  tuningWaitingOf,
} from "./fake-tuning"
import type { ReplayItem } from "../../../src/tuning/replay"
import { intentCountsOf, intentRoutes, isUnroutedIntentPath } from "./fake-intent"
import { isWorkPath, workCountsOf, workRoutes } from "./fake-work"
import {
  autonomyPolicyFixture,
  designFilesFixture,
  designsFixture,
  digestFixture,
  factoryStatusFixture,
  goalsFixture,
  policyFixture,
  readinessFixture,
  sdlcByRangeFixture,
  specsFixture,
  emptyTuningFixture,
  workBoardFixture,
  workItemsFixture,
} from "./fixtures"
import { fakeClock } from "./strict"

// A fake of hq for component tests. It answers with hq's real wire shapes and refusals; the
// contract test (apps/hq/src/web-contract.test.ts) holds it to the real app, status by status.

export interface Sent {
  method: string
  path: string
  search: string
  body: unknown
  credentials: RequestCredentials
}

export interface FakeHqState {
  /** Who the session cookie says is calling. `refused` is an hq that failed to boot (503). */
  caller: "founder" | "non-founder" | "signed-out" | "refused"
  user: SessionUser
  proposals: Proposal[]
  /**
   * Seeded apart from `proposals` (the default says 1 pending with none listed): a test that
   * wants the badge and the list to agree seeds both. A decision lowers this count by one.
   */
  factoryStatus: FactoryStatus
  digest: Digest
  policy: Policy
  /**
   * The pipeline. `workBoard.dispatch` is hq's dispatch mode (`label` refuses request_attempt).
   * A decision changes the board, the item and `factoryStatus.work` together; a fixture that
   * hq's own schema would not produce, or that carries a key hq never sends, is a FakeHqError.
   */
  workBoard: WorkBoard
  /** Item details by id; a reference `FAC-<n>` resolves by `displayId`. */
  workItems: Record<string, WorkItemDetail>
  /**
   * The autonomy policy exactly as `get_autonomy_policy` answers it. A save, a pause and a resume
   * change it (and `factoryStatus.autonomy`, the policy change log and the audit) together; a fixture
   * hq's strict shape would refuse, or that disagrees with the status, is a FakeHqError.
   */
  autonomy: AutonomyPolicyView
  /**
   * A stored policy version that does not read: `get_autonomy_policy` fails closed with hq's 500
   * naming it, the pause still works from the status, and only a save that names that version twice
   * (`baseVersion` and `replaceUnreadable`) replaces it. A successful repair clears it.
   */
  autonomyUnreadable: { version: number } | null
  /**
   * The goals, specs and designs exactly as `list_goals`, `get_spec` and `get_design` answer them
   * (the seed's world by default). A write changes them, the status counts (`intent`, `designs`)
   * and, for create-items, the board, together; a fixture hq's own schema would refuse, or that
   * disagrees with itself (a goal listing a spec the state lacks, a comment count that is not the
   * comments), is a FakeHqError.
   */
  goals: GoalView[]
  specs: SpecDetail[]
  designs: DesignDetail[]
  /** The stored file of each version, by design id and number: null is a version with no snapshot. */
  designFiles: Record<string, Record<number, string | null>>
  /**
   * When a founder last asked a design for more: hq keeps it on the design and no reply carries it.
   * Absent, the fake works it out from the design's status.
   */
  designRevisions: Record<string, string | null>
  /** What `get_readiness` answers; an attestation, a probe request and a setup change it. */
  readiness: ReadinessView
  /**
   * What `get_sdlc` answers for each range. A fixture hq's own schema, key set or shape would
   * refuse is a FakeHqError, as for every other read.
   */
  sdlc: Record<SdlcRange, SdlcView>
  /**
   * What `get_tuning` answers. A create, a decision and a promotion change it, the policy (through
   * the autonomy fake's own save), the status count `tuning.waitingForYou` and the change log
   * together; a fixture hq's own schema, key set or coherence would refuse is a FakeHqError. The
   * default is a fresh hq: no experiments, no proposals, the ladder at Observe.
   */
  tuning: TuningView
  /**
   * What the fake needs to revert or conflict an experiment and the view does not carry: the changes
   * (path, before, after) it saved and the policy versions it applied and ended at. A live
   * experiment in `tuning` without a record here is a FakeHqError.
   */
  tuningExperiments: Record<
    string,
    {
      changes: { path: string; before: unknown; after: unknown }[]
      appliedVersion: number | null
      endedVersion: number | null
    }
  >
  /** Proposals a founder decided: they leave `tuning.proposals` and a second decision is 409. */
  tuningDecidedProposals: Record<string, "accepted" | "declined">
  /** The next experiment number hq's identity column would hand out (a refused create burns one). */
  tuningNextNumber: number
  /** The recorded items a replay runs over (none by default: an hq with no history). */
  replayItems: ReplayItem[]
  /** `list_policy_changes`, newest first. */
  policyChanges: PolicyChangeView[]
  /** `list_policy_audit`, newest first. */
  audit: AuditEventView[]
  /**
   * `get_merge_verdict` by item id. An item with none gets hq's answer while auto-merge is
   * undecided (a founder decides, Tier 1, one sentence); once it is decided the fake needs the row.
   */
  mergeVerdicts: Record<string, MergeVerdictView>
  /** Dedupe keys by item id: only list_work_items' `dedupeKey` filter reads them. */
  workDedupeKeys: Record<string, string>
  /** Answer the next request with this instead (then it clears): a one-off 5xx, 429, 403 and so on. */
  nextError: { status: number; body: unknown } | null
  /** The password a sign-in must send. */
  password: string
  /** Who a successful sign-in becomes. */
  signInAs: "founder" | "non-founder"
  /** Sign-ins seen so far; hq limits them to 5 a minute, successes counted (never resets here). */
  signIns: number
}

export interface FakeHq {
  fetch: typeof fetch
  state: FakeHqState
  sent: Sent[]
}

/** The password the fake accepts (the contract test signs real accounts up with the same one). */
// baseline:allow-next-line no-hardcoded-secrets
export const FAKE_PASSWORD = "correct-horse-battery" // gitleaks:allow (a test value)
const TRUSTED_ORIGIN = "http://localhost:3100"
const SIGN_IN_LIMIT = 5
const DECIDED_AT = "2026-11-17T12:00:00.000Z"

// get_factory_status's reply, as hq builds it: exactly these keys, the three runners in RUNNERS
// order, and a box runner that never reports how a run ended. A fixture that drifts from it throws
// (a test bug), so the fake can never be looser than hq.
const iso = z.string().datetime({ offset: true })
const factoryStatusStrict = z.strictObject({
  now: iso,
  pendingProposals: z.number().int().min(0),
  runners: z
    .array(
      z.strictObject({
        runner: z.enum(["eve", "sandbox", "box"]),
        lastStartedAt: iso.nullable(),
        lastOutcome: z.enum(["succeeded", "failed", "stopped"]).nullable(),
      }),
    )
    .refine(
      (runners) => runners.map((r) => r.runner).join() === "eve,sandbox,box",
      "eve, sandbox and box, in that order",
    )
    .refine((runners) => runners[2]?.lastOutcome === null, "a box run never reports an outcome"),
  allowance: z.strictObject({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    spentUsd: z.number(),
    reservedUsd: z.number(),
    capUsd: z.number(),
    grantedUsd: z.number(),
    remainingUsd: z.number().min(0),
  }),
  // hq always sends the key: counts, or null before its work tables exist.
  work: z
    .strictObject({
      inFlight: z.number().int().min(0),
      needsYou: z.number().int().min(0),
      pendingMergeApprovals: z.number().int().min(0),
      openQuestions: z.number().int().min(0),
    })
    .nullable(),
  // The kill switch, always sent: hq's own read of it, so it needs no readable policy.
  autonomy: z.strictObject({ paused: z.boolean() }),
  // Intent: always sent too (the active goals, the specs awaiting items, who picks refinements up).
  intent: z.strictObject({
    activeGoals: z.number().int().min(0),
    specsAwaitingItems: z.number().int().min(0),
    pickup: z.enum(["dispatch", "ask"]),
  }),
  // Designs: always sent too (how many are in review, waiting for a founder).
  designs: z.strictObject({ waitingForYou: z.number().int().min(0) }),
  // Tuning (Phase 7): always sent too (experiments waiting for a founder plus pending promotions).
  tuning: z.strictObject({ waitingForYou: z.number().int().min(0) }),
})

// get_digest's reply, as hq builds it: exactly these keys. `pipeline` is hq's own schema (strict at
// every level) and the key is always there, an object or null before the work tables exist; an
// older hq's reply with no `pipeline` key is one the fake may not answer with.
export const digestStrict = z.strictObject({
  since: iso,
  until: iso,
  hours: z.number().int(),
  summary: z.strictObject({
    tone: z.enum(["quiet", "attention"]),
    runsFinished: z.number().int().min(0),
    runsFailed: z.number().int().min(0),
    pendingProposals: z.number().int().min(0),
  }),
  decisions: z.array(
    z.strictObject({
      proposalId: z.string(),
      entryKind: z.enum(ENTRY_KINDS),
      title: z.string(),
      reason: z.string(),
      createdAt: iso,
    }),
  ),
  events: z.array(
    z.strictObject({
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
  spend: z.strictObject({
    totalUsd: z.number(),
    estimatedUsd: z.number(),
    bySource: z.array(
      z.strictObject({ source: z.enum(["eve", "build", "box"]), amountUsd: z.number() }),
    ),
  }),
  health: z.strictObject({ stuckRuns: z.number().int().min(0), lastRunStartedAt: iso.nullable() }),
  productHealth: z.strictObject({ connected: z.literal(false) }),
  deploys: z.strictObject({ connected: z.literal(false) }),
  pipeline: digestPipelineStrict.nullable(),
})

/**
 * A fixture the fake cannot answer with because hq never would. Thrown from createFakeHq, or from
 * fetch (where the client would read a rejected fetch as `unreachable`, so it is also recorded:
 * test/setup.ts fails the test that caused it).
 */
export class FakeHqError extends Error {}
export const fakeViolations: FakeHqError[] = []

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const appError = (status: number, code: string, message: string, hint?: string): Response =>
  json(status, { error: { code, message, ...(hint ? { hint } : {}) } })

// better-auth's session and user rows carry more than the app reads; the contract test holds the
// fake to the real key set.
const authUser = (user: SessionUser) => ({
  ...user,
  emailVerified: true,
  image: null,
  createdAt: "2026-11-01T09:00:00.000Z",
  updatedAt: "2026-11-01T09:00:00.000Z",
  lastLoginMethod: "email",
  twoFactorEnabled: false,
  twoFactorEnabledAt: null,
  role: "user",
  banned: false,
  banReason: null,
  banExpires: null,
})
const sessionRow = (user: SessionUser) => ({
  id: "session-1",
  userId: user.id,
  token: "fake-token",
  expiresAt: "2026-12-17T12:00:00.000Z",
  createdAt: "2026-11-17T09:00:00.000Z",
  updatedAt: "2026-11-17T09:00:00.000Z",
  ipAddress: "",
  userAgent: "",
  impersonatedBy: null,
  activeOrganizationId: "org-1",
  loginMethod: "email",
  loginTwoFactor: false,
})

/** Parse a JSON text; `undefined` when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The URL string of whatever was passed to fetch. */
export function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url
}

export function createFakeHq(initial: Partial<FakeHqState> = {}): FakeHq {
  const workBoard = initial.workBoard ?? workBoardFixture()
  const workItems = initial.workItems ?? workItemsFixture()
  const autonomy = initial.autonomy ?? autonomyPolicyFixture()
  const goals = initial.goals ?? goalsFixture()
  const specs = initial.specs ?? specsFixture()
  const designs = initial.designs ?? designsFixture()
  const state: FakeHqState = {
    caller: "founder",
    user: { id: "user-1", email: "founder@example.com", name: "Founder" },
    proposals: [],
    // A fresh hq has no work (factoryStatusFixture); this fake starts with a board, so its counts
    // are the board's, as hq derives them. A test that passes its own factoryStatus keeps it.
    factoryStatus: factoryStatusFixture({
      work: workCountsOf(workBoard, workItems),
      autonomy: { paused: autonomy.pause.paused },
      intent: { ...intentCountsOf(goals, specs), pickup: "ask" },
      designs: { waitingForYou: designsWaitingOf(designs) },
      tuning: { waitingForYou: tuningWaitingOf(initial.tuning ?? emptyTuningFixture()) },
    }),
    digest: digestFixture(),
    policy: policyFixture(),
    workBoard,
    workItems,
    goals,
    specs,
    designs,
    designFiles: initial.designFiles ?? designFilesFixture(),
    designRevisions: {},
    autonomy,
    autonomyUnreadable: null,
    readiness: readinessFixture(),
    sdlc: sdlcByRangeFixture(),
    tuning: emptyTuningFixture(),
    tuningExperiments: {},
    tuningDecidedProposals: {},
    tuningNextNumber: 1,
    replayItems: [],
    policyChanges: [],
    audit: [],
    mergeVerdicts: {},
    workDedupeKeys: {},
    nextError: null,
    password: FAKE_PASSWORD,
    signInAs: "founder",
    signIns: 0,
    ...initial,
  }
  const sent: Sent[] = []

  function strictFactoryStatus(record: boolean): FactoryStatus {
    const parsed = factoryStatusStrict.safeParse(state.factoryStatus)
    if (parsed.success) return parsed.data
    const error = new FakeHqError(`factoryStatus is not what hq returns: ${parsed.error.message}`)
    if (record) fakeViolations.push(error)
    throw error
  }
  strictFactoryStatus(false)
  for (const range of ["24h", "7d", "30d"] as const) {
    const parsed = sdlcStrict.safeParse(state.sdlc[range])
    if (!parsed.success || parsed.data.range !== range) {
      throw new FakeHqError(
        `sdlc ${range} is not what hq returns: ${parsed.success ? "wrong range" : parsed.error.message}`,
      )
    }
  }
  const work = workRoutes({
    state,
    json,
    appError,
    violate: (message) => {
      const error = new FakeHqError(message)
      fakeViolations.push(error)
      throw error
    },
  })
  work.strict(false)
  const autonomyApi = autonomyRoutes({
    state,
    json,
    appError,
    fail: (message, record) => {
      const error = new FakeHqError(message)
      if (record) fakeViolations.push(error)
      throw error
    },
    // A readiness setup makes a work item as a founder's own request does: through the work fake.
    createItem: (body) => {
      const route = work.match("POST", "/v1/work-items")
      if (!route) throw new FakeHqError("the work fake has no create route")
      return route.run(new URLSearchParams(), body)
    },
  })
  autonomyApi.strict(false)
  const fail = (message: string, record: boolean): never => {
    const error = new FakeHqError(message)
    if (record) fakeViolations.push(error)
    throw error
  }
  function sdlcReply(search: URLSearchParams): Response {
    // get_sdlc's input: exactly one of 24h, 7d, 30d, and nothing else.
    const range = search.get("range")
    if (!isSdlcRange(range)) return appError(400, "BAD_REQUEST", "Invalid input")
    const parsed = sdlcStrict.safeParse(state.sdlc[range])
    if (!parsed.success) {
      const error = new FakeHqError(`sdlc is not what hq returns: ${parsed.error.message}`)
      fakeViolations.push(error)
      throw error
    }
    return json(200, parsed.data)
  }
  const clock = fakeClock(() => state.factoryStatus.now)
  /** The counts the status carries after a goal, a spec, an item or a design changed. */
  const sync = () => {
    const status = state.factoryStatus
    state.factoryStatus = {
      ...status,
      ...(status.intent
        ? { intent: { ...status.intent, ...intentCountsOf(state.goals, state.specs) } }
        : {}),
      ...(status.designs ? { designs: { waitingForYou: designsWaitingOf(state.designs) } } : {}),
      ...(status.tuning ? { tuning: { waitingForYou: tuningWaitingOf(state.tuning) } } : {}),
    }
  }
  const intentApi = intentRoutes({
    state,
    json,
    appError,
    fail,
    clock,
    sync,
    // A step becomes a manual item in triage, as a founder's own request makes one: the work fake.
    createItem: (body) => {
      const route = work.match("POST", "/v1/work-items")
      if (!route) throw new FakeHqError("the work fake has no create route")
      return route.run(new URLSearchParams(), body)
    },
  })
  intentApi.strict(false)
  const designsApi = designRoutes({ state, json, appError, fail, clock, sync })
  designsApi.strict(false)
  if (!initial.tuning) {
    const { experimentPaths, enforced } = enforcementViewOf(state)
    state.tuning = {
      ...state.tuning,
      experimentPaths,
      ladder: state.tuning.ladder.map((row) => ({ ...row, enforced })),
    }
  }
  const tuningApi = tuningRoutes({
    state,
    json,
    appError,
    fail,
    clock,
    sync,
    // The experiment's and the promotion's policy saves are the founder's own: the autonomy fake's.
    savePolicy: (body) => {
      const route = autonomyApi.match("POST", "/v1/autonomy/policy")
      if (!route) throw new FakeHqError("the autonomy fake has no save route")
      return route.run(new URLSearchParams(), body)
    },
  })
  tuningApi.strict(false)

  /**
   * An Origin from another site. An absent one passes on purpose: the fake stands in for the
   * browser plus hq, and a browser adds the Origin of a same-origin POST itself (the client never
   * sets it). Real hq refuses a session write with no Origin at all.
   */
  const foreignOrigin = (headers: Headers) => {
    const origin = headers.get("origin")
    return origin !== null && origin !== TRUSTED_ORIGIN
  }

  function auth(path: string, method: string, headers: Headers, rawBody: string): Response {
    if (path === "/api/auth/get-session" && method === "GET") {
      if (state.caller === "signed-out") return json(200, null)
      return json(200, { session: sessionRow(state.user), user: authUser(state.user) })
    }
    if (
      method !== "POST" ||
      (path !== "/api/auth/sign-in/email" && path !== "/api/auth/sign-out")
    ) {
      return appError(404, "NOT_FOUND", "Not found")
    }
    if (foreignOrigin(headers))
      return json(403, { code: "INVALID_ORIGIN", message: "Invalid origin" })
    // A string body sent with no content-type gets text/plain from the Request itself (as in a
    // browser), so a sign-out that forgets the header is 415, like hq's.
    const contentType =
      headers.get("content-type") ?? (rawBody === "" ? null : "text/plain;charset=UTF-8")
    if (contentType !== null && !contentType.includes("application/json")) {
      const allowed =
        path === "/api/auth/sign-out"
          ? "application/json"
          : "application/x-www-form-urlencoded, application/json"
      return json(415, {
        message: `Content-Type "${contentType}" is not allowed. Allowed types: ${allowed}`,
        code: "UNSUPPORTED_MEDIA_TYPE",
      })
    }
    const body = parseJson(rawBody)
    if (rawBody !== "" && body === undefined) {
      return json(400, { message: "Invalid JSON in request body", code: "BAD_REQUEST" })
    }
    if (path === "/api/auth/sign-out") {
      state.caller = "signed-out"
      return json(200, { success: true }, { "set-cookie": "session=; Max-Age=0; Path=/" })
    }
    state.signIns += 1
    if (state.signIns > SIGN_IN_LIMIT) {
      return json(
        429,
        { message: "Too many requests. Please try again later." },
        { "x-retry-after": "60" },
      )
    }
    const ok = isRecord(body) && body.email === state.user.email && body.password === state.password
    if (!ok)
      return json(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" })
    state.caller = state.signInAs
    return json(
      200,
      { redirect: false, token: "fake-token", user: authUser(state.user) },
      { "set-cookie": "session=fake; Path=/; HttpOnly" },
    )
  }

  function listProposals(search: URLSearchParams): Response {
    const status = search.get("status")
    const limit = Number(search.get("limit") ?? 50)
    const offset = Number(atob(search.get("cursor") ?? btoa("0")))
    const all = state.proposals
      .filter((p) => status === null || p.status === status)
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const proposals = all.slice(offset, offset + limit)
    const next = offset + limit
    return json(200, { proposals, nextCursor: next < all.length ? btoa(String(next)) : null })
  }

  function decide(proposalId: string, body: Record<string, unknown>): Response {
    // Input is parsed before the handler looks anything up (decide_proposal's zod input).
    const note = body.note
    const noteOk = note === undefined || (typeof note === "string" && note.trim().length <= 2000)
    if ((body.decision !== "approve" && body.decision !== "reject") || !noteOk) {
      return appError(400, "BAD_REQUEST", "Invalid input")
    }
    const proposal = state.proposals.find((p) => p.id === proposalId)
    if (!proposal) return appError(404, "NOT_FOUND", "Proposal not found")
    if (proposal.status !== "pending") {
      return appError(
        409,
        "CONFLICT",
        `The proposal was already ${proposal.status}`,
        "A decided proposal is final. Propose again to change the entry.",
      )
    }
    const approve = body.decision === "approve"
    // As hq's decide_proposal: a spec is approved only when its body parses strictly.
    if (approve && proposal.kind === "spec") {
      const parsed = parseSpecBody(proposal.body)
      if (!parsed.ok) {
        return appError(
          400,
          "BAD_REQUEST",
          parsed.reason,
          "A spec body is the fields of a spec and the text they render to, nothing else.",
        )
      }
    }
    // The count get_factory_status reports follows the pending proposals.
    state.factoryStatus = {
      ...state.factoryStatus,
      pendingProposals: Math.max(0, state.factoryStatus.pendingProposals - 1),
    }
    proposal.status = approve ? "approved" : "rejected"
    proposal.decidedBy = state.user.id
    proposal.decidedAt = DECIDED_AT
    proposal.decisionNote = typeof body.note === "string" ? body.note : null
    if (!approve) return json(200, { status: "rejected" })
    const version = (proposal.baseVersion ?? 0) + 1
    proposal.entryId ??= `entry-${proposal.id}`
    return json(200, { status: "approved", entryId: proposal.entryId, version })
  }

  /** get_digest's input: an ISO `since` that is not after the digest's own `until`. */
  function digestReply(search: URLSearchParams): Response {
    const since = search.get("since")
    if (since !== null) {
      // The validator hq's get_digest input uses, so the fake can never be looser than hq.
      if (!z.string().datetime({ offset: true }).safeParse(since).success) {
        return appError(400, "BAD_REQUEST", "Invalid input")
      }
      const time = Date.parse(since)
      if (time > Date.parse(state.digest.until)) {
        return appError(400, "BAD_REQUEST", "since is in the future")
      }
    }
    const parsed = digestStrict.safeParse(state.digest)
    if (!parsed.success) {
      const error = new FakeHqError(`digest is not what hq returns: ${parsed.error.message}`)
      fakeViolations.push(error)
      throw error
    }
    return json(200, parsed.data)
  }

  function v1(
    path: string,
    method: string,
    search: URLSearchParams,
    headers: Headers,
    bodyText: string,
  ): Response {
    const decision = /^\/v1\/proposals\/([^/]+)\/decision$/.exec(path)
    const reads: Record<string, () => Response> = {
      "/v1/status": () => json(200, { ok: true, version: "0.0.0" }),
      "/v1/proposals": () => listProposals(search),
      "/v1/factory/status": () => json(200, strictFactoryStatus(true)),
      "/v1/digest": () => digestReply(search),
      "/v1/policy": () => json(200, state.policy),
      "/v1/sdlc": () => sdlcReply(search),
    }
    const read = method === "GET" ? reads[path] : undefined
    const isDecision = method === "POST" && decision !== null
    const autonomyRoute = autonomyApi.match(method, path)
    const intentRoute = autonomyRoute ? null : intentApi.match(method, path)
    const designRoute = autonomyRoute || intentRoute ? null : designsApi.match(method, path)
    const tuningRoute =
      autonomyRoute || intentRoute || designRoute ? null : tuningApi.match(method, path)
    const workRoute =
      autonomyRoute || intentRoute || designRoute || tuningRoute ? null : work.match(method, path)
    // An unknown path or method is a 404 before anything asks who is calling.
    if (
      !read &&
      !isDecision &&
      !workRoute &&
      !autonomyRoute &&
      !intentRoute &&
      !designRoute &&
      !tuningRoute
    ) {
      // run_tuner and run_experiment_sweep are the agent's: the app has no client method for them.
      if (isUnroutedTuningPath(method, path)) {
        fakeViolations.push(
          new FakeHqError(
            `the app called ${method} ${path}, a tuning path the fake has no route for`,
          ),
        )
      }
      // The intent and design operations the app has no client method for (get_goal, update_goal,
      // edit_spec, the agent's refinement and design operations): calling one is a bug in the app.
      if (isUnroutedIntentPath(method, path) || isUnroutedDesignPath(method, path)) {
        fakeViolations.push(
          new FakeHqError(
            `the app called ${method} ${path}, an intent or design path the fake has no route for`,
          ),
        )
      }
      // The agent's own autonomy and readiness operations (check_attempt_start,
      // record_readiness_result) have no client method: calling one is a bug in the app too.
      if (isAutonomyPath(path)) {
        fakeViolations.push(
          new FakeHqError(
            `the app called ${method} ${path}, an autonomy or readiness path the fake has no route for`,
          ),
        )
      }
      // The app has no business calling a work path hq (or this fake) has no route for: a screen
      // that does is a bug, so it is recorded (test/setup.ts fails the test).
      if (isWorkPath(path)) {
        fakeViolations.push(
          new FakeHqError(
            `the app called ${method} ${path}, a work path the fake has no route for`,
          ),
        )
      }
      return appError(404, "NOT_FOUND", "Not found")
    }

    if (state.caller === "signed-out") {
      return appError(401, "UNAUTHORIZED", "Send an API key or OAuth access token")
    }
    // hq rejects a non-founder in authenticate, before the origin check and the body.
    if (state.caller === "non-founder") {
      return appError(
        403,
        "FORBIDDEN",
        "This brain is for the organization's founders",
        "Your account is not on this org's founder list.",
      )
    }
    if (method !== "GET" && foreignOrigin(headers)) {
      return appError(
        403,
        "FORBIDDEN",
        "A signed-in write must come from a trusted origin",
        "Agents and scripts authenticate with an API key or OAuth access token.",
      )
    }
    let body: unknown = {}
    if (method !== "GET") {
      body = bodyText.trim() === "" ? {} : parseJson(bodyText)
      if (body === undefined) return appError(400, "BAD_REQUEST", "Body must be JSON")
      if (!isRecord(body)) return appError(400, "BAD_REQUEST", "Body must be a JSON object")
    }
    if (autonomyRoute) return autonomyRoute.run(search, body as Record<string, unknown>)
    if (intentRoute) return intentRoute.run(search, body as Record<string, unknown>)
    if (designRoute) return designRoute.run(search, body as Record<string, unknown>)
    if (tuningRoute) return tuningRoute.run(search, body as Record<string, unknown>)
    if (workRoute) return workRoute.run(search, body as Record<string, unknown>)
    if (read) return read()
    return decide(decodeURIComponent(decision?.[1] ?? ""), body as Record<string, unknown>)
  }

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(urlOf(input), TRUSTED_ORIGIN)
    const method = (init?.method ?? "GET").toUpperCase()
    const headers = new Headers(init?.headers)
    const bodyText = typeof init?.body === "string" ? init.body : ""
    sent.push({
      method,
      path: url.pathname,
      search: url.search,
      body: bodyText === "" ? undefined : parseJson(bodyText),
      credentials: init?.credentials ?? "same-origin",
    })

    if (state.caller === "refused")
      return new Response('{"error":"service unavailable"}', {
        status: 503,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      })
    if (state.nextError) {
      const { status, body } = state.nextError
      state.nextError = null
      return json(status, body)
    }
    if (url.pathname.startsWith("/api/auth/")) {
      return auth(url.pathname, method, headers, bodyText)
    }
    return v1(url.pathname, method, url.searchParams, headers, bodyText)
  }

  return { fetch: fakeFetch as typeof fetch, state, sent }
}
