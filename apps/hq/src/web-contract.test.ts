// The fake of hq the component tests use (web/src/test/fake-hq.ts) must be as strict as hq: each
// case below runs against the REAL app and against the fake, and both replies are parsed with the
// same zod schemas the client uses and compared on status, error code and the keys of the body.
import { eq, sql } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"

import { seedAutonomy } from "../scripts/seed-autonomy.mjs"
import { seedIntent } from "../scripts/seed-intent.mjs"
import { seedWork } from "../scripts/seed-work.mjs"
import { createHqClient, type HqClient } from "../web/src/api/client"
import { errorFromReply, type HqError, type HqErrorKind } from "../web/src/api/errors"
import {
  attemptViewSchema,
  authErrorSchema,
  autonomyPolicySchema,
  createdWorkItemSchema,
  decisionSchema,
  designDetailSchema,
  designSummarySchema,
  designVersionDetailSchema,
  digestSchema,
  errorEnvelopeSchema,
  factoryStatusSchema,
  goalViewSchema,
  mergeApprovalReplySchema,
  policySchema,
  proposalsPageSchema,
  questionViewSchema,
  refusedBodySchema,
  retryReplySchema,
  revertReplySchema,
  savedPolicyReplySchema,
  createdExperimentSchema,
  experimentDecisionReplySchema,
  PROPOSAL_DECIDED_STATUSES,
  PROPOSAL_KINDS,
  PROPOSAL_SOURCES,
  WINDOW_KINDS,
  proposalDecisionReplySchema,
  replayReportSchema,
  replayRowSchema,
  sdlcViewSchema as sdlcViewSchemaWeb,
  tuningViewSchema,
  sessionReplySchema,
  specDetailSchema,
  stateReplySchema,
  statusSchema,
  stoppedReplySchema,
  workBoardSchema,
  workItemDetailSchema,
  workItemsPageSchema,
} from "../web/src/api/schemas"
import {
  attestedStrict,
  auditStrict,
  autonomyPolicyStrict,
  changesStrict,
  mergeVerdictStrict,
  pauseStrict,
  probeRequestedStrict,
  readinessStrict,
  resumeStrict,
  savedStrict,
  setupStrict,
  validationStrict,
} from "../web/src/test/fake-autonomy"
import {
  acceptedStrict,
  commentedStrict,
  createdDesignStrict,
  designStrict,
  designsStrict,
  designVersionStrict,
  resolvedStrict,
} from "../web/src/test/fake-designs"
import {
  createdGoalStrict,
  createdSpecStrict,
  goalsStrict,
  itemsStrict,
  refinementStrict,
  specStrict,
  valueStrict,
} from "../web/src/test/fake-intent"
import { sdlcStrict } from "../web/src/test/fake-sdlc"
import {
  createdExperimentStrict,
  experimentDecisionStrict,
  proposalDecisionStrict,
  replayStrict as replayReportStrict,
  tuningStrict,
  tuningWaitingOf,
} from "../web/src/test/fake-tuning"
import {
  createFakeHq,
  digestStrict,
  type FakeHq,
  FakeHqError,
  type FakeHqState,
  fakeViolations,
} from "../web/src/test/fake-hq"
import {
  autonomyPolicyFixture,
  designFilesFixture,
  designsFixture,
  digestFixture,
  digestPipelineFixture,
  emptyDigestPipeline,
  emptyTuningFixture,
  factoryStatusFixture,
  goalsFixture,
  needsYouFixture,
  policyFixture,
  proposalFixture,
  readinessFixture,
  SDLC_GOAL,
  sdlcByRangeFixture,
  sdlcFixture,
  specsFixture,
  workBoardFixture,
  workItemsFixture,
} from "../web/src/test/fixtures"
import { createHqHarness } from "./app.test.helpers"
import { requestDesign, recordVersion } from "./data/designs"
import { createGoal } from "./data/goals"
import { insertPolicyVersion } from "./data/policy"
import { seedSdlcFixture } from "./data/sdlc.test.helpers"
import { resetWork, seedAttempt, seedItem } from "./data/work.test.helpers"
import { createProposal } from "./data/proposals"
import { maximalSpecFields, specBody } from "./data/spec-guard.test.helpers"
import { createSpec } from "./data/specs"
import {
  entries,
  entryVersions,
  EXPERIMENT_WINDOW_KINDS,
  proposals,
  runs,
  spend,
  TUNING_PROPOSAL_KINDS,
  TUNING_PROPOSAL_SOURCES,
  TUNING_PROPOSAL_STATUSES,
  tuningProposals,
} from "./db/schema"
import { sdlcFixture as metricsFixture } from "./metrics/fixture"
import { sdlcViewSchema } from "./operations/sdlc"
import { DEFAULT_POLICY } from "./policy/defaults"
import type { TuningChange } from "./tuning/types"
import { createLazyHq } from "./lazy-hq"

const BASE = "http://localhost:3100"
const PASSWORD = "correct-horse-battery" // gitleaks:allow
type Caller = FakeHqState["caller"]

/** What a browser does to an hq request: the session cookie, and an Origin on a write. */
function harnessFetch(
  app: { request: (url: string, init?: RequestInit) => Response | Promise<Response> },
  cookie: string,
): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    if (cookie && !headers.has("cookie")) headers.set("cookie", cookie)
    if (!headers.has("origin")) headers.set("origin", BASE)
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    return app.request(url, { ...init, headers })
  }
}

interface Step {
  method: "GET" | "POST"
  path: (ctx: { proposalId: string }) => string
  /** A JSON body, or `null` to send none at all. */
  body?: unknown
  headers?: Record<string, string>
  /** The schema the client parses a 2xx reply with. */
  schema?: z.ZodType
  /** The status and error code both targets must answer. */
  status: number
  code: string | null
  /** The kind the client makes of the reply; real and fake must agree on it either way. */
  kind?: HqErrorKind
  /** Send no content-type header at all. */
  noContentType?: boolean
}

interface Scenario {
  name: string
  as: Caller
  steps: Step[]
}

const decide = (decision: "approve" | "reject", extra: Partial<Step> = {}): Step => ({
  method: "POST",
  path: ({ proposalId }) => `/v1/proposals/${proposalId}/decision`,
  body: { decision },
  schema: decisionSchema,
  status: 200,
  code: null,
  ...extra,
})

const scenarios: Scenario[] = [
  {
    name: "signed-out GET /v1/status",
    as: "signed-out",
    steps: [{ method: "GET", path: () => "/v1/status", status: 401, code: "UNAUTHORIZED" }],
  },
  {
    name: "non-founder GET /v1/status",
    as: "non-founder",
    steps: [{ method: "GET", path: () => "/v1/status", status: 403, code: "FORBIDDEN" }],
  },
  {
    name: "founder GET /v1/status",
    as: "founder",
    steps: [
      { method: "GET", path: () => "/v1/status", schema: statusSchema, status: 200, code: null },
    ],
  },
  {
    name: "founder list_proposals",
    as: "founder",
    steps: [
      {
        method: "GET",
        path: () => "/v1/proposals?status=pending",
        schema: proposalsPageSchema,
        status: 200,
        code: null,
      },
    ],
  },
  {
    name: "signed-out list_proposals",
    as: "signed-out",
    steps: [{ method: "GET", path: () => "/v1/proposals", status: 401, code: "UNAUTHORIZED" }],
  },
  {
    name: "non-founder list_proposals",
    as: "non-founder",
    steps: [{ method: "GET", path: () => "/v1/proposals", status: 403, code: "FORBIDDEN" }],
  },
  {
    name: "decide_proposal approve, then again",
    as: "founder",
    steps: [
      decide("approve"),
      decide("approve", { status: 409, code: "CONFLICT", schema: undefined }),
    ],
  },
  { name: "decide_proposal reject", as: "founder", steps: [decide("reject")] },
  {
    name: "decide_proposal on an unknown proposal",
    as: "founder",
    steps: [
      decide("approve", {
        path: () => "/v1/proposals/does-not-exist/decision",
        status: 404,
        code: "NOT_FOUND",
        schema: undefined,
      }),
    ],
  },
  {
    name: "decide_proposal as a non-founder",
    as: "non-founder",
    steps: [decide("approve", { status: 403, code: "FORBIDDEN", schema: undefined })],
  },
  {
    name: "decide_proposal signed out",
    as: "signed-out",
    steps: [decide("approve", { status: 401, code: "UNAUTHORIZED", schema: undefined })],
  },
  {
    name: "a write with a foreign Origin",
    as: "founder",
    steps: [
      decide("approve", {
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        schema: undefined,
      }),
    ],
  },
  {
    name: "a write whose body is not JSON",
    as: "founder",
    steps: [
      decide("approve", { body: "not json", status: 400, code: "BAD_REQUEST", schema: undefined }),
    ],
  },
  {
    name: "a non-founder write with a foreign Origin is the founder 403, not the origin one",
    as: "non-founder",
    steps: [
      decide("approve", {
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        kind: "forbidden",
        schema: undefined,
      }),
    ],
  },
  {
    name: "a non-founder write with a body that is not JSON is 403 before the body is read",
    as: "non-founder",
    steps: [
      decide("approve", {
        body: "not json",
        status: 403,
        code: "FORBIDDEN",
        kind: "forbidden",
        schema: undefined,
      }),
    ],
  },
  {
    name: "a founder write with a foreign Origin is untrusted-origin",
    as: "founder",
    steps: [
      decide("approve", {
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        kind: "untrusted-origin",
        schema: undefined,
      }),
    ],
  },
  {
    name: "decide_proposal with no decision is 400",
    as: "founder",
    steps: [decide("approve", { body: {}, status: 400, code: "BAD_REQUEST", schema: undefined })],
  },
  {
    name: "decide_proposal with an unknown decision is 400, before the proposal is looked up",
    as: "founder",
    steps: [
      decide("approve", {
        body: { decision: "maybe" },
        status: 400,
        code: "BAD_REQUEST",
        schema: undefined,
      }),
      decide("approve", {
        path: () => "/v1/proposals/does-not-exist/decision",
        body: { decision: "approved" },
        status: 400,
        code: "BAD_REQUEST",
        schema: undefined,
      }),
      decide("approve", {
        body: { decision: "approve", note: "x".repeat(2001) },
        status: 400,
        code: "BAD_REQUEST",
        schema: undefined,
      }),
      decide("approve", {
        body: { decision: "approve", note: 5 },
        status: 400,
        code: "BAD_REQUEST",
        schema: undefined,
      }),
      // none of the above decided it
      decide("reject"),
    ],
  },
  {
    name: "an unknown path",
    as: "founder",
    steps: [{ method: "GET", path: () => "/v1/nope", status: 404, code: "NOT_FOUND" }],
  },
  {
    name: "get-session with no cookie is 200 null",
    as: "signed-out",
    steps: [
      {
        method: "GET",
        path: () => "/api/auth/get-session",
        schema: sessionReplySchema,
        status: 200,
        code: null,
      },
    ],
  },
  {
    name: "get-session as a founder",
    as: "founder",
    steps: [
      {
        method: "GET",
        path: () => "/api/auth/get-session",
        schema: sessionReplySchema,
        status: 200,
        code: null,
      },
    ],
  },
  {
    name: "sign-out needs JSON",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: () => "/api/auth/sign-out",
        body: "x",
        headers: { "content-type": "text/plain" },
        status: 415,
        code: "UNSUPPORTED_MEDIA_TYPE",
      },
    ],
  },
  {
    name: "sign-out with no content-type",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: () => "/api/auth/sign-out",
        body: "{}",
        noContentType: true,
        status: 415,
        code: "UNSUPPORTED_MEDIA_TYPE",
      },
    ],
  },
  {
    name: "sign-out with a body that is not JSON",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: () => "/api/auth/sign-out",
        body: "x",
        status: 400,
        code: "BAD_REQUEST",
      },
    ],
  },
  {
    name: "sign-out from a foreign Origin is INVALID_ORIGIN",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: () => "/api/auth/sign-out",
        body: {},
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "INVALID_ORIGIN",
      },
    ],
  },
  {
    name: "sign-out signs out",
    as: "founder",
    steps: [
      { method: "POST", path: () => "/api/auth/sign-out", body: {}, status: 200, code: null },
    ],
  },
  {
    name: "sign-in with a wrong password",
    as: "signed-out",
    steps: [
      {
        method: "POST",
        path: () => "/api/auth/sign-in/email",
        body: { email: "founder@example.com", password: "wrong-password-here" },
        status: 401,
        code: "INVALID_EMAIL_OR_PASSWORD",
      },
    ],
  },
  {
    name: "sign-in with the right password",
    as: "signed-out",
    steps: [
      {
        method: "POST",
        path: () => "/api/auth/sign-in/email",
        body: { email: "founder@example.com", password: PASSWORD },
        status: 200,
        code: null,
      },
    ],
  },
]

/** The status, error code and body keys of a reply: what the contract compares. */
async function observe(res: Response) {
  const text = await res.text()
  let body: unknown = null
  // `undefined`, not null, is what errorFromReply reads as "not JSON".
  let json: unknown
  try {
    body = JSON.parse(text)
    json = body
  } catch {
    body = null
  }
  return { status: res.status, body, json, text, headers: res.headers }
}

function errorCodeOf(body: unknown): string | null {
  const envelope = errorEnvelopeSchema.safeParse(body)
  if (envelope.success) return envelope.data.error.code
  const auth = authErrorSchema.safeParse(body)
  return auth.success ? (auth.data.code ?? null) : null
}

/** Every object key path of a JSON value, arrays flattened; null and scalars end a path. */
function keyPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`))
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => [
    `${prefix}.${key}`,
    ...keyPaths(child, `${prefix}.${key}`),
  ])
}
const keySet = (value: unknown) => [...new Set(keyPaths(value))].sort()

interface Run {
  statuses: number[]
  codes: (string | null)[]
  kinds: (HqErrorKind | null)[]
  keys: string[][]
  parsed: boolean[]
}

async function runSteps(steps: Step[], send: typeof fetch, proposalId: string): Promise<Run> {
  const run: Run = { statuses: [], codes: [], kinds: [], keys: [], parsed: [] }
  for (const step of steps) {
    const init: RequestInit = { method: step.method, headers: { ...step.headers } }
    if (step.method === "POST" && step.body !== null) {
      const headers = init.headers as Record<string, string>
      if (!step.noContentType) headers["content-type"] ??= "application/json"
      init.body = typeof step.body === "string" ? step.body : JSON.stringify(step.body ?? {})
    }
    const seen = await observe(await send(`${BASE}${step.path({ proposalId })}`, init))
    run.statuses.push(seen.status)
    run.codes.push(errorCodeOf(seen.body))
    run.kinds.push(
      seen.status >= 400 ? errorFromReply(seen.status, seen.headers, seen.json).kind : null,
    )
    run.keys.push(keySet(seen.body))
    run.parsed.push(
      seen.status === 200 && step.schema ? step.schema.safeParse(seen.body).success : true,
    )
  }
  return run
}

describe("the fake of hq is as strict as hq", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    cookies.refused = ""
  })
  afterAll(async () => {
    await hq.close()
  })

  /** A session of its own, so a sign-out in one case does not end the next case's. */
  async function freshCookie(email: string): Promise<string> {
    const res = await hq.app.request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    })
    expect(res.status).toBe(200)
    return res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0] ?? "")
      .filter((c) => !c.endsWith("="))
      .join("; ")
  }

  async function realProposal(): Promise<string> {
    const made = await hq.call({ cookie: cookies.founder }, "POST", "/v1/proposals", {
      kind: "fact",
      slug: `pricing-${Math.random().toString(36).slice(2, 8)}`,
      title: "Pricing",
      body: { text: "Free, then $20 per seat." },
      reason: "Stated in the founders call",
    })
    expect(made.status).toBe(200)
    return made.body.proposalId
  }

  it.each(scenarios)("$name", async ({ as, steps }) => {
    const proposalId = await realProposal()
    const cookie =
      as === "founder" || as === "non-founder"
        ? await freshCookie(as === "founder" ? "founder@example.com" : "someone@example.com")
        : ""
    const real = await runSteps(steps, harnessFetch(hq.app, cookie), proposalId)

    const fake = createFakeHq({ caller: as, proposals: [proposalFixture({ id: "proposal-1" })] })
    const faked = await runSteps(steps, fake.fetch, "proposal-1")

    const expected = {
      statuses: steps.map((s) => s.status),
      codes: steps.map((s) => s.code),
    }
    expect({ statuses: real.statuses, codes: real.codes }).toEqual(expected)
    expect({ statuses: faked.statuses, codes: faked.codes }).toEqual(expected)
    expect(real.parsed.every(Boolean)).toBe(true)
    expect(faked.parsed.every(Boolean)).toBe(true)
    expect(faked.keys).toEqual(real.keys)
    // The client tells a trusted-origin 403 from a founder 403 by message alone: compare kinds.
    expect(faked.kinds).toEqual(real.kinds)
    steps.forEach((step, i) => {
      if (step.kind) expect(real.kinds[i]).toBe(step.kind)
    })
  })

  it("web-contract: a spec proposal parses with the real app and with createFakeHq", async () => {
    const body = specBody(maximalSpecFields)
    // The agent's path (propose_entry) refuses a spec: the proposal is made the way Task 6 will.
    const made = await createProposal(hq.db, {
      kind: "spec",
      slug: "contract-spec",
      title: "A spec",
      body,
      reason: "refined",
      proposer: { type: "agent", id: "key_1" },
      now: new Date("2026-11-17T12:00:00Z"),
    })
    const cookie = await freshCookie("founder@example.com")
    const real = await harnessFetch(hq.app, cookie)(`${BASE}/v1/proposals?status=pending`)
    expect(real.status).toBe(200)
    const realPage = proposalsPageSchema.parse(await real.json())
    expect(realPage.proposals.find((p) => p.id === made.id)).toMatchObject({
      kind: "spec",
      body: { text: body.text },
    })

    fakeViolations.length = 0
    const fake = createFakeHq({
      caller: "founder",
      proposals: [proposalFixture({ id: "spec-1", kind: "spec", slug: "contract-spec", body })],
    })
    const faked = await fake.fetch(`${BASE}/v1/proposals?status=pending`)
    expect(faked.status).toBe(200)
    const fakedPage = proposalsPageSchema.parse(await faked.json())
    expect(fakedPage.proposals[0]).toMatchObject({ kind: "spec" })
    expect(fakeViolations).toEqual([])
  })

  it("approving a malformed spec proposal is 400 BAD_REQUEST in both, and the proposal stays pending", async () => {
    const id = crypto.randomUUID()
    const bad = { ...specBody(), text: "Edited by hand." }
    await hq.db.insert(proposals).values({
      id,
      entryId: null,
      kind: "spec",
      slug: `bad-${id.slice(0, 8)}`,
      baseVersion: null,
      title: "Bad spec",
      body: bad,
      reason: "seeded",
      status: "pending",
      proposedByType: "agent",
      proposedById: "key_1",
      runId: null,
      createdAt: new Date("2026-11-17T12:00:00Z"),
    })
    const steps = [decide("approve", { status: 400, code: "BAD_REQUEST", schema: undefined })]
    const cookie = await freshCookie("founder@example.com")
    const real = await runSteps(steps, harnessFetch(hq.app, cookie), id)
    fakeViolations.length = 0
    const fake = createFakeHq({
      caller: "founder",
      proposals: [proposalFixture({ id: "spec-bad", kind: "spec", body: bad })],
    })
    const faked = await runSteps(steps, fake.fetch, "spec-bad")
    expect({ statuses: faked.statuses, codes: faked.codes }).toEqual({
      statuses: real.statuses,
      codes: real.codes,
    })
    expect(real.statuses).toEqual([400])
    expect(real.codes).toEqual(["BAD_REQUEST"])
    expect(real.parsed.every(Boolean)).toBe(true)
    expect(faked.parsed.every(Boolean)).toBe(true)
    expect(faked.keys).toEqual(real.keys)
    expect(faked.kinds).toEqual(real.kinds)
    // The refusal's words are the founder's to read: message and hint match, not only the code.
    const words = async (send: typeof fetch, proposalId: string) => {
      const res = await send(`${BASE}/v1/proposals/${proposalId}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      })
      expect(res.status).toBe(400)
      const { error } = (await res.json()) as { error: { message: string; hint?: string } }
      return { message: error.message, hint: error.hint }
    }
    const realWords = await words(harnessFetch(hq.app, cookie), id)
    const fakeWords = await words(fake.fetch, "spec-bad")
    expect(realWords.message.length).toBeGreaterThan(0)
    expect(fakeWords).toEqual(realWords)
    const pending = await hq.db.select().from(proposals).where(sql`id = ${id}`)
    expect(pending[0]?.status).toBe("pending")
    expect(fake.state.proposals[0]?.status).toBe("pending")
  })

  it("a refused boot is 503 with a string error on every path, in the real lazy hq and the fake", async () => {
    const refusedApp = createLazyHq(
      async () => {
        throw new Error("boom")
      },
      { error: () => {} },
    )
    const fake = createFakeHq({ caller: "refused" })
    for (const path of ["/v1/status", "/api/auth/get-session", "/v1/proposals", "/v1/digest"]) {
      for (const send of [harnessFetch(refusedApp, ""), fake.fetch]) {
        const seen = await observe(await send(`${BASE}${path}`))
        expect(seen.status).toBe(503)
        expect(refusedBodySchema.safeParse(seen.body).success).toBe(true)
        expect(seen.text).toBe('{"error":"service unavailable"}')
        expect(errorCodeOf(seen.body)).toBeNull()
      }
    }
  })

  describe("the client reads both the same way", () => {
    const kindOf = async (call: Promise<unknown>): Promise<HqErrorKind | "ok"> =>
      call.then(
        () => "ok" as const,
        (error: { kind: HqErrorKind }) => error.kind,
      )

    async function clients(
      as: Caller,
    ): Promise<{ real: HqClient; fake: HqClient; fakeHq: FakeHq }> {
      const fakeHq = createFakeHq({
        caller: as,
        proposals: [proposalFixture({ id: "proposal-1" })],
      })
      return {
        real: createHqClient({ baseUrl: BASE, fetch: harnessFetch(hq.app, cookies[as]) }),
        fake: createHqClient({ baseUrl: BASE, fetch: fakeHq.fetch }),
        fakeHq,
      }
    }

    it("maps 401, 403 and 409 to the same kinds", async () => {
      const out = await clients("signed-out")
      expect(await kindOf(out.real.status())).toBe("unauthorized")
      expect(await kindOf(out.fake.status())).toBe("unauthorized")
      const non = await clients("non-founder")
      expect(await kindOf(non.real.status())).toBe("forbidden")
      expect(await kindOf(non.fake.status())).toBe("forbidden")

      const founder = await clients("founder")
      const proposalId = await realProposal()
      expect(await kindOf(founder.real.decideProposal({ proposalId, decision: "reject" }))).toBe(
        "ok",
      )
      expect(await kindOf(founder.real.decideProposal({ proposalId, decision: "reject" }))).toBe(
        "conflict",
      )
      expect(
        await kindOf(founder.fake.decideProposal({ proposalId: "proposal-1", decision: "reject" })),
      ).toBe("ok")
      expect(
        await kindOf(founder.fake.decideProposal({ proposalId: "proposal-1", decision: "reject" })),
      ).toBe("conflict")
    })

    it("a foreign Origin on a write is untrusted-origin, session() is null signed out", async () => {
      const foreign = harnessFetch(hq.app, cookies.founder)
      const send: typeof fetch = (input, init) =>
        foreign(input, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            origin: "https://evil.example",
          },
        })
      const real = createHqClient({ baseUrl: BASE, fetch: send })
      expect(await kindOf(real.decideProposal({ proposalId: "x", decision: "approve" }))).toBe(
        "untrusted-origin",
      )
      expect(await kindOf(real.signOut())).toBe("untrusted-origin")

      const out = await clients("signed-out")
      expect(await out.real.session()).toBeNull()
      expect(await out.fake.session()).toBeNull()
      const founder = await clients("founder")
      expect((await founder.real.session())?.email).toBe("founder@example.com")
      expect((await founder.fake.session())?.email).toBe(founder.fakeHq.state.user.email)
    })
  })
})

// hq's sign-in limiter is off in the harness (`rateLimit: false`), so these are the fake's own
// behaviours, pinned from a probe of the deployed hq: 5 sign-ins a minute, successes counted.
describe("the fake's sign-in rate limit (probed, not contract-tested)", () => {
  it("answers 429 with x-retry-after 60 and better-auth's body on the sixth sign-in", async () => {
    const fake = createFakeHq({ caller: "signed-out" })
    const signIn = () =>
      fake.fetch(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: fake.state.user.email, password: fake.state.password }),
      })
    for (let i = 0; i < 5; i++) expect((await signIn()).status).toBe(200)
    const limited = await signIn()
    expect(limited.status).toBe(429)
    expect(limited.headers.get("x-retry-after")).toBe("60")
    expect(await limited.json()).toEqual({ message: "Too many requests. Please try again later." })
  })
})

describe("get_policy: the fake answers as real hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
  })
  afterAll(async () => {
    await hq.close()
  })

  const policyStep = (status: number, code: string | null): Step => ({
    method: "GET",
    path: () => "/v1/policy",
    schema: status === 200 ? policySchema : undefined,
    status,
    code,
  })
  const policyCases: { as: Caller; status: number; code: string | null }[] = [
    { as: "founder", status: 200, code: null },
    { as: "non-founder", status: 403, code: "FORBIDDEN" },
    { as: "signed-out", status: 401, code: "UNAUTHORIZED" },
  ]

  it.each(policyCases)("$as GET /v1/policy is $status", async ({ as, status, code }) => {
    const real = await runSteps([policyStep(status, code)], harnessFetch(hq.app, cookies[as]), "")
    const fake = await runSteps([policyStep(status, code)], createFakeHq({ caller: as }).fetch, "")
    expect({ statuses: real.statuses, codes: real.codes }).toEqual({
      statuses: [status],
      codes: [code],
    })
    expect({ statuses: fake.statuses, codes: fake.codes }).toEqual({
      statuses: [status],
      codes: [code],
    })
    expect(real.parsed.every(Boolean)).toBe(true)
    expect(fake.parsed.every(Boolean)).toBe(true)
    expect(fake.keys).toEqual(real.keys)
    expect(fake.kinds).toEqual(real.kinds)
  })

  it("the fake's policy VALUES equal what real hq replies, not only the keys", async () => {
    const realReply = await harnessFetch(hq.app, cookies.founder)(`${BASE}/v1/policy`)
    const fakeReply = await createFakeHq().fetch(`${BASE}/v1/policy`)
    expect([realReply.status, fakeReply.status]).toEqual([200, 200])
    const real = policySchema.parse(await realReply.json())
    const fake = policySchema.parse(await fakeReply.json())
    expect(fake).toEqual(real)
    // The fixture is the single source the screens' tests read: it equals the real reply too.
    expect(policyFixture()).toEqual(real)
  })

  it("the client reads getPolicy the same way, and it is read-only on the wire", async () => {
    const kindOf = async (call: Promise<unknown>): Promise<HqErrorKind | "ok"> =>
      call.then(
        () => "ok" as const,
        (error: { kind: HqErrorKind }) => error.kind,
      )
    const expected: Record<Caller, HqErrorKind | "ok"> = {
      founder: "ok",
      "non-founder": "forbidden",
      "signed-out": "unauthorized",
      refused: "refused",
    }
    for (const as of ["founder", "non-founder", "signed-out"] as const) {
      const fake = createFakeHq({ caller: as })
      const real = createHqClient({ baseUrl: BASE, fetch: harnessFetch(hq.app, cookies[as]) })
      const faked = createHqClient({ baseUrl: BASE, fetch: fake.fetch })
      expect(await kindOf(real.getPolicy()), as).toBe(expected[as])
      expect(await kindOf(faked.getPolicy()), as).toBe(expected[as])
      expect(fake.sent.every((s) => s.method === "GET")).toBe(true)
    }
    // Only GET is a route: a write to /v1/policy is a 404 in both.
    const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
    const real = await harnessFetch(hq.app, cookies.founder)(`${BASE}/v1/policy`, post)
    const fake = await createFakeHq().fetch(`${BASE}/v1/policy`, post)
    expect([real.status, fake.status]).toEqual([404, 404])
  })
})

// get_digest: the real operation over seeded rows and the fake over a fixture of the same shape,
// compared on status, error code, body keys and the client's error kind.
describe("the fake answers get_digest as hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  const get = (path: string, status: number, code: string | null, schema?: z.ZodType): Step => ({
    method: "GET",
    path: () => path,
    schema,
    status,
    code,
  })
  const digestScenarios: Scenario[] = [
    {
      name: "founder get_digest",
      as: "founder",
      steps: [get("/v1/digest", 200, null, digestSchema)],
    },
    {
      name: "founder get_digest with a since inside the window",
      as: "founder",
      steps: [get("/v1/digest?since=2026-11-17T06:00:00Z", 200, null, digestSchema)],
    },
    {
      name: "get_digest with a since that is not a time is 400",
      as: "founder",
      steps: [get("/v1/digest?since=yesterday", 400, "BAD_REQUEST")],
    },
    {
      name: "get_digest with a since at hour 24 is 400",
      as: "founder",
      steps: [get("/v1/digest?since=2026-11-16T24:00:00Z", 400, "BAD_REQUEST")],
    },
    {
      name: "get_digest with a since on an impossible day is 400",
      as: "founder",
      steps: [get("/v1/digest?since=2026-02-30T00:00:00Z", 400, "BAD_REQUEST")],
    },
    {
      name: "get_digest with a since in the future is 400",
      as: "founder",
      steps: [get("/v1/digest?since=2999-01-01T00:00:00Z", 400, "BAD_REQUEST")],
    },
    {
      name: "signed-out get_digest",
      as: "signed-out",
      steps: [get("/v1/digest", 401, "UNAUTHORIZED")],
    },
    {
      name: "non-founder get_digest",
      as: "non-founder",
      steps: [get("/v1/digest", 403, "FORBIDDEN")],
    },
  ]

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    // One finished run with spend and one pending proposal: every key digestFixture carries.
    await hq.db.insert(runs).values({
      id: "run-1",
      task: "Triage the inbox",
      trigger: "test",
      runner: "eve",
      startedAt: new Date("2026-11-17T08:00:00Z"),
      endedAt: new Date("2026-11-17T08:30:00Z"),
      outcome: "succeeded",
    })
    await hq.db.insert(spend).values({
      id: "spend-1",
      runId: "run-1",
      day: "2026-11-17",
      source: "eve",
      amountUsd: "0.4000",
      model: "haiku",
      estimated: false,
      createdAt: new Date("2026-11-17T08:10:00Z"),
    })
    await hq.db.insert(proposals).values({
      id: "proposal-1",
      kind: "fact",
      slug: "pricing",
      title: "Pricing",
      body: { text: "Free, then $20 per seat." },
      reason: "Stated in the founders call",
      status: "pending",
      proposedByType: "agent",
      proposedById: "agent-1",
      createdAt: new Date("2026-11-17T09:00:00Z"),
    })
  })
  afterAll(async () => {
    await hq.close()
  })

  it.each(digestScenarios)("$name", async ({ as, steps }) => {
    const real = await runSteps(steps, harnessFetch(hq.app, cookies[as]), "")
    const fake = createFakeHq({ caller: as })
    const faked = await runSteps(steps, fake.fetch, "")
    const expected = {
      statuses: steps.map((s) => s.status),
      codes: steps.map((s) => s.code),
    }
    expect({ statuses: real.statuses, codes: real.codes }).toEqual(expected)
    expect({ statuses: faked.statuses, codes: faked.codes }).toEqual(expected)
    expect(real.parsed.every(Boolean)).toBe(true)
    expect(faked.parsed.every(Boolean)).toBe(true)
    expect(faked.keys).toEqual(real.keys)
    expect(faked.kinds).toEqual(real.kinds)
  })

  it("the fake's whole-digest schema parses the real digest with a run, spend and a pending proposal", async () => {
    const res = await harnessFetch(hq.app, cookies.founder)(`${BASE}/v1/digest`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { events: unknown[]; decisions: unknown[]; spend: unknown }
    // the Phase 3 part is populated, so every nested key of it is checked, not only the empty lists
    expect(body.events.length).toBeGreaterThan(0)
    expect(body.decisions.length).toBeGreaterThan(0)
    expect(digestStrict.safeParse(body).success).toBe(true)
  })
})

// get_sdlc: the real operation over the metrics fixture's rows and the fake over `sdlcFixture`,
// compared on status, error code, body keys and the client's error kind, as the digest row above
// does; plus the exact top-level keys of the real reply, the fixture equal to the real body value
// for value, and the web client's schema holding both.
describe("the fake answers get_sdlc as hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  const fetchAs = (as: Caller, path: string) => harnessFetch(hq.app, cookies[as])(`${BASE}${path}`)
  let goalId = ""
  const get = (path: string, status: number, code: string | null, schema?: z.ZodType): Step => ({
    method: "GET",
    path: () => path,
    schema,
    status,
    code,
  })
  const sdlcScenarios: Scenario[] = [
    ...(["24h", "7d", "30d"] as const).map(
      (range): Scenario => ({
        name: `founder get_sdlc ${range}`,
        as: "founder",
        steps: [get(`/v1/sdlc?range=${range}`, 200, null, sdlcViewSchemaWeb)],
      }),
    ),
    ...["?range=1y", "", "?range=24H", "?range="].map(
      (q): Scenario => ({
        name: `get_sdlc with ${q === "" ? "no range" : q} is 400`,
        as: "founder",
        steps: [get(`/v1/sdlc${q}`, 400, "BAD_REQUEST")],
      }),
    ),
    {
      name: "signed-out get_sdlc",
      as: "signed-out",
      steps: [get("/v1/sdlc?range=7d", 401, "UNAUTHORIZED")],
    },
    {
      name: "non-founder get_sdlc",
      as: "non-founder",
      steps: [get("/v1/sdlc?range=7d", 403, "FORBIDDEN")],
    },
    {
      name: "a write to /v1/sdlc is a 404",
      as: "founder",
      steps: [{ ...get("/v1/sdlc", 404, "NOT_FOUND"), method: "POST", body: {} }],
    },
  ]

  beforeAll(async () => {
    hq = await createHqHarness({
      founderEmails: ["founder@example.com"],
      now: () => metricsFixture().now,
    })
    const founder = await hq.signUp("founder@example.com")
    cookies.founder = founder.cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    await seedSdlcFixture(hq.db)
    // One active goal, so GoalView's shape is compared too (its id is the real row's).
    goalId = (
      await createGoal(hq.db, {
        name: SDLC_GOAL.name,
        metric: {
          source: "founder",
          label: SDLC_GOAL.label,
          unit: SDLC_GOAL.unit,
          baseline: SDLC_GOAL.baseline,
          target: SDLC_GOAL.target,
        },
        state: "active",
        currentValue: SDLC_GOAL.current,
        founderId: founder.userId,
        now: metricsFixture().now,
      })
    ).goalId
  })
  afterAll(async () => {
    await hq.close()
  })

  it.each(sdlcScenarios)("$name", async ({ as, steps }) => {
    const real = await runSteps(steps, harnessFetch(hq.app, cookies[as]), "")
    const fake = createFakeHq({ caller: as })
    const faked = await runSteps(steps, fake.fetch, "")
    const expected = {
      statuses: steps.map((s) => s.status),
      codes: steps.map((s) => s.code),
    }
    expect({ statuses: real.statuses, codes: real.codes }).toEqual(expected)
    expect({ statuses: faked.statuses, codes: faked.codes }).toEqual(expected)
    expect(real.parsed.every(Boolean)).toBe(true)
    expect(faked.parsed.every(Boolean)).toBe(true)
    expect(faked.keys).toEqual(real.keys)
    expect(faked.kinds).toEqual(real.kinds)
  })

  it("the founder's reply has the SdlcView keys, 14 tiles in four groups and the strict schema", async () => {
    const res = await fetchAs("founder", "/v1/sdlc?range=30d")
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(
      [
        "deploy",
        "from",
        "generatedAt",
        "goals",
        "groups",
        "range",
        "roles",
        "series",
        "sources",
        "stages",
        "to",
      ].sort(),
    )
    const view = sdlcViewSchema.parse(body)
    expect(view.groups.map((g) => g.id)).toEqual([
      "instability",
      "throughput",
      "efficiency",
      "outcome",
    ])
    expect(view.groups.flatMap((g) => g.tiles)).toHaveLength(14)
    expect(view.sources.map((x) => x.source)).toHaveLength(5)
  })

  it.each(["24h", "7d", "30d"] as const)(
    "the web schema parses the real %s reply and sdlcFixture equals it, value for value",
    async (range) => {
      const res = await fetchAs("founder", `/v1/sdlc?range=${range}`)
      const body = await res.json()
      expect(sdlcViewSchemaWeb.safeParse(body).success).toBe(true)
      expect(sdlcStrict.safeParse(body).success).toBe(true)
      expect(sdlcFixture(range, goalId)).toEqual(body)
      expect(sdlcStrict.safeParse(sdlcFixture(range)).success).toBe(true)
      // the goal is in the body, so GoalView's own shape was compared too
      expect((body as { goals: unknown[] }).goals).toHaveLength(1)
    },
  )

  it("the fake refuses a fixture hq would never send: an extra key, a missing tile, a bad range", () => {
    const view = sdlcFixture("7d")
    for (const bad of [
      { ...view, extra: 1 },
      {
        ...view,
        groups: view.groups.map((g, i) => (i === 0 ? { ...g, tiles: g.tiles.slice(1) } : g)),
      },
      { ...view, range: "1y" },
    ]) {
      expect(() => createFakeHq({ sdlc: { ...sdlcByRangeFixture(), "7d": bad as never } })).toThrow(
        FakeHqError,
      )
    }
  })
})

// create_experiment and decide_experiment: the real half of the contract row. The web client, its
// schemas and the fake's answers are Task 14's; until then this pins what the fake must match: the
// callers' statuses and codes, the 400s of the caps, the keys of the reply and a decision's states.
describe("create_experiment and decide_experiment: the real answers the fake must match (Task 14 adds the fake)", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  const send = (as: Caller, path: string, body: unknown) =>
    harnessFetch(hq.app, cookies[as])(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  const draft = {
    title: "Fewer attempts a day",
    hypothesis: "A tighter daily cap loses no merged work",
    changes: [{ path: "attempts.perDay", after: 20 }],
    primaryMetric: "changeFailRate",
    guardrails: [{ id: "changeFailRate" }],
    window: { kind: "items", n: 15 },
  }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
  })
  afterAll(async () => {
    await hq.close()
  })

  it.each([
    ["signed-out", 401, "UNAUTHORIZED"],
    ["non-founder", 403, "FORBIDDEN"],
  ] as const)("%s create_experiment and decide_experiment are %i", async (as, status, code) => {
    for (const [path, body] of [
      ["/v1/experiments", draft],
      ["/v1/experiments/x/decision", { experimentId: "x", decision: "revert" }],
    ] as const) {
      const res = await send(as, path, body)
      expect(res.status, path).toBe(status)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code)
    }
  })

  it("a founder's start answers 200 with exactly the five keys, and the same path again is 409", async () => {
    const res = await send("founder", "/v1/experiments", draft)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(
      ["experimentId", "number", "policyVersion", "status", "widening"].sort(),
    )
    expect(body).toMatchObject({ number: 1, status: "running", policyVersion: 1, widening: false })
    const again = await send("founder", "/v1/experiments", draft)
    expect(again.status).toBe(409)
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe("CONFLICT")
    // a decision: keep from running is 409, an unknown id 404, a bad decision and a long note 400, revert 200
    const id = body.experimentId as string
    const decision = (b: object) => send("founder", `/v1/experiments/${id}/decision`, b)
    expect((await decision({ experimentId: id, decision: "keep" })).status).toBe(409)
    expect((await decision({ experimentId: id, decision: "maybe" })).status).toBe(400)
    expect(
      (await decision({ experimentId: id, decision: "revert", note: "n".repeat(301) })).status,
    ).toBe(400)
    const other = crypto.randomUUID()
    expect(
      (
        await send("founder", `/v1/experiments/${other}/decision`, {
          experimentId: other,
          decision: "revert",
        })
      ).status,
    ).toBe(404)
    const reverted = await decision({ experimentId: id, decision: "revert" })
    expect(reverted.status).toBe(200)
    expect(await reverted.json()).toEqual({ status: "reverted" })
  })

  it("a 121-character title and a 501-character hypothesis are 400 BAD_REQUEST for a founder, never 500", async () => {
    for (const over of [{ title: "t".repeat(121) }, { hypothesis: "h".repeat(501) }]) {
      const res = await send("founder", "/v1/experiments", { ...draft, ...over })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST")
    }
  })
})

// get_tuning, run_tuner and decide_tuning_proposal: the real half of the contract row. The web
// client, its schemas and the fake's answers are Task 14's; until then this pins what the fake must
// match: the callers' statuses and codes, the exact keys of every reply and a decision's states.
describe("get_tuning, run_tuner and decide_tuning_proposal: the real answers the fake must match (Task 14 adds the fake)", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  const send = (as: Caller, method: "GET" | "POST", path: string, body?: unknown) =>
    harnessFetch(hq.app, cookies[as])(`${BASE}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const errorCode = async (res: Response) =>
    ((await res.json()) as { error: { code: string } }).error.code
  const seedProposal = (id: string, kind: "experiment" | "promotion") =>
    hq.db.insert(tuningProposals).values({
      id,
      kind,
      status: "pending",
      source: kind === "promotion" ? "earned_autonomy" : "tuner",
      title: `Proposal ${id}`,
      evidence: "Some evidence",
      risk: "Some risk",
      changes:
        kind === "promotion"
          ? [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }]
          : [{ path: "attempts.perItem", before: 3, after: 2 }],
      signalClass: kind === "promotion" ? "github_issue" : null,
      dedupeKey: id,
      createdAt: new Date("2026-11-17T12:00:00Z"),
    })

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
  })
  afterAll(async () => {
    await hq.close()
  })

  it.each([
    ["signed-out", 401, "UNAUTHORIZED"],
    ["non-founder", 403, "FORBIDDEN"],
  ] as const)(
    "%s get_tuning, run_tuner and decide_tuning_proposal are %i",
    async (as, status, code) => {
      for (const [method, path, body] of [
        ["GET", "/v1/tuning", undefined],
        ["POST", "/v1/tuning/proposals/run", {}],
        ["POST", "/v1/tuning/proposals/x/decision", { proposalId: "x", decision: "decline" }],
      ] as const) {
        const res = await send(as, method, path, body)
        expect(res.status, path).toBe(status)
        expect(await errorCode(res), path).toBe(code)
      }
    },
  )

  it("a founder's get_tuning is 200 with exactly the seven keys, and an empty hq reads as empty lists", async () => {
    const res = await send("founder", "GET", "/v1/tuning")
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(
      [
        "changeLog",
        "experimentPaths",
        "experiments",
        "guardrails",
        "ladder",
        "now",
        "proposals",
      ].sort(),
    )
    expect(body).toMatchObject({
      experiments: [],
      proposals: [],
      changeLog: [],
      experimentPaths: ["attempts.perItem", "attempts.perDay"],
    })
    const ladder = body.ladder as Record<string, unknown>[]
    expect(ladder.map((e) => e.cls)).toEqual(["github_issue", "ci_failure", "sentry", "posthog"])
    expect(Object.keys(ladder[0] ?? {}).sort()).toEqual(
      [
        "anchorItemId",
        "blockedBy",
        "cls",
        "connected",
        "counted",
        "demotionDue",
        "eligible",
        "enforced",
        "label",
        "level",
        "nextLevel",
        "progress",
        "rule",
      ].sort(),
    )
    expect(Object.keys(body.guardrails as object).sort()).toEqual(
      [
        "attemptsPerFix",
        "changeFailRate",
        "failedRecovery",
        "reworkRate",
        "stillResolved24h",
      ].sort(),
    )
  })

  it("a proposal in get_tuning has exactly the eight keys of TunerProposalView", async () => {
    await seedProposal("p-keys", "promotion")
    const body = (await (await send("founder", "GET", "/v1/tuning")).json()) as {
      proposals: Record<string, unknown>[]
    }
    expect(Object.keys(body.proposals[0] ?? {}).sort()).toEqual(
      ["changes", "createdAt", "evidence", "id", "kind", "risk", "source", "title"].sort(),
    )
    await hq.db.delete(tuningProposals)
  })

  it("run_tuner answers created and existing for a founder", async () => {
    const res = await send("founder", "POST", "/v1/tuning/proposals/run", {})
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ created: 0, existing: 0 })
  })

  it("decide_tuning_proposal: decline is 200 { status }, again is 409, an unknown id 404, a bad decision and a long note 400, the wrong kind 400", async () => {
    await seedProposal("p-1", "promotion")
    await seedProposal("p-2", "experiment")
    const decide = (id: string, b: object) =>
      send("founder", "POST", `/v1/tuning/proposals/${id}/decision`, { proposalId: id, ...b })
    const wrongKind = await decide("p-2", { decision: "promote" })
    expect(wrongKind.status).toBe(400)
    expect(await errorCode(wrongKind)).toBe("BAD_REQUEST")
    expect((await decide("p-1", { decision: "start" })).status).toBe(400)
    expect((await decide("p-1", { decision: "maybe" })).status).toBe(400)
    expect((await decide("p-1", { decision: "decline", note: "n".repeat(301) })).status).toBe(400)
    expect((await decide("nope", { decision: "decline" })).status).toBe(404)
    const declined = await decide("p-1", { decision: "decline" })
    expect(declined.status).toBe(200)
    expect(await declined.json()).toEqual({ status: "declined" })
    const again = await decide("p-1", { decision: "decline" })
    expect(again.status).toBe(409)
    expect(await errorCode(again)).toBe("CONFLICT")
    await hq.db.delete(tuningProposals)
  })

  it("a founder's start of an experiment proposal answers exactly status, experimentId and policyVersion", async () => {
    await seedProposal("p-4", "experiment")
    const started = await send("founder", "POST", "/v1/tuning/proposals/p-4/decision", {
      proposalId: "p-4",
      decision: "start",
    })
    expect(started.status).toBe(200)
    const body = (await started.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(["experimentId", "policyVersion", "status"].sort())
    expect(body).toMatchObject({ status: "accepted", policyVersion: 1 })
  })
})

// get_factory_status: the real operation over rows that make factoryStatusFixture, and the fake
// over the fixture, compared on status, error code, body keys and the client's error kind.
describe("the fake answers get_factory_status as hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  const statusStep = (status: number, code: string | null): Step => ({
    method: "GET",
    path: () => "/v1/factory/status",
    schema: status === 200 ? factoryStatusSchema : undefined,
    status,
    code,
  })
  const cases: { as: Caller; status: number; code: string | null }[] = [
    { as: "founder", status: 200, code: null },
    { as: "non-founder", status: 403, code: "FORBIDDEN" },
    { as: "signed-out", status: 401, code: "UNAUTHORIZED" },
  ]

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    // Rows that make factoryStatusFixture: one run on Eve that succeeded, $3.80 of Eve spend and
    // one pending proposal at the harness clock (2026-11-17T12:00:00Z).
    await hq.db.insert(runs).values({
      id: "run-1",
      task: "Triage the inbox",
      trigger: "test",
      runner: "eve",
      startedAt: new Date("2026-11-17T08:00:00Z"),
      endedAt: new Date("2026-11-17T08:30:00Z"),
      outcome: "succeeded",
    })
    await hq.db.insert(spend).values({
      id: "spend-1",
      runId: "run-1",
      day: "2026-11-17",
      source: "eve",
      amountUsd: "3.8000",
      model: "haiku",
      estimated: false,
      createdAt: new Date("2026-11-17T08:10:00Z"),
    })
    await hq.db.insert(proposals).values({
      id: "proposal-1",
      kind: "fact",
      slug: "pricing",
      title: "Pricing",
      body: { text: "Free, then $20 per seat." },
      reason: "Stated in the founders call",
      status: "pending",
      proposedByType: "agent",
      proposedById: "agent-1",
      createdAt: new Date("2026-11-17T09:00:00Z"),
    })
  })
  afterAll(async () => {
    await hq.close()
  })

  it.each(cases)("$as GET /v1/factory/status is $status", async ({ as, status, code }) => {
    const steps = [statusStep(status, code)]
    const real = await runSteps(steps, harnessFetch(hq.app, cookies[as]), "")
    const fake = await runSteps(steps, createFakeHq({ caller: as }).fetch, "")
    const expected = { statuses: [status], codes: [code] }
    expect({ statuses: real.statuses, codes: real.codes }).toEqual(expected)
    expect({ statuses: fake.statuses, codes: fake.codes }).toEqual(expected)
    expect(real.parsed.every(Boolean)).toBe(true)
    expect(fake.parsed.every(Boolean)).toBe(true)
    expect(fake.keys).toEqual(real.keys)
    expect(fake.kinds).toEqual(real.kinds)
  })

  it("the fixture is what real hq returns, value for value", async () => {
    const res = await harnessFetch(hq.app, cookies.founder)(`${BASE}/v1/factory/status`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(factoryStatusFixture())
  })

  it("a decision lowers pendingProposals by one in both", async () => {
    const decideReal = await harnessFetch(hq.app, cookies.founder)(
      `${BASE}/v1/proposals/proposal-1/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "reject" }),
      },
    )
    expect(decideReal.status).toBe(200)
    const real = (await (
      await harnessFetch(hq.app, cookies.founder)(`${BASE}/v1/factory/status`)
    ).json()) as { pendingProposals: number }

    const fake = createFakeHq({ proposals: [proposalFixture({ id: "proposal-1" })] })
    const client = createHqClient({ baseUrl: BASE, fetch: fake.fetch })
    await client.decideProposal({ proposalId: "proposal-1", decision: "reject" })
    const faked = await client.getFactoryStatus()
    expect(real.pendingProposals).toBe(0)
    expect(faked.pendingProposals).toBe(real.pendingProposals)
  })

  it("the client reads getFactoryStatus the same way, and it is read-only on the wire", async () => {
    const kindOf = async (call: Promise<unknown>): Promise<HqErrorKind | "ok"> =>
      call.then(
        () => "ok" as const,
        (error: { kind: HqErrorKind }) => error.kind,
      )
    const expected: Record<string, HqErrorKind | "ok"> = {
      founder: "ok",
      "non-founder": "forbidden",
      "signed-out": "unauthorized",
    }
    for (const as of ["founder", "non-founder", "signed-out"] as const) {
      const fake = createFakeHq({ caller: as })
      const real = createHqClient({ baseUrl: BASE, fetch: harnessFetch(hq.app, cookies[as]) })
      const faked = createHqClient({ baseUrl: BASE, fetch: fake.fetch })
      expect(await kindOf(real.getFactoryStatus()), as).toBe(expected[as])
      expect(await kindOf(faked.getFactoryStatus()), as).toBe(expected[as])
      expect(fake.sent.every((s) => s.method === "GET")).toBe(true)
    }
    // Only GET is a route: a write to /v1/factory/status is a 404 in both.
    const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
    const real = await harnessFetch(hq.app, cookies.founder)(`${BASE}/v1/factory/status`, post)
    const fake = await createFakeHq().fetch(`${BASE}/v1/factory/status`, post)
    expect([real.status, fake.status]).toEqual([404, 404])
  })

  it("a refused boot is 503 with a string error, in the real lazy hq and the fake", async () => {
    const refusedApp = createLazyHq(
      async () => {
        throw new Error("boom")
      },
      { error: () => {} },
    )
    const fake = createFakeHq({ caller: "refused" })
    for (const send of [harnessFetch(refusedApp, ""), fake.fetch]) {
      const seen = await observe(await send(`${BASE}/v1/factory/status`))
      expect(seen.status).toBe(503)
      expect(seen.text).toBe('{"error":"service unavailable"}')
      expect(errorFromReply(seen.status, seen.headers, seen.json).kind).toBe("refused")
    }
  })

  it("the intent block: real hq and the fake agree on keys and values, and the fake refuses a block hq would never send", async () => {
    const intentHq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const founder = await intentHq.signUp("founder@example.com")
      const { goalId } = await createGoal(intentHq.db, {
        name: "Activation",
        metric: { source: "founder", label: "Activation", unit: "%", baseline: 38, target: 50 },
        state: "active",
        founderId: founder.userId,
        now: new Date("2026-11-17T12:00:00Z"),
      })
      await createSpec(intentHq.db, {
        goalId,
        slug: "checklist",
        title: "Checklist",
        repo: "acme/web",
        fields: maximalSpecFields,
        founderId: founder.userId,
        now: new Date("2026-11-17T12:00:00Z"),
      })
      const res = await harnessFetch(intentHq.app, founder.cookie)(`${BASE}/v1/factory/status`)
      expect(res.status).toBe(200)
      const real = (await res.json()) as FakeHqState["factoryStatus"]
      expect(real.intent).toEqual({ activeGoals: 1, specsAwaitingItems: 1, pickup: "ask" })
      // the client's schema reads it as it is
      expect(factoryStatusSchema.parse(real).intent).toEqual(real.intent)
      // the fake, holding hq's own reply, answers it back with the same keys and values
      const fake = createFakeHq({ factoryStatus: real })
      const back = (await (await fake.fetch(`${BASE}/v1/factory/status`)).json()) as typeof real
      expect(back.intent).toEqual(real.intent)
      expect(Object.keys(back.intent ?? {})).toEqual(Object.keys(real.intent ?? {}))
      // ... and refuses what hq would never send (the fake's strict twin equals hq's shape)
      const good = real.intent
      if (!good) throw new Error("hq sent no intent")
      for (const bad of [
        { ...good, extra: 1 },
        { activeGoals: good.activeGoals, specsAwaitingItems: good.specsAwaitingItems },
        { ...good, pickup: "later" },
        { ...good, activeGoals: -1 },
        { ...good, specsAwaitingItems: 1.5 },
      ]) {
        const refusing = createFakeHq()
        refusing.state.factoryStatus = { ...real, intent: bad } as typeof real
        await expect(refusing.fetch(`${BASE}/v1/factory/status`)).rejects.toThrow()
      }
      const missing = createFakeHq()
      const { intent: _gone, ...without } = real
      missing.state.factoryStatus = without as typeof real
      await expect(missing.fetch(`${BASE}/v1/factory/status`)).rejects.toThrow()
      // Provoked on purpose: the setup's afterEach would otherwise fail this test.
      fakeViolations.length = 0
    } finally {
      await intentHq.close()
    }
  })

  it("the designs block: real hq and the fake agree on keys and values, and the fake refuses a block hq would never send", async () => {
    const designsHq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const founder = await designsHq.signUp("founder@example.com")
      const t0 = new Date("2026-11-17T12:00:00Z")
      const { designId } = await requestDesign(designsHq.db, {
        name: "Onboarding checklist",
        slug: "onboarding-checklist",
        extension: "svg",
        repo: "acme/web",
        founderId: founder.userId,
        now: t0,
      })
      await recordVersion(designsHq.db, {
        designRef: designId,
        branch: "agent/design-onboarding-checklist-v1",
        headSha: "a".repeat(40),
        summary: "First draft",
        content: null,
        now: new Date(t0.getTime() + 60_000),
      })
      const res = await harnessFetch(designsHq.app, founder.cookie)(`${BASE}/v1/factory/status`)
      expect(res.status).toBe(200)
      const real = (await res.json()) as FakeHqState["factoryStatus"]
      expect(real.designs).toEqual({ waitingForYou: 1 })
      // the client's schema reads it as it is
      expect(factoryStatusSchema.parse(real).designs).toEqual(real.designs)
      // the fake, holding hq's own reply, answers it back with the same keys and values
      const fake = createFakeHq({ factoryStatus: real })
      const back = (await (await fake.fetch(`${BASE}/v1/factory/status`)).json()) as typeof real
      expect(back.designs).toEqual(real.designs)
      expect(Object.keys(back.designs ?? {})).toEqual(Object.keys(real.designs ?? {}))
      // ... and refuses what hq would never send (the fake's strict twin equals hq's shape)
      for (const bad of [
        { waitingForYou: 1, extra: 1 },
        {},
        { waitingForYou: -1 },
        { waitingForYou: 1.5 },
        { waitingForYou: "1" },
      ]) {
        const refusing = createFakeHq()
        refusing.state.factoryStatus = { ...real, designs: bad } as unknown as typeof real
        await expect(refusing.fetch(`${BASE}/v1/factory/status`)).rejects.toThrow()
      }
      const missing = createFakeHq()
      const { designs: _gone, ...without } = real
      missing.state.factoryStatus = without as typeof real
      await expect(missing.fetch(`${BASE}/v1/factory/status`)).rejects.toThrow()
      // Provoked on purpose: the setup's afterEach would otherwise fail this test.
      fakeViolations.length = 0
    } finally {
      await designsHq.close()
    }
  })

  it("the fake refuses to answer with a status hq would never send", async () => {
    const good = factoryStatusFixture()
    const bad = [
      { ...good, extra: 1 },
      { ...good, runners: good.runners.slice(0, 2) },
      { ...good, runners: [...good.runners].reverse() },
      {
        ...good,
        runners: good.runners.map((r) =>
          r.runner === "box" ? { ...r, lastOutcome: "failed" as const } : r,
        ),
      },
      { ...good, allowance: { ...good.allowance, remainingUsd: -1 } },
    ]
    for (const factoryStatus of bad) {
      const fake = createFakeHq()
      fake.state.factoryStatus = factoryStatus as typeof good
      await expect(fake.fetch(`${BASE}/v1/factory/status`)).rejects.toThrow()
    }
    // Provoked on purpose: the setup's afterEach would otherwise fail this test.
    fakeViolations.length = 0
  })
})

// ---------------------------------------------------------------------------------------------
// The work pipeline (Phase 4). The real side is hq's app on PGlite with the board scripts/seed-work
// makes; the fake starts each case from the REAL replies (the board and every item), so the same
// request must answer the same status, error code, body keys, error kind and VALUES in both, and
// leave the same board, item and status counts behind. The agent's own routes (record_signal ...)
// are not in the fake on purpose: the app has no client method for them.
// ---------------------------------------------------------------------------------------------

const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

/**
 * A reply as a comparison reads it: every uuid is named by when it first appears, every time is
 * `<time>` (the real hq ticks a millisecond between the events of one request; the fake does not).
 */
function normalized(value: unknown): unknown {
  const names = new Map<string, string>()
  const name = (uuid: string) => {
    const key = uuid.toLowerCase()
    if (!names.has(key)) names.set(key, `<uuid ${names.size}>`)
    return names.get(key) as string
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      // a time anywhere in a string stays a time; a uuid inside a string (`manual:<uuid>`) is named
      return ISO_TIME.test(v) ? "<time>" : v.replace(UUID_ANYWHERE, name)
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v !== null && typeof v === "object") {
      // keys in one order, so a name does not depend on how a database ordered a jsonb object
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, x]) => [k, walk(x)]),
      )
    }
    return v
  }
  return walk(value)
}

/**
 * A list of items in one order: hq lists newest first by (createdAt, id) and a seed creates every
 * item at one instant, so the order among them is the order of random ids. By number then.
 */
function listsByNumber(body: unknown): unknown {
  const items = (body as { items?: { number: number }[] } | null)?.items
  if (!Array.isArray(items)) return body
  return { ...(body as object), items: [...items].sort((a, b) => b.number - a.number) }
}

/** A key path without what depends on the data: an event's free-form `detail`. */
const structural = (paths: string[]) => paths.filter((p) => !/\.detail\./.test(p))

type Mode = "label" | "claim"
type Ids = Record<
  | "triage"
  | "asking"
  | "exhausted"
  | "review"
  | "verifying"
  | "done"
  | "building"
  | "planned"
  | "question"
  | "question2"
  | "sha",
  string
>

interface WorkStep {
  method: "GET" | "POST"
  path: (ids: Ids) => string
  body?: unknown
  headers?: Record<string, string>
  /** `null`: send no body. */
  status: number | ((mode: Mode) => number)
  code: string | null | ((mode: Mode) => string | null)
  kind?: HqErrorKind
}
interface WorkCase {
  name: string
  as: Caller
  steps: WorkStep[]
  /** Items whose detail the case changes: compared after, with the board and the status. */
  touches?: (keyof Ids)[]
  /** Change the real hq before the fake is made from it (the fake has no agent routes). */
  setup?: (ctx: {
    ids: Ids
    /** An agent's question on an item, asked through hq's own `ask_question`; its id. */
    ask: (itemId: string) => Promise<string>
  }) => Promise<void>
}

const item =
  (key: keyof Ids, tail = "") =>
  (ids: Ids) =>
    `/v1/work-items/${ids[key]}${tail}`
/** Claim mode answers `status`/`code`; label mode refuses request_attempt (400) or, say, answers 200. */
const claimOnly = (
  status: number,
  code: string | null,
  labelStatus = 400,
  labelCode: string | null = "BAD_REQUEST",
): Pick<WorkStep, "status" | "code"> => ({
  status: (mode) => (mode === "label" ? labelStatus : status),
  code: (mode) => (mode === "label" ? labelCode : code),
})

const ok: Pick<WorkStep, "status" | "code"> = { status: 200, code: null }
const conflict: Pick<WorkStep, "status" | "code"> = { status: 409, code: "CONFLICT" }
const badRequest: Pick<WorkStep, "status" | "code"> = { status: 400, code: "BAD_REQUEST" }
const notFound: Pick<WorkStep, "status" | "code"> = { status: 404, code: "NOT_FOUND" }

const workCases: WorkCase[] = [
  {
    name: "get_work_board, list_work_items and get_work_item as a founder",
    as: "founder",
    steps: [
      { method: "GET", path: () => "/v1/work/board", ...ok },
      { method: "GET", path: () => "/v1/work-items", ...ok },
      { method: "GET", path: () => "/v1/work-items?state=triage&limit=5", ...ok },
      { method: "GET", path: () => "/v1/work-items?state=review&limit=1", ...ok },
      { method: "GET", path: () => "/v1/work-items?query=export", ...ok },
      { method: "GET", path: () => "/v1/work-items?pullRequestNumber=106&repo=acme/web", ...ok },
      { method: "GET", path: item("review"), ...ok },
      { method: "GET", path: () => "/v1/work-items/FAC-6", ...ok },
      { method: "GET", path: item("verifying"), ...ok },
    ],
  },
  {
    name: "the reads refuse a bad reference, a bad filter and an unknown item",
    as: "founder",
    steps: [
      { method: "GET", path: () => "/v1/work-items/nope", ...badRequest },
      { method: "GET", path: () => "/v1/work-items/FAC-0", ...badRequest },
      { method: "GET", path: () => "/v1/work-items/FAC-999", ...notFound },
      {
        method: "GET",
        path: () => "/v1/work-items/11111111-1111-4111-8111-111111111111",
        ...notFound,
      },
      { method: "GET", path: () => "/v1/work-items?state=paused", ...badRequest },
      { method: "GET", path: () => "/v1/work-items?limit=0", ...badRequest },
      { method: "GET", path: () => "/v1/work-items?limit=101", ...badRequest },
      { method: "GET", path: () => "/v1/work-items?cursor=not-a-cursor", ...badRequest },
    ],
  },
  ...(["signed-out", "non-founder"] as const).map((as): WorkCase => {
    const refused =
      as === "signed-out"
        ? { status: 401, code: "UNAUTHORIZED" }
        : { status: 403, code: "FORBIDDEN" }
    const kind = as === "signed-out" ? "unauthorized" : "forbidden"
    return {
      name: `every work route as a ${as} caller`,
      as,
      steps: (
        [
          { method: "GET", path: () => "/v1/work/board" },
          { method: "GET", path: () => "/v1/work-items" },
          { method: "GET", path: item("review") },
          { method: "POST", path: () => "/v1/work-items", body: { title: "x", repo: "acme/web" } },
          {
            method: "POST",
            path: item("triage", "/attempt-requests"),
            body: { kind: "investigate" },
          },
          {
            method: "POST",
            path: (ids) => `/v1/questions/${ids.question}/answer`,
            body: { optionId: "up" },
          },
          { method: "POST", path: item("review", "/merge-approval"), body: { headSha: "aaaaaaa" } },
          { method: "POST", path: item("triage", "/stop"), body: {} },
          { method: "POST", path: item("done", "/reopen"), body: {} },
          { method: "POST", path: item("exhausted", "/retry"), body: { note: "again" } },
          { method: "POST", path: item("done", "/revert-request"), body: {} },
        ] satisfies Pick<WorkStep, "method" | "path" | "body">[]
      ).map((step) => ({
        ...step,
        ...refused,
        kind,
      })),
    }
  }),
  {
    name: "a founder write with a foreign Origin is untrusted-origin, before the body is read",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: item("triage", "/stop"),
        body: "not json",
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        kind: "untrusted-origin",
      },
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "aaaaaaa" },
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        kind: "untrusted-origin",
      },
    ],
  },
  {
    name: "a non-founder write with a foreign Origin is the founder 403, not the origin one",
    as: "non-founder",
    steps: [
      {
        method: "POST",
        path: item("triage", "/stop"),
        body: {},
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        kind: "forbidden",
      },
    ],
  },
  {
    name: "a founder write whose body is not JSON, or not an object, is 400",
    as: "founder",
    steps: [
      { method: "POST", path: item("triage", "/stop"), body: "not json", ...badRequest },
      { method: "POST", path: item("triage", "/stop"), body: "[1]", ...badRequest },
      { method: "POST", path: () => "/v1/work-items", body: "not json", ...badRequest },
    ],
  },
  {
    name: "the write routes refuse a bad input before they look the item up",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/stop",
        body: { note: 5 },
        ...badRequest,
      },
      { method: "POST", path: () => "/v1/work-items/nope/stop", body: {}, ...badRequest },
      { method: "POST", path: item("review", "/merge-approval"), body: {}, ...badRequest },
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "xyz" },
        ...badRequest,
      },
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "a".repeat(65) },
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/merge-approval",
        body: { headSha: "abc" },
        ...badRequest,
      },
      { method: "POST", path: item("exhausted", "/retry"), body: {}, ...badRequest },
      { method: "POST", path: item("exhausted", "/retry"), body: { note: "" }, ...badRequest },
      { method: "POST", path: item("exhausted", "/retry"), body: { note: "   " }, ...badRequest },
      {
        method: "POST",
        path: item("triage", "/stop"),
        body: { note: "x".repeat(2001) },
        ...badRequest,
      },
      {
        method: "POST",
        path: item("triage", "/attempt-requests"),
        body: { kind: "build" },
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/questions/not-a-uuid/answer",
        body: { optionId: "up" },
        ...badRequest,
      },
      {
        method: "POST",
        path: (ids) => `/v1/questions/${ids.question}/answer`,
        body: {},
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items",
        body: { title: "", repo: "acme/web" },
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items",
        body: { title: "x", repo: "not a repo" },
        ...badRequest,
      },
      { method: "POST", path: () => "/v1/work-items", body: { title: "x" }, ...badRequest },
      {
        method: "POST",
        path: () => "/v1/work-items",
        body: { title: "   ", repo: "acme/web" },
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items",
        body: { title: "x", repo: "acme/web", body: "y".repeat(20_001) },
        ...badRequest,
      },
    ],
  },
  {
    name: "unknown items and questions are 404 on every write",
    as: "founder",
    steps: [
      { method: "POST", path: () => "/v1/work-items/FAC-999/stop", body: {}, ...notFound },
      { method: "POST", path: () => "/v1/work-items/FAC-999/reopen", body: {}, ...notFound },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/retry",
        body: { note: "x" },
        ...notFound,
      },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/revert-request",
        body: {},
        ...notFound,
      },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/merge-approval",
        body: { headSha: "abcdef0" },
        ...notFound,
      },
      {
        method: "POST",
        path: () => "/v1/questions/11111111-1111-4111-8111-111111111111/answer",
        body: { optionId: "up" },
        ...notFound,
      },
      {
        // label mode refuses (400) before it looks the item up, claim mode says 404
        method: "POST",
        path: () => "/v1/work-items/FAC-999/attempt-requests",
        body: { kind: "fix" },
        status: (mode) => (mode === "label" ? 400 : 404),
        code: (mode) => (mode === "label" ? "BAD_REQUEST" : "NOT_FOUND"),
      },
    ],
  },
  {
    name: "approve_merge: 200, then the same approval again is 409, and an old head is 409 too",
    as: "founder",
    touches: ["review"],
    steps: [
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "0123abc" },
        ...conflict,
      },
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "SHA", note: "ship it" },
        ...ok,
      },
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "SHA" },
        ...conflict,
      },
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "0123abc" },
        ...conflict,
      },
      {
        method: "POST",
        path: item("verifying", "/merge-approval"),
        body: { headSha: "0123abc" },
        ...conflict,
      },
    ],
  },
  {
    name: "approve_merge lower-cases the head it is sent",
    as: "founder",
    touches: ["review"],
    steps: [
      {
        method: "POST",
        path: item("review", "/merge-approval"),
        body: { headSha: "UPPER" },
        ...ok,
      },
    ],
  },
  {
    name: "answer_question: 200, then 409; an option that is not one is 400",
    as: "founder",
    touches: ["asking"],
    steps: [
      {
        method: "POST",
        path: (ids) => `/v1/questions/${ids.question}/answer`,
        body: { optionId: "zzz" },
        ...badRequest,
      },
      {
        method: "POST",
        path: (ids) => `/v1/questions/${ids.question}/answer`,
        body: { optionId: "even", note: "match the ledger" },
        ...ok,
      },
      {
        method: "POST",
        path: (ids) => `/v1/questions/${ids.question}/answer`,
        body: { optionId: "up" },
        ...conflict,
      },
    ],
  },
  {
    name: "stop_work_item: 200, then 409 for a stopped one, and for a done one",
    as: "founder",
    touches: ["triage", "done"],
    steps: [
      { method: "POST", path: item("triage", "/stop"), body: { note: "not now" }, ...ok },
      { method: "POST", path: item("triage", "/stop"), body: {}, ...conflict },
      { method: "POST", path: item("done", "/stop"), body: {}, ...conflict },
    ],
  },
  {
    name: "stop_work_item on an item with a pending approval and an open question voids and withdraws",
    as: "founder",
    touches: ["review", "asking"],
    steps: [
      { method: "POST", path: item("review", "/stop"), body: {}, ...ok },
      { method: "POST", path: item("asking", "/stop"), body: {}, ...ok },
    ],
  },
  {
    name: "reopen_work_item: a stopped item goes back to triage, a done or verifying one to reopened, others 409",
    as: "founder",
    touches: ["triage", "done", "verifying"],
    steps: [
      { method: "POST", path: item("triage", "/reopen"), body: {}, ...conflict },
      { method: "POST", path: item("triage", "/stop"), body: {}, ...ok },
      { method: "POST", path: item("triage", "/reopen"), body: { note: "again" }, ...ok },
      { method: "POST", path: item("done", "/reopen"), body: {}, ...ok },
      { method: "POST", path: item("done", "/reopen"), body: {}, ...conflict },
      { method: "POST", path: item("verifying", "/reopen"), body: {}, ...ok },
      { method: "POST", path: item("review", "/reopen"), body: {}, ...conflict },
    ],
  },
  {
    name: "a stopped item reopened into triage starts a fresh cycle: its contract, window, pull request and fix attempts are the new cycle's",
    as: "founder",
    touches: ["exhausted", "review", "verifying", "asking", "building"],
    steps: (["exhausted", "review", "verifying", "asking", "building"] as const).flatMap((key) => [
      { method: "POST" as const, path: item(key, "/stop"), body: { note: "pause it" }, ...ok },
      { method: "POST" as const, path: item(key, "/reopen"), body: { note: "back" }, ...ok },
    ]),
  },
  {
    name: "the founder writes refuse a foreign Origin, all eight, before the body is read",
    as: "founder",
    steps: (
      [
        () => "/v1/work-items",
        item("triage", "/attempt-requests"),
        (ids: Ids) => `/v1/questions/${ids.question}/answer`,
        item("review", "/merge-approval"),
        item("triage", "/stop"),
        item("done", "/reopen"),
        item("exhausted", "/retry"),
        item("done", "/revert-request"),
      ] satisfies ((ids: Ids) => string)[]
    ).map(
      (path): WorkStep => ({
        method: "POST",
        path,
        body: "not json",
        headers: { origin: "https://evil.example" },
        status: 403,
        code: "FORBIDDEN",
        kind: "untrusted-origin",
      }),
    ),
  },
  {
    name: "reopen and revert refuse a bad input before they look the item up",
    as: "founder",
    steps: [
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/reopen",
        body: { note: 5 },
        ...badRequest,
      },
      { method: "POST", path: () => "/v1/work-items/nope/reopen", body: {}, ...badRequest },
      {
        method: "POST",
        path: item("done", "/reopen"),
        body: { note: "x".repeat(2001) },
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/revert-request",
        body: { note: 5 },
        ...badRequest,
      },
      { method: "POST", path: () => "/v1/work-items/nope/revert-request", body: {}, ...badRequest },
      {
        method: "POST",
        path: item("done", "/revert-request"),
        body: { note: "x".repeat(2001) },
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/reopen",
        body: "not json",
        ...badRequest,
      },
      {
        method: "POST",
        path: () => "/v1/work-items/FAC-999/revert-request",
        body: "[1]",
        ...badRequest,
      },
    ],
  },
  {
    name: "approve_merge on an item that also has an open question: the question still counts in the status",
    as: "founder",
    touches: ["review"],
    setup: async ({ ids, ask }) => {
      ids.question2 = await ask(ids.review)
    },
    steps: [
      { method: "POST", path: item("review", "/merge-approval"), body: { headSha: "SHA" }, ...ok },
    ],
  },
  {
    name: "retry_work_item: 200 for an exhausted item, then 409; an item with attempts left is 409",
    as: "founder",
    touches: ["exhausted"],
    steps: [
      { method: "POST", path: item("triage", "/retry"), body: { note: "x" }, ...conflict },
      { method: "POST", path: item("exhausted", "/retry"), body: { note: "one more try" }, ...ok },
      {
        method: "POST",
        path: item("exhausted", "/retry"),
        body: { note: "and another" },
        ...conflict,
      },
    ],
  },
  {
    name: "request_revert: a merged item reopens, then 409; an unmerged one is 409",
    as: "founder",
    touches: ["done", "review"],
    steps: [
      { method: "POST", path: item("review", "/revert-request"), body: {}, ...conflict },
      {
        method: "POST",
        path: item("done", "/revert-request"),
        body: { note: "it broke checkout" },
        ...ok,
      },
      { method: "POST", path: item("done", "/revert-request"), body: {}, ...conflict },
    ],
  },
  {
    name: "request_attempt: refused in label mode with the label instruction, one attempt in claim mode, then 409",
    as: "founder",
    touches: ["triage"],
    steps: [
      {
        method: "POST",
        path: item("triage", "/attempt-requests"),
        body: { kind: "investigate", instructions: "start with the cart" },
        status: (mode) => (mode === "label" ? 400 : 200),
        code: (mode) => (mode === "label" ? "BAD_REQUEST" : null),
      },
      {
        method: "POST",
        path: item("triage", "/attempt-requests"),
        body: { kind: "investigate" },
        status: (mode) => (mode === "label" ? 400 : 409),
        code: (mode) => (mode === "label" ? "BAD_REQUEST" : "CONFLICT"),
      },
    ],
  },
  {
    name: "request_attempt refuses by hq's own start rules: the state, one active attempt, the fix budget",
    as: "founder",
    touches: ["triage", "done", "building", "exhausted", "planned"],
    steps: [
      // a fix cannot start from triage, nothing starts from done, a running attempt blocks the item
      {
        method: "POST",
        path: item("triage", "/attempt-requests"),
        body: { kind: "fix" },
        ...claimOnly(409, "CONFLICT"),
      },
      {
        method: "POST",
        path: item("done", "/attempt-requests"),
        body: { kind: "investigate" },
        ...claimOnly(409, "CONFLICT"),
      },
      {
        method: "POST",
        path: item("building", "/attempt-requests"),
        body: { kind: "fix" },
        ...claimOnly(409, "CONFLICT"),
      },
      {
        method: "POST",
        path: item("building", "/attempt-requests"),
        body: { kind: "investigate" },
        ...claimOnly(409, "CONFLICT"),
      },
      // the exhausted item has no fix left (its state allows one), a planned item takes either kind
      {
        method: "POST",
        path: item("exhausted", "/attempt-requests"),
        body: { kind: "fix" },
        ...claimOnly(409, "CONFLICT"),
      },
      {
        method: "POST",
        path: item("planned", "/attempt-requests"),
        body: { kind: "investigate" },
        ...claimOnly(200, null),
      },
    ],
  },
  {
    name: "answer_question where an attempt is already running keeps the answer and replies with hq's refusal (claim dispatch)",
    as: "founder",
    touches: ["building"],
    setup: async ({ ids, ask }) => {
      ids.question2 = await ask(ids.building)
    },
    steps: [
      {
        method: "POST",
        path: (ids) => `/v1/questions/${ids.question2}/answer`,
        body: { optionId: "b", note: "the second one" },
        ...claimOnly(409, "CONFLICT", 200, null),
      },
      {
        method: "POST",
        path: (ids) => `/v1/questions/${ids.question2}/answer`,
        body: { optionId: "a" },
        ...conflict,
      },
    ],
  },
  {
    name: "create_work_item: a manual item in triage, with and without a body",
    as: "founder",
    touches: [],
    steps: [
      {
        method: "POST",
        path: () => "/v1/work-items",
        body: {
          title: "Dark mode is unreadable",
          repo: "acme/api",
          body: "The   contrast\nis too low on the settings page.",
        },
        ...ok,
      },
      {
        method: "POST",
        path: () => "/v1/work-items",
        body: { title: "No body", repo: "acme/web" },
        ...ok,
      },
    ],
  },
]

/** A step's status and code for this mode. */
const resolve = <T>(value: T | ((mode: Mode) => T), mode: Mode): T =>
  typeof value === "function" ? (value as (mode: Mode) => T)(mode) : value

describe.each(["label", "claim"] as const)(
  "the fake answers the work routes as hq does (%s dispatch)",
  (mode) => {
    let hq: Awaited<ReturnType<typeof createHqHarness>>
    const cookies = {} as Record<Caller, string>
    let founderId = ""
    let ids: Ids

    const readJson = async (path: string): Promise<unknown> => {
      const res = await harnessFetch(hq.app, cookies.founder)(`${BASE}${path}`)
      expect(res.status, path).toBe(200)
      return res.json()
    }

    beforeAll(async () => {
      hq = await createHqHarness({ founderEmails: ["founder@example.com"], dispatchMode: mode })
      const founder = await hq.signUp("founder@example.com")
      founderId = founder.userId
      cookies.founder = founder.cookie
      cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
      cookies["signed-out"] = ""
    })
    afterAll(async () => {
      await hq.close()
    })
    // Every case starts from a freshly seeded pipeline: the cases change it.
    beforeEach(async () => {
      await resetWork(hq.db)
      const seeded = await seedWork({
        baseUrl: BASE,
        cookie: cookies.founder,
        fetch: harnessFetch(hq.app, cookies.founder),
      })
      const board = workBoardSchema.parse(await readJson("/v1/work/board"))
      const all = board.columns.flatMap((c) => c.items)
      const byDisplay = (displayId: string | undefined) => {
        const found = all.find((i) => i.displayId === displayId)
        if (!found) throw new Error(`seed left no ${displayId}`)
        return found.id
      }
      const review = workItemDetailSchema.parse(
        await readJson(`/v1/work-items/${byDisplay(seeded.ids.pendingMerge)}`),
      )
      ids = {
        triage: byDisplay(seeded.ids.triage),
        asking: byDisplay(seeded.ids.asking),
        exhausted: byDisplay(seeded.ids.exhausted),
        review: review.id,
        verifying: byDisplay(seeded.ids.verifyingLate),
        done: byDisplay(seeded.ids.done),
        building: byDisplay(seeded.ids.building),
        planned: byDisplay(seeded.ids.planned),
        question2: "",
        question:
          board.needsYou.find((n) => n.kind === "agent_question")?.question?.questionId ?? "",
        sha: review.pullRequest?.headSha ?? "",
      }
    })

    /** A fake that starts exactly where the real hq is now, who it signs in as included. */
    async function fakeFromReal(as: Caller): Promise<FakeHq> {
      const board = workBoardSchema.parse(await readJson("/v1/work/board"))
      const listed = workItemsPageSchema.parse(await readJson("/v1/work-items?limit=100"))
      const items = Object.fromEntries(
        await Promise.all(
          listed.items.map(async (i) => [
            i.id,
            workItemDetailSchema.parse(await readJson(`/v1/work-items/${i.id}`)),
          ]),
        ),
      )
      const status = (await readJson("/v1/factory/status")) as FakeHqState["factoryStatus"]
      return createFakeHq({
        caller: as,
        user: { id: founderId, email: "founder@example.com", name: "founder@example.com" },
        workBoard: board,
        workItems: items,
        factoryStatus: status,
      })
    }

    const substitute = (text: string) =>
      text.replaceAll("SHA", ids.sha).replaceAll("UPPER", ids.sha.toUpperCase())

    /** The schema the client parses a 200 reply of this request with. */
    const replySchemaFor = (method: string, path: string): z.ZodType | null => {
      const url = path.split("?")[0] ?? path
      if (method === "GET") {
        if (url === "/v1/work/board") return workBoardSchema
        if (url === "/v1/work-items") return workItemsPageSchema
        return /^\/v1\/work-items\/[^/]+$/.test(url) ? workItemDetailSchema : null
      }
      if (url === "/v1/work-items") return createdWorkItemSchema
      if (url.endsWith("/attempt-requests")) return attemptViewSchema
      if (url.endsWith("/answer")) return questionViewSchema
      if (url.endsWith("/merge-approval")) return mergeApprovalReplySchema
      if (url.endsWith("/stop")) return stoppedReplySchema
      if (url.endsWith("/reopen")) return stateReplySchema
      if (url.endsWith("/retry")) return retryReplySchema
      if (url.endsWith("/revert-request")) return revertReplySchema
      return null
    }

    async function run(steps: WorkStep[], send: typeof fetch) {
      const out: {
        status: number
        code: string | null
        kind: HqErrorKind | null
        keys: string[]
        body: unknown
        schemaOk: boolean
      }[] = []
      for (const step of steps) {
        const init: RequestInit = { method: step.method, headers: { ...step.headers } }
        if (step.method === "POST" && step.body !== undefined) {
          ;(init.headers as Record<string, string>)["content-type"] ??= "application/json"
          init.body = substitute(
            typeof step.body === "string" ? step.body : JSON.stringify(step.body),
          )
        }
        const path = step.path(ids)
        const seen = await observe(await send(`${BASE}${path}`, init))
        const schema = seen.status === 200 ? replySchemaFor(step.method, path) : null
        if (seen.status === 200 && !schema) throw new Error(`no reply schema for ${path}`)
        out.push({
          status: seen.status,
          code: errorCodeOf(seen.body),
          kind:
            seen.status >= 400 ? errorFromReply(seen.status, seen.headers, seen.json).kind : null,
          keys: structural(keySet(seen.body)),
          body: normalized(listsByNumber(seen.body)),
          schemaOk: schema ? schema.safeParse(seen.body).success : true,
        })
      }
      return out
    }

    /** An event as a comparison reads it: everything but its own id and its time. */
    const eventView = (e: Record<string, unknown>) => {
      const { id: _id, at: _at, ...rest } = e
      return rest
    }
    /** Events in one order (hq's ticks of a millisecond order them, the fake's do not). */
    const sortedEvents = (events: Record<string, unknown>[]) => {
      const mask = (e: Record<string, unknown>) =>
        JSON.stringify(eventView(e)).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "<uuid>")
      return events.map(eventView).sort((a, b) => mask(a).localeCompare(mask(b)))
    }

    /**
     * What a case leaves behind, as one comparison reads it: the board, the status, each touched
     * item and the NEW events of each (every event the case wrote, by kind, states, actor, reason,
     * note, detail and cycle), and the items the case created, whole.
     */
    async function afterwards(
      read: (path: string) => Promise<unknown>,
      touches: (keyof Ids)[],
      before: { items: Set<string>; events: Set<string> },
    ) {
      type Detail = { id: string; number: number; events: Record<string, unknown>[] }
      const item = async (key: keyof Ids) => {
        const { events, ...rest } = (await read(`/v1/work-items/${ids[key]}`)) as Detail
        return {
          detail: normalized(rest),
          events: normalized(sortedEvents(events.filter((e) => !before.events.has(String(e.id))))),
        }
      }
      const touched = await Promise.all(touches.map(async (k) => [k, await item(k)] as const))
      const listed = (await read("/v1/work-items?limit=100")) as { items: Detail[] }
      const made = await Promise.all(
        listed.items
          .filter((i) => !before.items.has(i.id))
          .sort((a, b) => a.number - b.number)
          .map(async (i) => {
            const { events, ...rest } = (await read(`/v1/work-items/${i.id}`)) as Detail
            return normalized({ ...rest, events: sortedEvents(events) })
          }),
      )
      return {
        board: normalized(await read("/v1/work/board")),
        status: normalized(await read("/v1/factory/status")),
        items: Object.fromEntries(touched.map(([k, v]) => [k, v.detail])),
        events: Object.fromEntries(touched.map(([k, v]) => [k, v.events])),
        created: made,
      }
    }

    it.each(workCases)("$name", async (testCase) => {
      const { as, steps, touches = [] } = testCase
      await testCase.setup?.({
        ids,
        ask: async (itemId) => {
          const res = await harnessFetch(hq.app, cookies.founder)(
            `${BASE}/v1/work-items/${itemId}/questions`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                prompt: "Which of the two?",
                options: [
                  { id: "a", label: "The first" },
                  { id: "b", label: "The second" },
                ],
              }),
            },
          )
          expect(res.status).toBe(200)
          return ((await res.json()) as { id: string }).id
        },
      })
      const fake = await fakeFromReal(as)
      const before = {
        items: new Set(Object.keys(fake.state.workItems)),
        events: new Set(
          Object.values(fake.state.workItems).flatMap((i) => i.events.map((e) => e.id)),
        ),
      }
      const send = harnessFetch(hq.app, cookies[as])
      const real = await run(steps, send)
      const faked = await run(steps, fake.fetch)

      expect(real.map((r) => [r.status, r.code])).toEqual(
        steps.map((s) => [resolve(s.status, mode), resolve(s.code, mode)]),
      )
      expect(faked.map((r) => [r.status, r.code])).toEqual(real.map((r) => [r.status, r.code]))
      expect(faked.map((r) => r.keys)).toEqual(real.map((r) => r.keys))
      expect(faked.map((r) => r.kind)).toEqual(real.map((r) => r.kind))
      // every 200 reply parses with the schema the client reads it with, in both
      expect(real.every((r) => r.schemaOk)).toBe(true)
      expect(faked.every((r) => r.schemaOk)).toBe(true)
      // VALUES, not only keys: every reply, ids and times named
      expect(faked.map((r) => r.body)).toEqual(real.map((r) => r.body))
      steps.forEach((step, i) => {
        if (step.kind) expect(real[i]?.kind).toBe(step.kind)
      })

      if (as !== "founder") return
      const readFake = async (path: string) => {
        const res = await fake.fetch(`${BASE}${path}`)
        expect(res.status, path).toBe(200)
        return res.json()
      }
      const left = await afterwards(readFake, touches, before)
      const right = await afterwards(readJson, touches, before)
      expect(left.board).toEqual(right.board)
      expect(left.status).toEqual(right.status)
      expect(left.items).toEqual(right.items)
      expect(left.events).toEqual(right.events)
      expect(left.created).toEqual(right.created)
      expect(fakeViolations).toEqual([])
    })

    it("the client reads both the same way: values, error kinds, statuses, codes and hq's own messages", async () => {
      const fake = await fakeFromReal("founder")
      const real = createHqClient({
        baseUrl: BASE,
        fetch: harnessFetch(hq.app, cookies.founder),
      })
      const faked = createHqClient({ baseUrl: BASE, fetch: fake.fetch })
      const calls = (c: HqClient): (() => Promise<unknown>)[] => [
        () => c.approveMerge({ itemId: ids.review, headSha: ids.sha, note: "ship it" }),
        () => c.approveMerge({ itemId: ids.review, headSha: ids.sha }),
        () => c.stopWorkItem({ itemId: ids.triage }),
        () => c.reopenWorkItem({ itemId: ids.triage }),
        () => c.retryWorkItem({ itemId: ids.exhausted, note: "once more" }),
        () => c.requestRevert({ itemId: ids.done, note: "broke it" }),
        () => c.answerQuestion({ questionId: ids.question, optionId: "up" }),
        () => c.requestAttempt({ itemId: ids.planned, kind: "investigate" }),
        () => c.createWorkItem({ title: "From the client", repo: "acme/web" }),
        () => c.getWorkItem({ itemId: "FAC-999" }),
        () => c.getWorkItem({ itemId: ids.review }),
        () => c.getWorkBoard(),
      ]
      const outcomes = async (c: HqClient) => {
        const out: unknown[] = []
        for (const call of calls(c)) {
          out.push(
            await call().then(
              // an item's events are ordered by hq's ticks of one millisecond: compared elsewhere
              (value) => ({ value: normalized(value && { ...value, events: undefined }) }),
              (error: HqError) => ({
                kind: error.kind,
                status: error.status,
                code: error.code,
                message: error.message,
              }),
            ),
          )
        }
        return out
      }
      const fromReal = await outcomes(real)
      const fromFake = await outcomes(faked)
      expect(fromFake).toEqual(fromReal)
      // the second approve is a conflict and an unknown item is not-found, in both
      expect(fromReal[1]).toMatchObject({ kind: "conflict", code: "CONFLICT" })
      expect(fromReal[9]).toMatchObject({ kind: "not-found" })
      // label dispatch refuses a request with hq's own words, claim dispatch makes the attempt
      expect(fromReal[7]).toEqual(
        mode === "label"
          ? {
              kind: "bad-request",
              status: 400,
              code: "BAD_REQUEST",
              message: "This factory starts attempts from the agent:build label",
            }
          : { value: expect.objectContaining({ status: "requested", kind: "investigate" }) },
      )
    })

    it("the fake's events are a subset of the real ones: nothing is invented", async () => {
      const fake = await fakeFromReal("founder")
      const send = harnessFetch(hq.app, cookies.founder)
      const call = (path: string, body: unknown) =>
        send(`${BASE}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const before = async (read: (p: string) => Promise<unknown>) =>
        ((await read(`/v1/work-items/${ids.review}`)) as { events: { id: string }[] }).events.map(
          (e) => e.id,
        )
      const readFake = async (path: string) => (await fake.fetch(`${BASE}${path}`)).json()
      const had = { real: await before(readJson), fake: await before(readFake) }
      const body = { headSha: ids.sha, note: "ship it" }
      await call(`/v1/work-items/${ids.review}/merge-approval`, body)
      await fake.fetch(`${BASE}/v1/work-items/${ids.review}/merge-approval`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      type Ev = {
        id: string
        kind: string
        summary: string
        reason: string | null
        note: string | null
      }
      const fresh = async (read: (p: string) => Promise<unknown>, old: string[]) =>
        ((await read(`/v1/work-items/${ids.review}`)) as { events: Ev[] }).events
          .filter((e) => !old.includes(e.id))
          .map((e) => ({ kind: e.kind, summary: e.summary, reason: e.reason, note: e.note }))
      const realNew = await fresh(readJson, had.real)
      const fakeNew = await fresh(readFake, had.fake)
      expect(fakeNew.length).toBeGreaterThan(0)
      for (const e of fakeNew) expect(realNew).toContainEqual(e)
    })
  },
)

describe("the work fixtures are what hq returns", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let cookie = ""
  const read = async (path: string): Promise<unknown> => {
    const res = await harnessFetch(hq.app, cookie)(`${BASE}${path}`)
    expect(res.status, path).toBe(200)
    return res.json()
  }
  let seeded: Awaited<ReturnType<typeof seedWork>>

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookie = (await hq.signUp("founder@example.com")).cookie
    seeded = await seedWork({ baseUrl: BASE, cookie, fetch: harnessFetch(hq.app, cookie) })
  })
  afterAll(async () => {
    await hq.close()
  })

  /** Paths whose presence depends on the data a seed cannot make through /v1 (named, not hidden). */
  const DATA_DEPENDENT = [
    /^\.stats\.latestReopened\./, // null on the fixture board: nothing reopened
    /\.window\.waitingOn\[\]\./, // a connected verifier that has not answered yet
    /\.founderNotes\[\]\./, // a founder's retry, answer or revert, none in the seed
  ]
  const comparable = (paths: string[]) =>
    [...new Set(structural(paths))].filter((p) => !DATA_DEPENDENT.some((re) => re.test(p))).sort()

  it("the board fixture has the keys of the real board, value for value where a seed fixes them", async () => {
    const real = (await read("/v1/work/board")) as Record<string, unknown>
    const fixture = workBoardFixture()
    expect(comparable(keyPaths(real))).toEqual(comparable(keyPaths(fixture)))
    expect(keySet(real).includes(".needsYou[].merge.isDraft")).toBe(true)
    // the fixture is the real board's shape: five columns in order, hq's labels and dispatch
    expect(fixture.columns.map((c) => [c.key, c.label])).toEqual(
      (real.columns as { key: string; label: string }[]).map((c) => [c.key, c.label]),
    )
    expect(fixture.dispatch).toBe(real.dispatch)
    expect(fixture.needsYou.map((n) => n.kind).sort()).toEqual(
      (real.needsYou as { kind: string }[]).map((n) => n.kind).sort(),
    )
    for (const kind of ["merge_approval", "agent_question", "attempt_budget"] as const) {
      const entry = (real.needsYou as { kind: string }[]).find((n) => n.kind === kind)
      expect(normalized(needsYouFixture(kind)), kind).toEqual(normalized(entry))
    }
  })

  it("each fixture item equals the real item of the same number on everything a seed fixes", async () => {
    const fixtures = Object.values(workItemsFixture())
    for (const fixture of fixtures) {
      const real = workItemDetailSchema.parse(
        await read(`/v1/work-items/FAC-${fixture.number}`),
      ) as typeof fixture
      const view = (i: typeof fixture) =>
        normalized({
          title: i.title,
          state: i.state,
          cycle: i.cycle,
          card: i.card,
          attention: i.attention,
          attempts: i.attempts,
          pullRequest: i.pullRequest && {
            number: i.pullRequest.number,
            state: i.pullRequest.state,
            isDraft: i.pullRequest.isDraft,
            checks: i.pullRequest.checks,
            additions: i.pullRequest.additions,
          },
          signal: i.signal && {
            source: i.signal.source,
            urlChecked: i.signal.urlChecked,
            occurrences: i.signal.occurrences,
          },
          stages: i.stages,
          contract: i.contract.map((c) => [c.text, c.verifier, c.status, c.evidence]),
          attempts_: i.attemptList.map((a) => [a.number, a.kind, a.status, a.result]),
          questions: i.questions.map((q) => [q.prompt, q.options, q.status, q.defaultOptionId]),
          mergeApproval: i.mergeApproval && [i.mergeApproval.status, i.mergeApproval.headSha],
          window: i.window && [i.window.status, i.window.remainingMinutes, i.window.pastEnd],
          founderNotes: i.founderNotes,
          actions: i.actions,
          truncated: i.truncated,
        })
      expect(view(fixture), `FAC-${fixture.number}`).toEqual(view(real))
    }
    expect(seeded.built.length).toBe(10)
  })

  it("the item fixtures have the keys of the real items, as a set over the six", async () => {
    const real: unknown[] = []
    for (const fixture of Object.values(workItemsFixture())) {
      real.push(await read(`/v1/work-items/FAC-${fixture.number}`))
    }
    expect(comparable(keyPaths(real))).toEqual(
      comparable(keyPaths(Object.values(workItemsFixture()))),
    )
  })
})

describe("get_factory_status with the work tables dropped", () => {
  it("get_factory_status with the work tables dropped parses with work null, in the real hq and in the fake", async () => {
    const hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const cookie = (await hq.signUp("founder@example.com")).cookie
      for (const table of [
        "work_item_events",
        "verification_windows",
        "merge_approvals",
        "agent_questions",
        "contract_items",
        "pull_requests",
        "attempts",
        "signals",
        "work_items",
      ]) {
        await hq.db.execute(sql.raw(`drop table "hq"."${table}" cascade`))
      }
      const step: Step = {
        method: "GET",
        path: () => "/v1/factory/status",
        schema: factoryStatusSchema,
        status: 200,
        code: null,
      }
      const real = await runSteps([step], harnessFetch(hq.app, cookie), "")
      const fake = createFakeHq()
      fake.state.factoryStatus = { ...fake.state.factoryStatus, work: null }
      const faked = await runSteps([step], fake.fetch, "")
      expect(real.parsed).toEqual([true])
      expect(faked.parsed).toEqual([true])
      expect(faked.keys).toEqual(real.keys)
      const body = (await (
        await harnessFetch(hq.app, cookie)(`${BASE}/v1/factory/status`)
      ).json()) as {
        work: unknown
      }
      expect(body.work).toBeNull()
      expect(factoryStatusSchema.parse(body).work).toBeNull()
    } finally {
      await hq.close()
    }
  })
})

describe("the fake and hq agree on a work path nobody serves", () => {
  it("the fake answers an unknown work path with 404 and a non-JSON body to a founder write with 400", async () => {
    const hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const cookie = (await hq.signUp("founder@example.com")).cookie
      const send = harnessFetch(hq.app, cookie)
      const fake = createFakeHq()
      const post = (path: string, body: string): RequestInit => ({
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
      for (const [path, init, status] of [
        ["/v1/work-items/FAC-1/delete", post("", "{}"), 404],
        ["/v1/work/nope", undefined, 404],
        ["/v1/work-items/FAC-1/stop", post("", "not json"), 400],
        ["/v1/work-items", post("", "not json"), 400],
      ] as const) {
        const real = await observe(await send(`${BASE}${path}`, init))
        const faked = await observe(await fake.fetch(`${BASE}${path}`, init))
        expect([real.status, faked.status], path).toEqual([status, status])
        expect(errorCodeOf(faked.body), path).toBe(errorCodeOf(real.body))
        expect(keySet(faked.body), path).toEqual(keySet(real.body))
      }
      // The paths nobody serves are violations in the fake (a screen must not call them); the
      // two writes that exist are not.
      expect(fakeViolations).toHaveLength(2)
      fakeViolations.length = 0
    } finally {
      await hq.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// get_digest's `pipeline` (Task 19). The real digest over a fresh hq and over the seed's board,
// against the fake's fixtures: the same keys, the same VALUES on what a seed fixes, and a fake
// that refuses a pipeline hq would never send.
// ---------------------------------------------------------------------------------------------

describe("get_digest's pipeline: the fake and hq agree", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let cookie = ""
  const read = async (path: string): Promise<{ pipeline: unknown } & Record<string, unknown>> => {
    const res = await harnessFetch(hq.app, cookie)(`${BASE}${path}`)
    expect(res.status, path).toBe(200)
    return (await res.json()) as { pipeline: unknown } & Record<string, unknown>
  }
  /** The events and the merges in one order: hq's ties are by id, which a seed cannot fix. */
  const inOrder = (pipeline: unknown) => {
    const p = pipeline as {
      events: { displayId: string; result: string }[]
      merged: { displayId: string }[]
    }
    return {
      ...p,
      events: [...p.events].sort((a, b) =>
        `${a.displayId}:${a.result}`.localeCompare(`${b.displayId}:${b.result}`, "en", {
          numeric: true,
        }),
      ),
      merged: [...p.merged].sort((a, b) =>
        a.displayId.localeCompare(b.displayId, "en", { numeric: true }),
      ),
    }
  }

  // hq's clock is fixed in the harness, and a window excludes its own end: the seed writes at the
  // fixed instant, so the clock moves one minute on once it has.
  const SEEDED_AT = new Date("2026-11-17T12:00:00Z")
  let clock = SEEDED_AT

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => clock })
    cookie = (await hq.signUp("founder@example.com")).cookie
  })
  afterAll(async () => {
    await hq.close()
  })

  it("a fresh hq answers the pipeline the fixture holds: zeros and empty lists, value for value", async () => {
    const real = await read("/v1/digest")
    expect(real.pipeline).toEqual(digestFixture().pipeline)
    expect(real.pipeline).toEqual(emptyDigestPipeline())
    const fake = (await (await createFakeHq().fetch(`${BASE}/v1/digest`)).json()) as typeof real
    expect(Object.keys(fake).sort()).toEqual(Object.keys(real).sort())
  })

  it("the fake's whole-digest schema parses a real hq reply, the Phase 3 part too, and a reply with no pipeline key parses through the client's schema", async () => {
    const real = await read("/v1/digest")
    expect(digestStrict.safeParse(real).success).toBe(true)
    // an older hq sends no pipeline key: the client still reads the rest
    const { pipeline: _omitted, ...older } = real
    expect("pipeline" in older).toBe(false)
    expect(digestSchema.safeParse(older).success).toBe(true)
    expect(digestSchema.parse(older).pipeline).toBeUndefined()
    // ...and the strict fake would not answer with one (hq always sends the key)
    expect(digestStrict.safeParse(older).success).toBe(false)
  })

  it("the seed's pipeline equals digestPipelineFixture on everything a seed fixes (times and uuids aside)", async () => {
    await seedWork({ baseUrl: BASE, cookie, fetch: harnessFetch(hq.app, cookie) })
    clock = new Date(SEEDED_AT.getTime() + 60_000)
    const real = await read("/v1/digest")
    expect(normalized(inOrder(real.pipeline))).toEqual(normalized(inOrder(digestPipelineFixture())))
    // the fake serves it with the same keys, parsed by the client's own schema
    const fake = createFakeHq()
    fake.state.digest = digestFixture({ pipeline: digestPipelineFixture() })
    const faked = await (await fake.fetch(`${BASE}/v1/digest`)).json()
    expect(keySet((faked as { pipeline: unknown }).pipeline)).toEqual(keySet(real.pipeline))
    expect(digestSchema.safeParse(faked).success).toBe(true)
    expect(digestSchema.safeParse(real).success).toBe(true)
  })

  it("the fake accepts a null pipeline and a populated one without recording a violation", async () => {
    const before = fakeViolations.length
    for (const pipeline of [null, emptyDigestPipeline(), digestPipelineFixture()]) {
      const fake = createFakeHq()
      fake.state.digest = digestFixture({ pipeline })
      const res = await fake.fetch(`${BASE}/v1/digest`)
      expect(res.status).toBe(200)
      expect(((await res.json()) as { pipeline: unknown }).pipeline).toEqual(pipeline)
    }
    expect(fakeViolations.length).toBe(before)
  })

  it("the fake refuses to answer with a digest or a pipeline hq would never send", async () => {
    const good = digestFixture({ pipeline: digestPipelineFixture() })
    const p = digestPipelineFixture()
    const { pipeline: _dropped, ...withoutPipeline } = good
    const bad: unknown[] = [
      { ...good, pipeline: { ...p, extra: 1 } },
      { ...good, pipeline: { ...p, stuckAttempts: -1 } },
      { ...good, pipeline: { ...p, opened: 1.5 } },
      { ...good, pipeline: { ...p, needsYou: [{ ...p.needsYou[0], extra: 1 }] } },
      { ...good, pipeline: { ...p, needsYou: [{ ...p.needsYou[0], kind: "default_answer" }] } },
      { ...good, pipeline: { ...p, merged: [{ ...p.merged[0], state: "live" }] } },
      { ...good, pipeline: { ...p, events: [{ ...p.events[0], result: "deployed" }] } },
      { ...good, pipeline: { ...p, events: [{ ...p.events[0], at: undefined }] } },
      { ...good, extra: 1 },
      // hq always sends the key: an older hq's reply is not one the fake may answer with
      withoutPipeline,
    ]
    for (const digest of bad) {
      const fake = createFakeHq()
      fake.state.digest = digest as typeof good
      await expect(fake.fetch(`${BASE}/v1/digest`)).rejects.toThrow()
    }
    // Provoked on purpose: the setup's afterEach would otherwise fail this test.
    fakeViolations.length = 0
  })

  it("with the work tables dropped the real digest parses with pipeline null, in the real hq and in the fake", async () => {
    const dropped = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const droppedCookie = (await dropped.signUp("founder@example.com")).cookie
      for (const table of [
        "work_item_events",
        "verification_windows",
        "merge_approvals",
        "agent_questions",
        "contract_items",
        "pull_requests",
        "attempts",
        "signals",
        "work_items",
      ]) {
        await dropped.db.execute(sql.raw(`drop table "hq"."${table}" cascade`))
      }
      const fake = createFakeHq()
      fake.state.digest = digestFixture({ pipeline: null })
      const fakeBody = (await (await fake.fetch(`${BASE}/v1/digest`)).json()) as Record<
        string,
        unknown
      >
      expect(digestSchema.parse(fakeBody).pipeline).toBeNull()
      const body = (await (
        await harnessFetch(dropped.app, droppedCookie)(`${BASE}/v1/digest`)
      ).json()) as { pipeline: unknown }
      expect(body.pipeline).toBeNull()
      expect(digestSchema.parse(body).pipeline).toBeNull()
      // the same top-level keys, and the key is there with null in both
      expect(Object.keys(fakeBody).sort()).toEqual(Object.keys(body).sort())
      expect(fakeBody.pipeline).toBeNull()
    } finally {
      await dropped.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// The autonomy and readiness routes (A3, A4, A5, A7), real hq against the fake, row for row. The
// real hq is seeded (seed-work, then seed-autonomy) and each case starts the fake from the REAL
// replies, so the same request must answer the same status, error code, error kind, body keys and
// VALUES in both (times, ids and paging numbers aside), and leave the same policy, change log,
// audit, readiness, status and board behind. The strict schemas are the fake's own (fake-autonomy):
// a key hq adds or drops fails the real reply first, a key the fake invents fails its own state.
// The agent's routes (check_attempt_start, record_readiness_result) are real hq only: the app has
// no client method for them, so the fake 404s them and records a violation.
// ---------------------------------------------------------------------------------------------
const ORIGIN_EVIL = "https://evil.example"

/** A reply as a comparison reads it: paging numbers and cursors are the database's, not the contract's. */
function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        k === "seq" ? "<seq>" : k === "nextCursor" ? (v === null ? null : "<cursor>") : scrub(v),
      ]),
    )
  }
  return value
}

interface AStep {
  method: "GET" | "POST"
  path: string
  /** `undefined`: no body; a string is sent as is. */
  body?: unknown
  headers?: Record<string, string>
  status: number
  code: string | null
  kind?: HqErrorKind
  /** The strict schema a 200 reply must parse with (in the real hq and the fake alike). */
  schema?: z.ZodType
}
const aok = { status: 200, code: null } as const
const a400 = { status: 400, code: "BAD_REQUEST" } as const
const a403 = { status: 403, code: "FORBIDDEN" } as const
const a404 = { status: 404, code: "NOT_FOUND" } as const
const a409 = { status: 409, code: "CONFLICT" } as const

const recordedReply = z.strictObject({ recorded: z.number().int() })
const attemptCheckReply = z.strictObject({
  allowed: z.boolean(),
  reason: z.string().nullable(),
  message: z.string().nullable(),
  attemptLimit: z.number().int().nullable(),
})

describe("the fake answers the autonomy and readiness routes as hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  let founderId = ""
  let ids: Record<"review" | "triage" | "exhausted", string>
  // hq's clock: fixed, but the agent's result below must be NEWER than the seeded one (the newest
  // result per check wins, and two at one instant are told apart by a random id)
  let clock = new Date("2026-11-17T12:00:00Z")

  const realFetch = (as: Caller) => harnessFetch(hq.app, cookies[as])
  const readJson = async (path: string): Promise<unknown> => {
    const res = await realFetch("founder")(`${BASE}${path}`)
    expect(res.status, path).toBe(200)
    return res.json()
  }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => clock })
    const founder = await hq.signUp("founder@example.com")
    founderId = founder.userId
    cookies.founder = founder.cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    const seeded = await seedWork({
      baseUrl: BASE,
      cookie: founder.cookie,
      fetch: realFetch("founder"),
    })
    await seedAutonomy({ baseUrl: BASE, cookie: founder.cookie, fetch: realFetch("founder") })
    const board = workBoardSchema.parse(await readJson("/v1/work/board"))
    const byDisplay = (displayId: string | undefined) => {
      const found = board.columns.flatMap((c) => c.items).find((i) => i.displayId === displayId)
      if (!found) throw new Error(`seed left no ${displayId}`)
      return found.id
    }
    ids = {
      review: byDisplay(seeded.ids.pendingMerge),
      triage: byDisplay(seeded.ids.triage),
      exhausted: byDisplay(seeded.ids.exhausted),
    }
  })
  afterAll(async () => {
    await hq.close()
  })

  /**
   * A fake that starts exactly where the real hq is now, who it signs in as included. It carries hq's
   * stored merge verdicts unless `verdicts` is false: then `mergeVerdicts` is empty and the fake must
   * work every verdict out from the item itself, as hq does.
   */
  async function fakeFromReal(as: Caller, opts: { verdicts?: boolean } = {}): Promise<FakeHq> {
    const board = workBoardSchema.parse(await readJson("/v1/work/board"))
    const listed = workItemsPageSchema.parse(await readJson("/v1/work-items?limit=100"))
    const items = Object.fromEntries(
      await Promise.all(
        listed.items.map(async (i) => [
          i.id,
          workItemDetailSchema.parse(await readJson(`/v1/work-items/${i.id}`)),
        ]),
      ),
    )
    const verdicts =
      opts.verdicts === false
        ? {}
        : Object.fromEntries(
            await Promise.all(
              listed.items.map(async (i) => [
                i.id,
                mergeVerdictStrict.parse(await readJson(`/v1/work-items/${i.id}/merge-verdict`)),
              ]),
            ),
          )
    return createFakeHq({
      caller: as,
      user: { id: founderId, email: "founder@example.com", name: "founder@example.com" },
      workBoard: board,
      workItems: items,
      mergeVerdicts: verdicts,
      factoryStatus: (await readJson("/v1/factory/status")) as FakeHqState["factoryStatus"],
      autonomy: autonomyPolicyStrict.parse(await readJson("/v1/autonomy/policy")),
      readiness: readinessStrict.parse(await readJson("/v1/readiness")),
      policyChanges: changesStrict.parse(await readJson("/v1/autonomy/policy/changes?limit=50"))
        .changes,
      audit: auditStrict.parse(await readJson("/v1/autonomy/audit?limit=100")).events,
    })
  }

  async function run(steps: AStep[], send: typeof fetch) {
    const out: {
      status: number
      code: string | null
      kind: HqErrorKind | null
      keys: string[]
      body: unknown
      schemaOk: boolean
    }[] = []
    for (const step of steps) {
      const init: RequestInit = { method: step.method, headers: { ...step.headers } }
      if (step.method === "POST" && step.body !== undefined) {
        ;(init.headers as Record<string, string>)["content-type"] ??= "application/json"
        init.body = typeof step.body === "string" ? step.body : JSON.stringify(step.body)
      }
      const seen = await observe(await send(`${BASE}${step.path}`, init))
      out.push({
        status: seen.status,
        code: errorCodeOf(seen.body),
        kind: seen.status >= 400 ? errorFromReply(seen.status, seen.headers, seen.json).kind : null,
        keys: keySet(seen.body),
        body: scrub(normalized(seen.body)),
        schemaOk:
          seen.status === 200 && step.schema ? step.schema.safeParse(seen.body).success : true,
      })
    }
    return out
  }

  const AFTER = [
    "/v1/autonomy/policy",
    "/v1/autonomy/policy/changes?limit=50",
    "/v1/autonomy/audit?limit=100",
    "/v1/readiness",
    "/v1/factory/status",
    "/v1/work/board",
  ]

  /**
   * One case: the fake starts from the real state, both run the steps, and each must answer the
   * steps as `expected` says, answer each other value for value, and leave the same state behind.
   */
  async function compare(as: Caller, steps: AStep[], opts: { after?: boolean } = {}) {
    const fake = await fakeFromReal(as)
    const real = await run(steps, realFetch(as))
    const faked = await run(steps, fake.fetch)
    const expected = steps.map((s) => ({ status: s.status, code: s.code }))
    expect(
      real.map((r) => ({ status: r.status, code: r.code })),
      "real",
    ).toEqual(expected)
    expect(
      faked.map((r) => ({ status: r.status, code: r.code })),
      "fake",
    ).toEqual(expected)
    expect(real.every((r) => r.schemaOk)).toBe(true)
    expect(faked.every((r) => r.schemaOk)).toBe(true)
    steps.forEach((step, i) => {
      if (step.kind) expect(real[i]?.kind, step.path).toBe(step.kind)
    })
    expect(faked.map((r) => r.kind)).toEqual(real.map((r) => r.kind))
    expect(faked.map((r) => r.keys)).toEqual(real.map((r) => r.keys))
    // value for value, step by step (the first mismatch names the request)
    steps.forEach((step, i) => {
      expect(faked[i]?.body, `${step.method} ${step.path}`).toEqual(real[i]?.body)
    })
    if (opts.after !== false && as === "founder") {
      // the fake reads from its own state; a violation it recorded would fail the test by name
      for (const path of AFTER) {
        const realAfter = scrub(normalized(await readJson(path)))
        const fakeRes = await fake.fetch(`${BASE}${path}`)
        expect(fakeRes.status, path).toBe(200)
        expect(scrub(normalized(await fakeRes.json())), `after: ${path}`).toEqual(realAfter)
      }
    }
  }

  const current = async () => autonomyPolicyStrict.parse(await readJson("/v1/autonomy/policy"))

  it("the reads: policy (with and without a repo), the change log, the audit, readiness and merge verdicts", async () => {
    await compare("founder", [
      { method: "GET", path: "/v1/autonomy/policy", ...aok, schema: autonomyPolicyStrict },
      {
        method: "GET",
        path: "/v1/autonomy/policy?repo=acme/web",
        ...aok,
        schema: autonomyPolicyStrict,
      },
      {
        method: "GET",
        path: "/v1/autonomy/policy?repo=other/none",
        ...aok,
        schema: autonomyPolicyStrict,
      },
      { method: "GET", path: "/v1/autonomy/policy?repo=nope", ...a400 },
      { method: "GET", path: "/v1/autonomy/policy/changes", ...aok, schema: changesStrict },
      { method: "GET", path: "/v1/autonomy/policy/changes?limit=1", ...aok, schema: changesStrict },
      { method: "GET", path: "/v1/autonomy/policy/changes?limit=0", ...a400 },
      { method: "GET", path: "/v1/autonomy/policy/changes?limit=51", ...a400 },
      { method: "GET", path: "/v1/autonomy/policy/changes?cursor=abc", ...a400 },
      { method: "GET", path: "/v1/autonomy/audit", ...aok, schema: auditStrict },
      { method: "GET", path: "/v1/autonomy/audit?kind=policy_saved", ...aok, schema: auditStrict },
      {
        method: "GET",
        path: "/v1/autonomy/audit?kind=paused&limit=1",
        ...aok,
        schema: auditStrict,
      },
      { method: "GET", path: "/v1/autonomy/audit?kind=nope", ...a400 },
      { method: "GET", path: "/v1/autonomy/audit?limit=101", ...a400 },
      { method: "GET", path: "/v1/autonomy/audit?cursor=0", ...a400 },
      { method: "GET", path: "/v1/readiness", ...aok, schema: readinessStrict },
      { method: "GET", path: "/v1/readiness?repo=acme/web", ...aok, schema: readinessStrict },
      { method: "GET", path: "/v1/readiness?repo=Acme/Web", ...aok, schema: readinessStrict },
      { method: "GET", path: "/v1/readiness?repo=other/none", ...aok, schema: readinessStrict },
      { method: "GET", path: "/v1/readiness?repo=nope", ...a400 },
      {
        method: "GET",
        path: `/v1/work-items/${ids.review}/merge-verdict`,
        ...aok,
        schema: mergeVerdictStrict,
      },
      {
        method: "GET",
        path: `/v1/work-items/${ids.triage}/merge-verdict`,
        ...aok,
        schema: mergeVerdictStrict,
      },
      {
        method: "GET",
        path: `/v1/work-items/${ids.exhausted}/merge-verdict`,
        ...aok,
        schema: mergeVerdictStrict,
      },
      { method: "GET", path: "/v1/work-items/FAC-999999/merge-verdict", ...a404 },
      { method: "GET", path: "/v1/work-items/nope/merge-verdict", ...a400 },
    ])
  })

  it("a change-log or audit page follows its cursor to the same next page in both", async () => {
    // the seed saves one version; a second makes the change log two pages long
    const before = await current()
    const next = structuredClone(before.policy)
    next.attempts.perDay = before.policy.attempts.perDay === 29 ? 28 : 29
    const saved = await realFetch("founder")(`${BASE}/v1/autonomy/policy`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ baseVersion: before.version, policy: next, note: "a second version" }),
    })
    expect(saved.status).toBe(200)
    const fake = await fakeFromReal("founder")
    const pages = async (send: typeof fetch, path: string) => {
      const first = await observe(await send(`${BASE}${path}?limit=1`))
      const cursor = (first.body as { nextCursor: string | null }).nextCursor
      expect(cursor, path).not.toBeNull()
      const second = await observe(await send(`${BASE}${path}?limit=1&cursor=${cursor}`))
      return [scrub(normalized(first.body)), scrub(normalized(second.body))]
    }
    for (const path of ["/v1/autonomy/audit", "/v1/autonomy/policy/changes"]) {
      expect(await pages(fake.fetch, path), path).toEqual(await pages(realFetch("founder"), path))
    }
  })

  it("validate_autonomy_policy: ok, a level above the ceiling, an unknown key, null, nothing, a list", async () => {
    const now = await current()
    const wide = structuredClone(now.policy)
    wide.autonomy.sentry = "auto_merge"
    const money = { ...structuredClone(now.policy), capUsd: 5 }
    await compare("founder", [
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: { policy: now.policy },
        ...aok,
        schema: validationStrict,
      },
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: { policy: wide },
        ...aok,
        schema: validationStrict,
      },
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: { policy: money },
        ...aok,
        schema: validationStrict,
      },
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: { policy: null },
        ...aok,
        schema: validationStrict,
      },
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: {},
        ...aok,
        schema: validationStrict,
      },
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: { policy: [] },
        ...aok,
        schema: validationStrict,
      },
    ])
  })

  it("update_autonomy_policy: 200 then 409 on the same base, the refusals, and the log, audit and policy it leaves", async () => {
    const now = await current()
    const next = structuredClone(now.policy)
    next.attempts.perDay = now.policy.attempts.perDay === 41 ? 42 : 41
    const wide = structuredClone(now.policy)
    wide.autonomy.sentry = "auto_merge"
    const many = { ...structuredClone(wide), capUsd: 5 }
    many.attempts.perDay = 9999
    const v = now.version
    const url = "/v1/autonomy/policy"
    await compare("founder", [
      {
        method: "POST",
        path: url,
        body: { baseVersion: v, policy: next, note: "  one more a day  " },
        ...aok,
        schema: savedStrict,
      },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v, policy: next },
        ...a409,
        kind: "conflict",
      },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v + 1, policy: next },
        ...a400,
        kind: "bad-request",
      },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v + 1, policy: wide },
        ...a400,
        kind: "bad-request",
      },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v + 1, policy: many },
        ...a400,
        kind: "bad-request",
      },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v + 1, policy: "no" },
        ...a400,
        kind: "bad-request",
      },
      { method: "POST", path: url, body: { baseVersion: v + 1 }, ...a400 },
      { method: "POST", path: url, body: { baseVersion: v, policy: wide }, ...a409 },
      { method: "POST", path: url, body: { baseVersion: -1, policy: next }, ...a400 },
      { method: "POST", path: url, body: { baseVersion: 1.5, policy: next }, ...a400 },
      { method: "POST", path: url, body: { policy: next }, ...a400 },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v + 1, policy: next, note: "x".repeat(501) },
        ...a400,
      },
      {
        method: "POST",
        path: url,
        body: { baseVersion: v + 1, policy: next, replaceUnreadable: v + 1 },
        ...a409,
      },
      { method: "POST", path: url, body: "not json", ...a400 },
      {
        method: "POST",
        path: url,
        body: {
          baseVersion: v + 1,
          policy: { ...next, attempts: { ...next.attempts, perDay: 43 } },
          note: "again",
        },
        ...aok,
        schema: savedStrict,
      },
    ])
  })

  it("pause_agents and resume_agents: idempotent, one audit row each, the same state in the policy and the status", async () => {
    const p = "/v1/autonomy/pause"
    const r = "/v1/autonomy/resume"
    await compare("founder", [
      { method: "POST", path: r, body: {}, ...aok, schema: resumeStrict },
      { method: "POST", path: p, body: { note: "hold on" }, ...aok, schema: pauseStrict },
      { method: "POST", path: p, body: { note: "again" }, ...aok, schema: pauseStrict },
      { method: "GET", path: "/v1/autonomy/policy", ...aok, schema: autonomyPolicyStrict },
      { method: "GET", path: "/v1/factory/status", ...aok },
      { method: "POST", path: r, body: { note: "ok" }, ...aok, schema: resumeStrict },
      { method: "POST", path: r, body: {}, ...aok, schema: resumeStrict },
      { method: "POST", path: p, body: { note: "   " }, ...aok, schema: pauseStrict },
      { method: "POST", path: r, body: { note: "y".repeat(400) }, ...aok, schema: resumeStrict },
      { method: "POST", path: p, body: { note: "z".repeat(400) }, ...aok, schema: pauseStrict },
      { method: "GET", path: "/v1/autonomy/policy", ...aok, schema: autonomyPolicyStrict },
      { method: "POST", path: r, body: {}, ...aok, schema: resumeStrict },
      { method: "POST", path: p, body: { note: "w".repeat(501) }, ...a400, kind: "bad-request" },
      { method: "POST", path: r, body: { note: "w".repeat(501) }, ...a400 },
      { method: "POST", path: p, body: { note: 5 }, ...a400 },
      { method: "POST", path: p, body: "[]", ...a400 },
      { method: "POST", path: p, body: { founderId: "x" }, ...aok, schema: pauseStrict },
      { method: "POST", path: r, body: {}, ...aok, schema: resumeStrict },
    ])
  })

  it("the readiness writes: attest, probe request and setup, their refusals, and what they leave behind", async () => {
    const attest = "/v1/readiness/attestations"
    const probe = "/v1/readiness/probe-requests"
    const setup = "/v1/readiness/setups"
    await compare("founder", [
      {
        method: "POST",
        path: attest,
        body: { repo: "acme/web", checkId: "one_command", note: "ran it" },
        ...aok,
        schema: attestedStrict,
      },
      {
        method: "POST",
        path: attest,
        body: { repo: "Acme/Web", checkId: "revert_rollback", note: "  tried  " },
        ...aok,
        schema: attestedStrict,
      },
      { method: "GET", path: "/v1/readiness?repo=acme/web", ...aok, schema: readinessStrict },
      {
        method: "POST",
        path: attest,
        body: { repo: "acme/web", checkId: "e2e_core_journeys", note: "x" },
        ...a400,
        kind: "bad-request",
      },
      {
        method: "POST",
        path: attest,
        body: { repo: "acme/web", checkId: "nope", note: "x" },
        ...a400,
      },
      {
        method: "POST",
        path: attest,
        body: { repo: "acme/web", checkId: "one_command", note: "" },
        ...a400,
      },
      {
        method: "POST",
        path: attest,
        body: { repo: "acme/web", checkId: "one_command", note: "x".repeat(301) },
        ...a400,
      },
      {
        method: "POST",
        path: attest,
        body: { repo: "other/unknown", checkId: "one_command", note: "x" },
        ...a400,
      },
      {
        method: "POST",
        path: attest,
        body: { repo: "nope", checkId: "one_command", note: "x" },
        ...a400,
      },
      {
        method: "POST",
        path: probe,
        body: { repo: "acme/web" },
        ...aok,
        schema: probeRequestedStrict,
      },
      {
        method: "POST",
        path: probe,
        body: { repo: "acme/web" },
        ...aok,
        schema: probeRequestedStrict,
      },
      { method: "POST", path: probe, body: { repo: "nope" }, ...a400 },
      {
        method: "POST",
        path: probe,
        body: { repo: "other/asked" },
        ...aok,
        schema: probeRequestedStrict,
      },
      { method: "GET", path: "/v1/readiness", ...aok, schema: readinessStrict },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "e2e_on_production" },
        ...aok,
        schema: setupStrict,
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "e2e_on_production" },
        ...a409,
        kind: "conflict",
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "e2e_core_journeys", journeyId: "invoice-export" },
        ...aok,
        schema: setupStrict,
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "e2e_core_journeys", journeyId: "not-in-results" },
        ...a400,
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "e2e_core_journeys" },
        ...a400,
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "e2e_on_production", journeyId: "x" },
        ...a400,
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "acme/web", checkId: "preview_deploys" },
        ...a400,
      },
      {
        method: "POST",
        path: setup,
        body: { repo: "other/unknown", checkId: "e2e_on_production" },
        ...a400,
      },
      { method: "GET", path: "/v1/readiness?repo=acme/web", ...aok, schema: readinessStrict },
    ])
  })

  it("merge verdicts the fake works out itself equal hq's: Tier 3 with paths known, Tier 1 without, a setup's class", async () => {
    // a setup request makes a work item whose class is readiness_setup (hq's setup row names it)
    const made = await realFetch("founder")(`${BASE}/v1/readiness/setups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: "acme/web",
        checkId: "e2e_core_journeys",
        journeyId: "invoice-export",
      }),
    })
    expect([200, 409]).toContain(made.status)
    const listed = workItemsPageSchema.parse(await readJson("/v1/work-items?limit=100"))
    const steps: AStep[] = listed.items.map((i) => ({
      method: "GET",
      path: `/v1/work-items/${i.id}/merge-verdict`,
      ...aok,
      schema: mergeVerdictStrict,
    }))
    // the fake holds NO stored verdict: every answer below is its own
    const fake = await fakeFromReal("founder", { verdicts: false })
    expect(fake.state.mergeVerdicts).toEqual({})
    const real = await run(steps, realFetch("founder"))
    const faked = await run(steps, fake.fetch)
    expect(real.every((r) => r.status === 200 && r.schemaOk)).toBe(true)
    expect(faked.every((r) => r.status === 200 && r.schemaOk)).toBe(true)
    steps.forEach((step, i) => {
      expect(faked[i]?.body, step.path).toEqual(real[i]?.body)
    })
    const bodies = real.map(
      (r) => r.body as { signalClass: string; tier: string; pathsKnown: boolean },
    )
    // the default review item has a complete, reviewed file list: hq says Tier 3, paths known
    const review = listed.items.findIndex((i) => i.id === ids.review)
    expect(bodies[review]).toMatchObject({ tier: "tier3", pathsKnown: true })
    expect(bodies.some((b) => b.tier === "tier1" && !b.pathsKnown)).toBe(true)
    expect(bodies.some((b) => b.signalClass === "readiness_setup")).toBe(true)
    expect(fakeViolations).toHaveLength(0)
  })

  it("every founder operation: signed out is 401, a non-founder 403, a foreign Origin 403, with the same kind", async () => {
    const writes: [string, unknown][] = [
      ["/v1/autonomy/policy", { baseVersion: 0, policy: {} }],
      ["/v1/autonomy/pause", {}],
      ["/v1/autonomy/resume", {}],
      ["/v1/readiness/attestations", { repo: "acme/web", checkId: "one_command", note: "x" }],
      ["/v1/readiness/probe-requests", { repo: "acme/web" }],
      ["/v1/readiness/setups", { repo: "acme/web", checkId: "e2e_on_production" }],
    ]
    const reads = [
      "/v1/autonomy/policy",
      "/v1/autonomy/policy/changes",
      "/v1/autonomy/audit",
      "/v1/readiness",
      `/v1/work-items/${ids.review}/merge-verdict`,
    ]
    const posts: AStep[] = writes.flatMap(([path, body]) => [
      {
        method: "POST" as const,
        path,
        body,
        status: 401,
        code: "UNAUTHORIZED",
        kind: "unauthorized" as const,
      },
    ])
    await compare("signed-out", [
      ...posts,
      ...reads.map((path) => ({ method: "GET" as const, path, status: 401, code: "UNAUTHORIZED" })),
      {
        method: "POST",
        path: "/v1/autonomy/policy/validation",
        body: {},
        status: 401,
        code: "UNAUTHORIZED",
      },
    ])
    await compare("non-founder", [
      ...writes.map(([path, body]) => ({
        method: "POST" as const,
        path,
        body,
        ...a403,
        kind: "forbidden" as const,
      })),
      ...reads.map((path) => ({ method: "GET" as const, path, ...a403 })),
      // validation is a POST that writes nothing, and it is still the founders' only
      { method: "POST", path: "/v1/autonomy/policy/validation", body: {}, ...a403 },
    ])
    // a foreign Origin: hq answers 403 with the trusted-origin message, which the client reads apart
    await compare(
      "founder",
      writes.map(([path, body]) => ({
        method: "POST" as const,
        path,
        body,
        headers: { origin: ORIGIN_EVIL },
        ...a403,
        kind: "untrusted-origin" as const,
      })),
      { after: false },
    )
    // and refused writes left nothing behind
    const before = scrub(normalized(await readJson("/v1/autonomy/audit?limit=100")))
    await run(
      writes.map(([path, body]) => ({
        method: "POST" as const,
        path,
        body,
        headers: { origin: ORIGIN_EVIL },
        ...a403,
      })),
      realFetch("founder"),
    )
    await run(
      writes.map(([path, body]) => ({ method: "POST" as const, path, body, ...a403 })),
      realFetch("non-founder"),
    )
    expect(scrub(normalized(await readJson("/v1/autonomy/audit?limit=100")))).toEqual(before)
  })

  it("the agent's own routes are real hq only: the strict reply, the read-back, 403 and 401; the fake 404s", async () => {
    const attempt = "/v1/autonomy/attempt-checks"
    const results = "/v1/readiness/results"
    const post = (as: Caller, path: string, body: unknown) =>
      realFetch(as)(`${BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const sent: [string, unknown][] = [
      [attempt, {}],
      [
        results,
        {
          repo: "acme/web",
          results: [
            { checkId: "preview_deploys", status: "pass", detail: "found", evidence: ["a"] },
          ],
        },
      ],
    ]

    // check_attempt_start: a founder reads the strict schema, a non-founder is 403, signed out is 401
    const founder = await post("founder", attempt, {})
    expect(founder.status).toBe(200)
    expect(attemptCheckReply.parse(await founder.json())).toMatchObject({ allowed: true })
    const stranger = await post("non-founder", attempt, {})
    expect(stranger.status).toBe(403)
    expect(errorEnvelopeSchema.parse(await stranger.json()).error.code).toBe("FORBIDDEN")
    const out = await post("signed-out", attempt, {})
    expect(out.status).toBe(401)
    expect(errorEnvelopeSchema.parse(await out.json()).error.code).toBe("UNAUTHORIZED")

    // record_readiness_result: the strict reply, the read after it, and a non-founder is 403
    clock = new Date(clock.getTime() + 60_000)
    const recorded = await post("founder", results, sent[1]?.[1])
    expect(recorded.status).toBe(200)
    expect(recordedReply.parse(await recorded.json())).toEqual({ recorded: 1 })
    const read = readinessStrict.parse(await readJson("/v1/readiness?repo=acme/web"))
    const check = read.repos[0]?.groups
      .flatMap((g) => g.checks)
      .find((c) => c.id === "preview_deploys")
    expect(check).toMatchObject({
      status: "pass",
      source: "probe",
      finding: "found",
      evidence: ["a"],
    })
    const refused = await post("non-founder", results, { repo: "acme/web", results: [] })
    expect(refused.status).toBe(403)
    expect(errorEnvelopeSchema.parse(await refused.json()).error.code).toBe("FORBIDDEN")

    // the fake has no client method for either: a 404, and a violation it records
    const fake = createFakeHq()
    for (const [path, body] of sent) {
      const faked = await observe(
        await fake.fetch(`${BASE}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
      expect(faked.status, path).toBe(404)
      expect(errorCodeOf(faked.body), path).toBe("NOT_FOUND")
    }
    expect(fakeViolations).toHaveLength(2)
    fakeViolations.length = 0
  })

  it("the client reads both the same way: the same kinds, and a pause is one POST in each", async () => {
    const fake = await fakeFromReal("founder")
    const kindOf = async (call: Promise<unknown>): Promise<HqErrorKind | "ok"> =>
      call.then(
        () => "ok" as const,
        (error: { kind: HqErrorKind }) => error.kind,
      )
    const real = createHqClient({ baseUrl: BASE, fetch: realFetch("founder") })
    const faked = createHqClient({ baseUrl: BASE, fetch: fake.fetch })
    const now = await current()
    for (const client of [real, faked]) {
      const state = await client.getAutonomyPolicy()
      expect(autonomyPolicySchema.safeParse(state).success).toBe(true)
      expect(
        await kindOf(client.updateAutonomyPolicy({ baseVersion: 0, policy: now.policy })),
      ).toBe("conflict")
      expect(
        await kindOf(client.updateAutonomyPolicy({ baseVersion: now.version, policy: now.policy })),
      ).toBe("bad-request")
      expect(await kindOf(client.getMergeVerdict("FAC-999999"))).toBe("not-found")
      expect(await kindOf(client.requestReadinessProbe("bad"))).toBe("bad-request")
      expect(await kindOf(client.getReadiness({ repo: "acme/web" }))).toBe("ok")
    }
    const stranger = createHqClient({ baseUrl: BASE, fetch: realFetch("non-founder") })
    expect(await kindOf(stranger.pauseAgents())).toBe("forbidden")
    expect(
      await kindOf(
        createHqClient({ baseUrl: BASE, fetch: realFetch("signed-out") }).resumeAgents(),
      ),
    ).toBe("unauthorized")
  })
})

describe("the autonomy and readiness fixtures are what a fresh hq returns", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let cookie = ""
  const read = async (path: string): Promise<unknown> => {
    const res = await harnessFetch(hq.app, cookie)(`${BASE}${path}`)
    expect(res.status, path).toBe(200)
    return res.json()
  }
  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookie = (await hq.signUp("founder@example.com")).cookie
    await seedItem(hq.db, { repo: "acme/web" })
  })
  afterAll(async () => {
    await hq.close()
  })

  it("autonomyPolicyFixture equals a fresh hq's get_autonomy_policy, value for value", async () => {
    expect(await read("/v1/autonomy/policy")).toEqual(autonomyPolicyFixture())
    expect(autonomyPolicyStrict.safeParse(autonomyPolicyFixture()).success).toBe(true)
  })

  it("readinessFixture equals a fresh hq's get_readiness for a repo with work and no results, value for value", async () => {
    expect(await read("/v1/readiness")).toEqual(readinessFixture())
    expect(readinessStrict.safeParse(readinessFixture()).success).toBe(true)
  })

  it("the empty change log and audit are what a fresh hq returns, and the status carries autonomy", async () => {
    expect(await read("/v1/autonomy/policy/changes")).toEqual({ changes: [], nextCursor: null })
    expect(await read("/v1/autonomy/audit")).toEqual({ events: [], nextCursor: null })
    expect(((await read("/v1/factory/status")) as { autonomy: unknown }).autonomy).toEqual(
      factoryStatusFixture().autonomy,
    )
  })

  it("the fake refuses a fixture hq would never send: an extra key, a bad level, a pause that disagrees", async () => {
    const bad = { ...autonomyPolicyFixture(), extra: 1 } as ReturnType<typeof autonomyPolicyFixture>
    expect(() => createFakeHq({ autonomy: bad })).toThrow(FakeHqError)
    const hqFake = createFakeHq()
    hqFake.state.autonomy = {
      ...autonomyPolicyFixture(),
      effective: {
        ...autonomyPolicyFixture().effective,
        sentry: { level: "turbo" as never, limitedBy: null },
      },
    }
    await expect(hqFake.fetch("/v1/autonomy/policy")).rejects.toBeInstanceOf(FakeHqError)
    expect(fakeViolations).toHaveLength(1)
    fakeViolations.length = 0
    expect(() =>
      createFakeHq({
        autonomy: autonomyPolicyFixture({
          pause: { paused: true, since: "2026-11-17T11:00:00.000Z", by: "u", note: null },
        }),
        // the status says running while the policy says paused: hq never sends both
        factoryStatus: factoryStatusFixture({ autonomy: { paused: false } }),
      }),
    ).toThrow(FakeHqError)
  })
})

describe("a stored policy that does not read: the fake answers as hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let cookie = ""
  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    const founder = await hq.signUp("founder@example.com")
    cookie = founder.cookie
    // version 1 is stored and is not a policy: the shape does not match
    await hq.db.transaction((tx) =>
      insertPolicyVersion(tx, {
        version: 1,
        config: {} as never,
        createdAt: new Date("2026-11-17T11:00:00Z"),
        createdBy: founder.userId,
        note: null,
      }),
    )
  })
  afterAll(async () => {
    await hq.close()
  })

  const ask = async (send: typeof fetch, method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await send(`${BASE}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, json: (await res.json()) as Record<string, unknown> }
  }

  it("the read fails closed with hq's 500 naming the version; the status still carries the pause", async () => {
    const fake = createFakeHq({ autonomyUnreadable: { version: 1 } })
    const real = await ask(harnessFetch(hq.app, cookie), "GET", "/v1/autonomy/policy")
    const faked = await ask(fake.fetch, "GET", "/v1/autonomy/policy")
    expect(real.status).toBe(500)
    expect(faked.status).toBe(500)
    expect(faked.json).toEqual(real.json)
    expect(JSON.stringify(real.json)).toContain(
      "The stored policy is unreadable: version 1 does not match",
    )
    const err = errorFromReply(500, new Headers(), real.json)
    expect(err.kind).toBe("server")
    const status = await ask(harnessFetch(hq.app, cookie), "GET", "/v1/factory/status")
    expect(status.status).toBe(200)
    expect((status.json as { autonomy: { paused: boolean } }).autonomy.paused).toBe(false)
  })

  it("a save needs both fields to name the stored version; the refusals read the same, the repair is one 200", async () => {
    const fake = createFakeHq({ autonomyUnreadable: { version: 1 } })
    const policy = structuredClone(DEFAULT_POLICY)
    const steps: { body: Record<string, unknown>; status: number }[] = [
      // no opt-in: refused, and the refusal says the stored policy has to be repaired
      { body: { baseVersion: 1, policy }, status: 400 },
      // a stale picture of the version, either field
      { body: { baseVersion: 0, replaceUnreadable: 1, policy }, status: 409 },
      { body: { baseVersion: 1, replaceUnreadable: 2, policy }, status: 409 },
      { body: { baseVersion: 2, replaceUnreadable: 2, policy }, status: 409 },
      // the opt-in does not skip validation
      {
        body: {
          baseVersion: 1,
          replaceUnreadable: 1,
          policy: {
            ...structuredClone(policy),
            autonomy: { ...policy.autonomy, sentry: "auto_merge" },
          },
        },
        status: 400,
      },
      // the repair
      { body: { baseVersion: 1, replaceUnreadable: 1, policy, note: "repair" }, status: 200 },
    ]
    for (const step of steps) {
      const real = await ask(harnessFetch(hq.app, cookie), "POST", "/v1/autonomy/policy", step.body)
      const faked = await ask(fake.fetch, "POST", "/v1/autonomy/policy", step.body)
      expect(real.status, JSON.stringify(step.body)).toBe(step.status)
      expect(faked.status, JSON.stringify(step.body)).toBe(step.status)
      if (step.status === 200) {
        expect((faked.json as { version: number }).version).toBe(
          (real.json as { version: number }).version,
        )
        expect(real.json.version).toBe(2)
        expect(Object.keys(faked.json).sort()).toEqual(Object.keys(real.json).sort())
        // the client must read it: a repair diffs against the stored garbage, so a change has no `before`
        expect(savedStrict.safeParse(real.json).success).toBe(true)
        expect(savedPolicyReplySchema.safeParse(real.json).success).toBe(true)
        expect(savedPolicyReplySchema.safeParse(faked.json).success).toBe(true)
        const noBefore = (r: { json: Record<string, unknown> }) =>
          (r.json.changes as Record<string, unknown>[]).every((c) => !("before" in c))
        // `every` is true of an empty list: the repair must report changes, and the same leaves on both
        const changePaths = (r: { json: Record<string, unknown> }) =>
          (r.json.changes as { path: string }[]).map((c) => c.path).sort()
        expect(changePaths(real).length).toBeGreaterThan(0)
        expect(changePaths(faked)).toEqual(changePaths(real))
        expect(noBefore(real)).toBe(true)
        expect(noBefore(faked)).toBe(true)
      } else {
        expect(faked.json).toEqual(real.json)
      }
    }
    // afterwards both read again, at version 2, as the defaults
    const real = await ask(harnessFetch(hq.app, cookie), "GET", "/v1/autonomy/policy")
    const faked = await ask(fake.fetch, "GET", "/v1/autonomy/policy")
    expect(real.status).toBe(200)
    expect(faked.status).toBe(200)
    expect(real.json.version).toBe(2)
    expect(faked.json.version).toBe(2)
    expect(real.json.policy).toEqual(DEFAULT_POLICY)
    expect(faked.json.policy).toEqual(DEFAULT_POLICY)
    expect(fake.state.autonomyUnreadable).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Intent and designs (Phase 6). The real side is hq's app on PGlite with the world
// scripts/seed-intent.mjs makes, plus the edge cases the cases below need (a spec that does not
// read, a design whose pull request moved, one merged at a head nobody accepted, one with an
// accepted version still unmerged); the fake starts each case from the REAL replies, so the same
// request must answer the same status, error code, error kind, body keys and VALUES in both (times
// and ids aside), refuse what hq refuses with hq's own words, and leave the same goals, specs,
// designs, board and status behind. The agent's routes (record_design_version, reply_design_comment,
// record_design_pull_request, list_design_requests, the refinement drafts) are real hq only: the app
// has no client method for them, so the fake 404s them and records a violation.
// ---------------------------------------------------------------------------------------------
describe("the fake answers the intent and design routes as hq does", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  const cookies = {} as Record<Caller, string>
  let founderId = ""
  // a clock that ticks, so a comment really is later than the version it follows (hq's status rule)
  let tick = 0
  const clock = () => new Date(Date.parse("2026-11-17T09:00:00Z") + ++tick * 1000)
  const NONE = "00000000-0000-4000-8000-000000000001"
  const ids = {} as Record<
    | "activation"
    | "checkout"
    | "billing"
    | "linked"
    | "specChecklist"
    | "specCheckout"
    | "specLegacy"
    | "checklist"
    | "notes"
    | "empty"
    | "moved"
    | "merged"
    | "noted"
    | "twoAccepted"
    | "twoOpen",
    string
  >
  let comments: string[] = []

  const realFetch = (as: Caller) => harnessFetch(hq.app, cookies[as])
  const readJson = async (path: string): Promise<unknown> => {
    const res = await realFetch("founder")(`${BASE}${path}`)
    expect(res.status, path).toBe(200)
    return res.json()
  }
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const res = await realFetch("founder")(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    expect(res.status, `POST ${path}`).toBe(200)
    return (await res.json()) as Record<string, unknown>
  }
  const SVG = (name: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>${name}</title></svg>`
  const sha = (n: number) => n.toString(16).padStart(40, "0")

  /** A design with one recorded version (and optionally its open pull request). */
  async function designWith(slug: string, ext: "svg" | "md", pr?: number): Promise<string> {
    const made = await post("/v1/designs", {
      name: slug,
      slug,
      extension: ext,
      repo: "acme/web",
    })
    const designId = made.designId as string
    await post(`/v1/designs/${designId}/versions`, {
      branch: `agent/design-${slug}-v1`,
      headSha: sha(pr ?? 1),
      summary: `First draft of ${slug}`,
      content: ext === "svg" ? SVG(slug) : `# ${slug}`,
    })
    if (pr !== undefined) {
      await post("/v1/design-pull-requests", {
        branch: `agent/design-${slug}-v1`,
        number: pr,
        state: "open",
        headSha: sha(pr),
      })
    }
    return designId
  }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: clock })
    const founder = await hq.signUp("founder@example.com")
    founderId = founder.userId
    cookies.founder = founder.cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    await seedIntent({ baseUrl: BASE, cookie: founder.cookie, fetch: realFetch("founder") })
    const goals = goalsStrict.parse(await readJson("/v1/goals")).goals
    const goalId = (name: string) => goals.find((g) => g.name === name)?.id as string
    ids.activation = goalId("Onboarding activation")
    ids.checkout = goalId("Fewer checkout drop-offs")
    ids.billing = goalId("Self-serve billing")
    ids.specChecklist = specStrict.parse(await readJson("/v1/specs/onboarding-checklist")).id
    ids.specCheckout = specStrict.parse(await readJson("/v1/specs/checkout-summary")).id
    const listed = designsStrict.parse(await readJson("/v1/designs")).designs
    ids.checklist = listed.find((d) => d.slug === "onboarding-checklist")?.id as string
    ids.notes = listed.find((d) => d.slug === "onboarding-notes")?.id as string
    comments = designStrict
      .parse(await readJson("/v1/designs/onboarding-checklist"))
      .comments.map((c) => c.id)

    // a goal that reads its linked items, one the cases may enter values for no
    ids.linked = (
      await post("/v1/goals", {
        name: "Linked items goal",
        metric: { source: "items_done", label: "Items done" },
      })
    ).goalId as string
    // a spec whose newest body does not read (a legacy row): fields and steps are empty
    const legacy = await post("/v1/specs", {
      goalId: ids.billing,
      slug: "legacy-spec",
      title: "Legacy spec",
      repo: "acme/web",
      fields: specStrict.parse(await readJson("/v1/specs/onboarding-checklist")).fields,
    })
    ids.specLegacy = legacy.specId as string
    const [entry] = await hq.db.select().from(entries).where(eq(entries.slug, "legacy-spec"))
    await hq.db.insert(entryVersions).values({
      id: crypto.randomUUID(),
      entryId: (entry as { id: string }).id,
      version: 2,
      title: "Legacy spec",
      body: { text: "not a spec" },
      source: null,
      authorType: "agent",
      authorId: "legacy",
      runId: null,
      createdAt: clock(),
    })
    // a design with no version yet, one whose pull request moved, one merged at a head nobody
    // accepted, one ready for a note, and one with an accepted version still unmerged
    ids.empty = (
      await post("/v1/designs", {
        name: "Empty",
        slug: "empty-case",
        extension: "md",
        repo: "acme/web",
      })
    ).designId as string
    ids.moved = await designWith("moved-case", "md", 301)
    await post("/v1/design-pull-requests", {
      branch: "agent/design-moved-case-v1",
      number: 301,
      state: "open",
      headSha: sha(9301),
    })
    ids.merged = await designWith("merged-case", "svg", 302)
    await post("/v1/design-pull-requests", {
      branch: "agent/design-merged-case-v1",
      number: 302,
      state: "merged",
      headSha: sha(302),
    })
    ids.noted = await designWith("noted-case", "svg", 303)
    ids.twoAccepted = await designWith("two-case", "md", 304)
    await post(`/v1/designs/${ids.twoAccepted}/accept`, { versionNumber: 1, headSha: sha(304) })
    await post(`/v1/designs/${ids.twoAccepted}/versions`, {
      branch: "agent/design-two-case-v2",
      headSha: sha(305),
      summary: "Second draft",
      content: "# two",
    })
    await post("/v1/design-pull-requests", {
      branch: "agent/design-two-case-v2",
      number: 305,
      state: "open",
      headSha: sha(305),
    })
    ids.twoOpen = ids.twoAccepted
  })
  afterAll(async () => {
    await hq.close()
  })

  /** A fake that starts exactly where the real hq is now, who it signs in as included. */
  async function fakeFromReal(as: Caller): Promise<FakeHq> {
    const goals = goalsStrict.parse(await readJson("/v1/goals")).goals
    const specs = await Promise.all(
      goals
        .flatMap((g) => g.specs.map((s) => s.slug))
        .map(async (slug) => specStrict.parse(await readJson(`/v1/specs/${slug}`))),
    )
    const listed = designsStrict.parse(await readJson("/v1/designs")).designs
    const designs = await Promise.all(
      listed.map(async (d) => designStrict.parse(await readJson(`/v1/designs/${d.id}`))),
    )
    const designFiles: Record<string, Record<number, string | null>> = {}
    for (const d of designs) {
      designFiles[d.id] = {}
      for (const v of d.versions) {
        designFiles[d.id]![v.number] = designVersionStrict.parse(
          await readJson(`/v1/designs/${d.id}/versions/${v.number}`),
        ).content
      }
    }
    const board = workBoardSchema.parse(await readJson("/v1/work/board"))
    const workListed = workItemsPageSchema.parse(await readJson("/v1/work-items?limit=100"))
    const items = Object.fromEntries(
      await Promise.all(
        workListed.items.map(async (i) => [
          i.id,
          workItemDetailSchema.parse(await readJson(`/v1/work-items/${i.id}`)),
        ]),
      ),
    )
    return createFakeHq({
      caller: as,
      user: { id: founderId, email: "founder@example.com", name: "founder@example.com" },
      goals,
      specs,
      designs,
      designFiles,
      workBoard: board,
      workItems: items,
      factoryStatus: (await readJson("/v1/factory/status")) as FakeHqState["factoryStatus"],
    })
  }

  async function run(steps: AStep[], send: typeof fetch) {
    const out: {
      status: number
      code: string | null
      kind: HqErrorKind | null
      keys: string[]
      body: unknown
      schemaOk: boolean
    }[] = []
    for (const step of steps) {
      const init: RequestInit = { method: step.method, headers: { ...step.headers } }
      if (step.method === "POST" && step.body !== undefined) {
        ;(init.headers as Record<string, string>)["content-type"] ??= "application/json"
        init.body = typeof step.body === "string" ? step.body : JSON.stringify(step.body)
      }
      const seen = await observe(await send(`${BASE}${step.path}`, init))
      out.push({
        status: seen.status,
        code: errorCodeOf(seen.body),
        kind: seen.status >= 400 ? errorFromReply(seen.status, seen.headers, seen.json).kind : null,
        keys: keySet(seen.body),
        body: normalized(seen.body),
        schemaOk:
          seen.status === 200 && step.schema ? step.schema.safeParse(seen.body).success : true,
      })
    }
    return out
  }

  /** Every place a founder's decision shows up. */
  async function afterPaths(): Promise<string[]> {
    const specs = (await readJson("/v1/goals")) as { goals: { specs: { slug: string }[] }[] }
    const designs = (await readJson("/v1/designs")) as { designs: { slug: string }[] }
    return [
      "/v1/goals",
      "/v1/designs",
      "/v1/factory/status",
      "/v1/work/board",
      ...specs.goals.flatMap((g) => g.specs.map((s) => `/v1/specs/${s.slug}`)),
      ...designs.designs.map((d) => `/v1/designs/${d.slug}`),
    ]
  }

  /**
   * One case: the fake starts from the real state, both run the steps, and each must answer them as
   * `expected` says, answer each other value for value, and leave the same state behind.
   */
  async function compare(as: Caller, steps: AStep[], opts: { after?: boolean } = {}) {
    const fake = await fakeFromReal(as)
    const real = await run(steps, realFetch(as))
    const faked = await run(steps, fake.fetch)
    const expected = steps.map((s) => ({ status: s.status, code: s.code }))
    expect(
      real.map((r) => ({ status: r.status, code: r.code })),
      "real",
    ).toEqual(expected)
    expect(
      faked.map((r) => ({ status: r.status, code: r.code })),
      "fake",
    ).toEqual(expected)
    expect(real.every((r) => r.schemaOk)).toBe(true)
    expect(faked.every((r) => r.schemaOk)).toBe(true)
    steps.forEach((step, i) => {
      if (step.kind) expect(real[i]?.kind, step.path).toBe(step.kind)
    })
    expect(faked.map((r) => r.kind)).toEqual(real.map((r) => r.kind))
    expect(faked.map((r) => r.keys)).toEqual(real.map((r) => r.keys))
    steps.forEach((step, i) => {
      expect(faked[i]?.body, `${step.method} ${step.path}`).toEqual(real[i]?.body)
    })
    if (opts.after !== false && as === "founder") {
      for (const path of await afterPaths()) {
        const realAfter = normalized(await readJson(path))
        const fakeRes = await fake.fetch(`${BASE}${path}`)
        expect(fakeRes.status, path).toBe(200)
        expect(normalized(await fakeRes.json()), `after: ${path}`).toEqual(realAfter)
      }
    }
  }

  const get = (path: string, extra: Partial<AStep> = {}): AStep => ({
    method: "GET",
    path,
    ...aok,
    ...extra,
  })
  const send = (path: string, body: unknown, extra: Partial<AStep> = {}): AStep => ({
    method: "POST",
    path,
    body,
    ...aok,
    ...extra,
  })
  const founderMetric = {
    source: "founder",
    label: "Signups a week",
    unit: "signups",
    baseline: 100,
    target: 150,
  }

  it("the reads: goals (with a state), specs by slug and by id (readable and not), designs by slug and by id, and every version with its file", async () => {
    await compare("founder", [
      get("/v1/goals", { schema: goalsStrict }),
      get("/v1/goals?state=active", { schema: goalsStrict }),
      get("/v1/goals?state=draft", { schema: goalsStrict }),
      get("/v1/goals?state=achieved", { schema: goalsStrict }),
      get("/v1/goals?state=nope", a400),
      get("/v1/specs/onboarding-checklist", { schema: specStrict }),
      get(`/v1/specs/${ids.specCheckout}`, { schema: specStrict }),
      get("/v1/specs/legacy-spec", { schema: specStrict }),
      get("/v1/specs/nope", a404),
      get("/v1/designs", { schema: designsStrict }),
      get("/v1/designs/onboarding-checklist", { schema: designStrict }),
      get(`/v1/designs/${ids.notes}`, { schema: designStrict }),
      get("/v1/designs/empty-case", { schema: designStrict }),
      get("/v1/designs/moved-case", { schema: designStrict }),
      get("/v1/designs/merged-case", { schema: designStrict }),
      get("/v1/designs/two-case", { schema: designStrict }),
      get("/v1/designs/nope", a404),
      get("/v1/designs/onboarding-checklist/versions/1", { schema: designVersionStrict }),
      get("/v1/designs/onboarding-checklist/versions/3", { schema: designVersionStrict }),
      get("/v1/designs/onboarding-notes/versions/1", { schema: designVersionStrict }),
      get("/v1/designs/onboarding-notes/versions/2", { schema: designVersionStrict }),
      get("/v1/designs/two-case/versions/2", { schema: designVersionStrict }),
      get("/v1/designs/onboarding-checklist/versions/9", a404),
      get("/v1/designs/onboarding-checklist/versions/0", a400),
      get("/v1/designs/onboarding-checklist/versions/x", a400),
      get("/v1/designs/onboarding-checklist/versions/1.5", a400),
      get("/v1/designs/nope/versions/1", a404),
    ])
  })

  it("a path nobody serves is a 404 in both, and the unknown-method case too", async () => {
    await compare("founder", [
      get("/v1/designs/onboarding-checklist/nothing", a404),
      get("/v1/specs/onboarding-checklist/nothing", a404),
      get("/v1/goals/x/y/z", a404),
      get("/v1/design-nothing", a404),
    ])
  })

  it("create_goal, set_goal_value and the refusals of both", async () => {
    await compare("founder", [
      send(
        "/v1/goals",
        { name: "Signups", metric: founderMetric, currentValue: 120 },
        { schema: createdGoalStrict },
      ),
      send(
        "/v1/goals",
        { name: "Drafty", metric: founderMetric, state: "draft" },
        { schema: createdGoalStrict },
      ),
      send(
        "/v1/goals",
        { name: "Shipping", metric: { source: "items_done", label: "Shipped" } },
        { schema: createdGoalStrict },
      ),
      send(
        "/v1/goals",
        {
          name: "Shipping 2",
          metric: { source: "posthog", label: "x", unit: "%", baseline: 1, target: 2 },
        },
        a400,
      ),
      send("/v1/goals", { name: "Same", metric: { ...founderMetric, target: 100 } }, a400),
      send("/v1/goals", { name: "  ", metric: founderMetric }, a400),
      send("/v1/goals", { name: "x".repeat(121), metric: founderMetric }, a400),
      send("/v1/goals", { name: "Odd", metric: founderMetric, state: "nope" }, a400),
      send(
        "/v1/goals",
        { name: "Odd", metric: { source: "items_done", label: "x" }, currentValue: 5 },
        a400,
      ),
      send("/v1/goals", { name: "Odd" }, a400),
      send("/v1/goals", { name: "Odd", metric: { ...founderMetric, baseline: "1" } }, a400),
      send(
        `/v1/goals/${ids.activation}/values`,
        { value: 45, note: "after the launch" },
        { schema: valueStrict },
      ),
      send(`/v1/goals/${ids.checkout}/values`, { value: 95 }, { schema: valueStrict }),
      send(`/v1/goals/${ids.activation}/values`, { value: 46, note: "x".repeat(301) }, a400),
      // a NUL cannot be stored: each field is refused in hq's words (compared value for value)
      send(`/v1/goals/${ids.activation}/values`, { value: 46, note: "a\u0000b" }, a400),
      send("/v1/goals", { name: "a\u0000b", metric: founderMetric }, a400),
      send(
        "/v1/goals",
        { name: "Nul label", metric: { ...founderMetric, label: "a\u0000b" } },
        a400,
      ),
      send("/v1/goals", { name: "Nul unit", metric: { ...founderMetric, unit: "a\u0000b" } }, a400),
      send(`/v1/goals/${ids.activation}/values`, { value: "46" }, a400),
      send(`/v1/goals/${ids.activation}/values`, {}, a400),
      send(`/v1/goals/${ids.linked}/values`, { value: 5 }, a400),
      send("/v1/goals/nope/values", { value: 5 }, a404),
    ])
  })

  it("create_spec, request_spec_refinement and create_items_from_spec (200 then the same), and the refusals of each", async () => {
    const fields = specStrict.parse(await readJson("/v1/specs/checkout-summary")).fields
    await compare("founder", [
      send(
        "/v1/specs",
        {
          goalId: ids.billing,
          slug: "billing-portal",
          title: "Billing portal",
          repo: "acme/web",
          fields,
        },
        { schema: createdSpecStrict },
      ),
      send(
        "/v1/specs",
        { goalId: ids.billing, slug: "billing-portal", title: "Again", repo: "acme/web", fields },
        a409,
      ),
      send(
        "/v1/specs",
        { goalId: "nope", slug: "other", title: "Other", repo: "acme/web", fields },
        a404,
      ),
      send(
        "/v1/specs",
        { goalId: ids.billing, slug: "Bad Slug", title: "Other", repo: "acme/web", fields },
        a400,
      ),
      send(
        "/v1/specs",
        { goalId: ids.billing, slug: "other", title: " ", repo: "acme/web", fields },
        a400,
      ),
      send(
        "/v1/specs",
        { goalId: ids.billing, slug: "other", title: "Other", repo: "nope", fields },
        a400,
      ),
      send(
        "/v1/specs",
        {
          goalId: ids.billing,
          slug: "other",
          title: "Other",
          repo: "acme/web",
          fields: { ...fields, checks: [] },
        },
        a400,
      ),
      send(
        `/v1/specs/${ids.specCheckout}/refinements`,
        { instructions: "Add a rollback step." },
        { schema: refinementStrict },
      ),
      send(`/v1/specs/${ids.specCheckout}/refinements`, {}, a409),
      send(`/v1/specs/${ids.specChecklist}/refinements`, {}, { schema: refinementStrict }),
      send("/v1/specs/nope/refinements", {}, a404),
      send(`/v1/specs/${ids.specLegacy}/refinements`, { instructions: "x".repeat(2001) }, a400),
      send(`/v1/specs/${ids.specLegacy}/refinements`, { instructions: "   " }, a400),
      send(`/v1/specs/${ids.specChecklist}/items`, {}, { schema: itemsStrict }),
      send(`/v1/specs/${ids.specChecklist}/items`, {}, { schema: itemsStrict }),
      send(`/v1/specs/${ids.specCheckout}/items`, {}, { schema: itemsStrict }),
      send(`/v1/specs/${ids.specLegacy}/items`, {}, a400),
      send("/v1/specs/nope/items", {}, a404),
    ])
  })

  it("request_design, comment_on_design (a pin, a reply, a version) and resolve_design_comment, and the refusals of each", async () => {
    await compare("founder", [
      send(
        "/v1/designs",
        {
          name: "Invoice list",
          slug: "invoice-list",
          extension: "svg",
          repo: "acme/web",
          brief: "A list.",
        },
        { schema: createdDesignStrict },
      ),
      send(
        "/v1/designs",
        {
          name: "With spec",
          slug: "with-spec",
          extension: "html",
          repo: "Acme/Web",
          specSlug: "onboarding-checklist",
        },
        { schema: createdDesignStrict },
      ),
      send(
        "/v1/designs",
        { name: "Again", slug: "invoice-list", extension: "svg", repo: "acme/web" },
        a409,
      ),
      send(
        "/v1/designs",
        { name: "Bad", slug: "Bad Slug", extension: "svg", repo: "acme/web" },
        a400,
      ),
      send("/v1/designs", { name: "Bad", slug: "bad", extension: "txt", repo: "acme/web" }, a400),
      send("/v1/designs", { name: "Bad", slug: "bad", extension: "svg", repo: "nope" }, a400),
      send("/v1/designs", { name: " ", slug: "bad", extension: "svg", repo: "acme/web" }, a400),
      send(
        "/v1/designs",
        { name: "Bad", slug: "bad", extension: "svg", repo: "acme/web", specSlug: "nope" },
        a404,
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Rounder corners.", anchor: { x: 5, y: 95 } },
        { schema: commentedStrict },
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "On the first version.", anchor: { x: 0, y: 100 }, versionNumber: 1 },
        { schema: commentedStrict },
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "No pin." },
        { schema: commentedStrict },
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Yes, bring it back.", replyToCommentId: comments[4] },
        { schema: commentedStrict },
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Reply with a pin", replyToCommentId: comments[4], anchor: { x: 1, y: 1 } },
        a400,
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Reply with a version", replyToCommentId: comments[4], versionNumber: 1 },
        a400,
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Reply to nobody", replyToCommentId: NONE },
        a404,
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Version 99", versionNumber: 99 },
        a404,
      ),
      send(`/v1/designs/${ids.checklist}/comments`, { body: "Version 0", versionNumber: 0 }, a400),
      send(`/v1/designs/${ids.checklist}/comments`, { body: "   " }, a400),
      send(`/v1/designs/${ids.checklist}/comments`, { body: "x".repeat(2001) }, a400),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Off the page", anchor: { x: 101, y: 5 } },
        a400,
      ),
      send(
        `/v1/designs/${ids.checklist}/comments`,
        { body: "Half a percent", anchor: { x: 1.5, y: 5 } },
        a400,
      ),
      send(`/v1/designs/${ids.empty}/comments`, { body: "Nothing to comment on yet" }, a400),
      send(`/v1/designs/${NONE}/comments`, { body: "Nobody home" }, a404),
      send("/v1/designs/nope/comments", { body: "Not a uuid" }, a400),
      send(
        `/v1/design-comments/${comments[0]}/resolution`,
        { resolved: false },
        { schema: resolvedStrict },
      ),
      send(
        `/v1/design-comments/${comments[0]}/resolution`,
        { resolved: true },
        { schema: resolvedStrict },
      ),
      send(
        `/v1/design-comments/${comments[0]}/resolution`,
        { resolved: true },
        { schema: resolvedStrict },
      ),
      send(
        `/v1/design-comments/${comments[4]}/resolution`,
        { resolved: true },
        { schema: resolvedStrict },
      ),
      send(
        `/v1/design-comments/${comments[4]}/resolution`,
        { resolved: false },
        { schema: resolvedStrict },
      ),
      send(`/v1/design-comments/${NONE}/resolution`, { resolved: true }, a404),
      send("/v1/design-comments/nope/resolution", { resolved: true }, a400),
      send(`/v1/design-comments/${comments[0]}/resolution`, { resolved: "yes" }, a400),
      send(`/v1/design-comments/${comments[0]}/resolution`, {}, a400),
    ])
  })

  it("accept_design_version: 200 then 409, a wrong head, no pull request, a moved one, a merged one, one more accepted, the note", async () => {
    const checklist = designStrict.parse(await readJson("/v1/designs/onboarding-checklist"))
    const head = checklist.versions[2]?.headSha as string
    const v2 = checklist.versions[1]?.headSha as string
    await compare("founder", [
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 2, headSha: v2 }, a409),
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 3, headSha: v2 }, a409),
      send(
        `/v1/designs/${ids.checklist}/accept`,
        { versionNumber: 3, headSha: head.toUpperCase() },
        { schema: acceptedStrict },
      ),
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 3, headSha: head }, a409),
      send(`/v1/designs/${ids.moved}/accept`, { versionNumber: 1, headSha: sha(301) }, a409),
      send(`/v1/designs/${ids.merged}/accept`, { versionNumber: 1, headSha: sha(302) }, a409),
      send(`/v1/designs/${ids.twoOpen}/accept`, { versionNumber: 2, headSha: sha(305) }, a409),
      send(`/v1/designs/${ids.twoOpen}/accept`, { versionNumber: 1, headSha: sha(304) }, a409),
      send(
        `/v1/designs/${ids.noted}/accept`,
        { versionNumber: 1, headSha: sha(303), note: "Ship this one." },
        { schema: acceptedStrict },
      ),
      send(`/v1/designs/${ids.empty}/accept`, { versionNumber: 1, headSha: sha(1) }, a404),
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 9, headSha: head }, a404),
      send(`/v1/designs/${NONE}/accept`, { versionNumber: 1, headSha: head }, a404),
      send("/v1/designs/nope/accept", { versionNumber: 1, headSha: head }, a400),
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 0, headSha: head }, a400),
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 3, headSha: "abc1234" }, a400),
      send(
        `/v1/designs/${ids.checklist}/accept`,
        { versionNumber: 3, headSha: "z".repeat(40) },
        a400,
      ),
      send(`/v1/designs/${ids.checklist}/accept`, { versionNumber: 3 }, a400),
      send(
        `/v1/designs/${ids.noted}/accept`,
        { versionNumber: 1, headSha: sha(303), note: "x".repeat(301) },
        a400,
      ),
    ])
  })

  it("a comment after an accept reopens the design as the status rule says, and a resolved last comment leaves it in review", async () => {
    const reopened = await designWith("reopen-case", "svg", 306)
    await compare("founder", [
      get("/v1/designs/reopen-case", { schema: designStrict }),
      send(
        `/v1/designs/${reopened}/accept`,
        { versionNumber: 1, headSha: sha(306) },
        { schema: acceptedStrict },
      ),
      get("/v1/designs/reopen-case", { schema: designStrict }),
      send(
        `/v1/designs/${reopened}/comments`,
        { body: "One more thing.", anchor: { x: 10, y: 10 } },
        { schema: commentedStrict },
      ),
      get("/v1/designs/reopen-case", { schema: designStrict }),
      get("/v1/designs", { schema: designsStrict }),
      send(`/v1/designs/${reopened}/accept`, { versionNumber: 1, headSha: sha(306) }, a409),
    ])
  })

  it("every founder write, signed out (401), as a non-founder (403) and with a foreign Origin (403, untrusted-origin), and the reads without a session", async () => {
    const writes: [string, unknown][] = [
      ["/v1/goals", { name: "Nope", metric: founderMetric }],
      [`/v1/goals/${ids.activation}/values`, { value: 40 }],
      [
        "/v1/specs",
        { goalId: ids.billing, slug: "nope", title: "Nope", repo: "acme/web", fields: {} },
      ],
      [`/v1/specs/${ids.specChecklist}/refinements`, {}],
      [`/v1/specs/${ids.specChecklist}/items`, {}],
      ["/v1/designs", { name: "Nope", slug: "nope", extension: "svg", repo: "acme/web" }],
      [`/v1/designs/${ids.checklist}/comments`, { body: "Nope" }],
      [`/v1/design-comments/${comments[0]}/resolution`, { resolved: true }],
      [`/v1/designs/${ids.checklist}/accept`, { versionNumber: 3, headSha: sha(1) }],
    ]
    const reads = [
      "/v1/goals",
      "/v1/specs/onboarding-checklist",
      "/v1/designs",
      "/v1/designs/onboarding-checklist",
      "/v1/designs/onboarding-checklist/versions/1",
    ]
    await compare("signed-out", [
      ...writes.map(([path, body]) =>
        send(path, body, { status: 401, code: "UNAUTHORIZED", kind: "unauthorized" }),
      ),
      ...reads.map((path) =>
        get(path, { status: 401, code: "UNAUTHORIZED", kind: "unauthorized" }),
      ),
    ])
    await compare("non-founder", [
      ...writes.map(([path, body]) => send(path, body, { ...a403, kind: "forbidden" })),
      ...reads.map((path) => get(path, { ...a403, kind: "forbidden" })),
      // a non-founder is refused before the origin check and before the body is read
      send(writes[0]?.[0] as string, "not json", { ...a403, kind: "forbidden" }),
      send(writes[0]?.[0] as string, writes[0]?.[1], {
        ...a403,
        kind: "forbidden",
        headers: { origin: ORIGIN_EVIL },
      }),
    ])
    await compare("founder", [
      ...writes.map(([path, body]) =>
        send(path, body, { ...a403, kind: "untrusted-origin", headers: { origin: ORIGIN_EVIL } }),
      ),
      send(writes[0]?.[0] as string, "not json", a400),
      send(writes[0]?.[0] as string, [1, 2], a400),
    ])
  })

  it("the fixtures the fake starts from are what a fresh seed makes in hq, value for value (ids named by appearance, times aside)", async () => {
    const fresh = await createHqHarness({ founderEmails: ["founder@example.com"], now: clock })
    try {
      const founder = await fresh.signUp("founder@example.com")
      const f = harnessFetch(fresh.app, founder.cookie)
      await seedIntent({ baseUrl: BASE, cookie: founder.cookie, fetch: f })
      const read = async (path: string) => (await f(`${BASE}${path}`)).json()
      const goals = (await read("/v1/goals")) as { goals: unknown[] }
      // every real goal parses with the client's schema (the comparison with the fixtures follows)
      for (const g of goals.goals) goalViewSchema.parse(g)
      expect(normalized(goals)).toEqual(normalized({ goals: goalsFixture() }))
      for (const spec of specsFixture()) {
        expect(normalized(await read(`/v1/specs/${spec.slug}`)), spec.slug).toEqual(
          normalized(spec),
        )
        expect(specDetailSchema.parse(spec)).toEqual(spec)
      }
      const designs = designsFixture()
      const list = (await read("/v1/designs")) as { designs: unknown[] }
      expect(normalized(list)).toEqual(
        normalized({
          designs: designs
            .map((d) => designSummarySchema.parse(d))
            .map((d) => ({
              id: d.id,
              slug: d.slug,
              name: d.name,
              path: d.path,
              status: d.status,
              openComments: d.openComments,
              newestVersion: d.newestVersion,
            })),
        }),
      )
      const files = designFilesFixture()
      for (const design of designs) {
        expect(normalized(await read(`/v1/designs/${design.slug}`)), design.slug).toEqual(
          normalized(design),
        )
        expect(designDetailSchema.parse(design)).toEqual(design)
        for (const version of design.versions) {
          const real = (await read(`/v1/designs/${design.slug}/versions/${version.number}`)) as {
            content: string | null
          }
          expect(real.content, `${design.slug} v${version.number}`).toBe(
            files[design.id]?.[version.number],
          )
          expect(designVersionDetailSchema.parse(real)).toBeTruthy()
        }
      }
      // the fake's default state is these fixtures, and its status counts are theirs
      const status = (await read("/v1/factory/status")) as FakeHqState["factoryStatus"]
      const fake = createFakeHq()
      const fakeStatus = (await (
        await fake.fetch(`${BASE}/v1/factory/status`)
      ).json()) as typeof status
      expect(fakeStatus.intent).toEqual(status.intent)
      expect(fakeStatus.designs).toEqual(status.designs)
    } finally {
      await fresh.close()
    }
  })

  it("designDetailSchema requires extension (html, svg or md) and the fixture and the fake carry it", async () => {
    for (const design of designsFixture()) {
      expect(["html", "svg", "md"]).toContain(design.extension)
      expect(designDetailSchema.safeParse(design).success).toBe(true)
      const { extension: _gone, ...without } = design
      expect(designDetailSchema.safeParse(without).success).toBe(false)
      expect(designDetailSchema.safeParse({ ...design, extension: "txt" }).success).toBe(false)
      expect(designDetailSchema.safeParse({ ...design, extension: "HTML" }).success).toBe(false)
    }
    const fake = createFakeHq()
    for (const [slug, extension] of [
      ["onboarding-checklist", "svg"],
      ["onboarding-notes", "html"],
    ] as const) {
      const body = (await (await fake.fetch(`${BASE}/v1/designs/${slug}`)).json()) as {
        extension: string
      }
      expect(body.extension).toBe(extension)
    }
    // the real hq holds the same fields
    const real = designStrict.parse(await readJson("/v1/designs/onboarding-notes"))
    expect(real.extension).toBe("html")
  })

  it("the fake refuses a state hq would never hold: a design with a key hq never sends, an unknown comment state, an extension it has no file for", async () => {
    const good = designsFixture()
    const bad: Partial<FakeHqState>[] = [
      { designs: [{ ...good[0], extra: 1 } as never] },
      { designs: [{ ...good[0], extension: "txt" } as never] },
      {
        designs: [{ ...good[0], comments: [{ ...good[0]?.comments[0], state: "stuck" }] } as never],
      },
      { designs: [{ ...good[0], counts: { open: 9, resolved: 0 } } as never] },
      {
        goals: [
          { ...goalsFixture()[0], metric: { ...goalsFixture()[0]?.metric, extra: 1 } } as never,
        ],
      },
      { goals: [{ ...goalsFixture()[0], progressPct: 101 } as never] },
      { specs: [{ ...specsFixture()[0], extra: 1 } as never] },
      { specs: [{ ...specsFixture()[0], readable: false } as never] },
    ]
    for (const initial of bad) {
      const fake = createFakeHq()
      Object.assign(fake.state, initial)
      await expect(
        fake.fetch(`${BASE}/v1/goals`).then(() => fake.fetch(`${BASE}/v1/designs`)),
        JSON.stringify(Object.keys(initial)),
      ).rejects.toThrow()
    }
    fakeViolations.length = 0
  })
})

// ---- Tuning: the fake answers every operation as hq does ----------------------------------------
// Each case sends the same request to the REAL app (an in-process hq on PGlite) and to the fake, and
// holds both to the same status, error code, message and hint, the same zod schemas and, where the
// value is hq's own words, the same value. The agent's two operations are not here: the app has no
// client method for run_tuner or the sweep.
describe("createFakeHq answers every Tuning operation with the real wire shapes", () => {
  type Seen = { status: number; body: unknown }
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let fake: FakeHq
  const cookies = {} as Record<Caller, string>

  // Every case starts from a fresh hq and a fresh fake: no experiments, no proposals, version 0.
  beforeEach(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookies.founder = (await hq.signUp("founder@example.com")).cookie
    cookies["non-founder"] = (await hq.signUp("someone@example.com")).cookie
    cookies["signed-out"] = ""
    fake = createFakeHq()
  }, 120_000)
  afterEach(async () => {
    await hq.close()
  })

  const one = async (res: Response): Promise<Seen> => ({
    status: res.status,
    body: await res.json().catch(() => undefined),
  })
  const real = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    as: Caller = "founder",
  ) =>
    one(
      await harnessFetch(hq.app, cookies[as])(`${BASE}${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const faked = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    target: FakeHq = fake,
  ) =>
    one(
      await target.fetch(`${BASE}${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const errorOf = (seen: Seen) =>
    (seen.body as { error?: { code: string; message: string; hint?: string } }).error
  /** The same request to both: the same status and, for an error, the same code, message and hint. */
  async function both(method: "GET" | "POST", path: string, body?: unknown) {
    const r = await real(method, path, body)
    const f = await faked(method, path, body)
    expect(f.status, `${method} ${path}: status`).toBe(r.status)
    if (r.status >= 400) {
      expect(errorOf(f), `${method} ${path}: error`).toEqual(errorOf(r))
    }
    return { r, f }
  }
  /** Same status and code only: the message of a zod refusal is each side's own wording. */
  async function bothCode(method: "GET" | "POST", path: string, body?: unknown) {
    const r = await real(method, path, body)
    const f = await faked(method, path, body)
    expect(f.status, `${method} ${path}: status`).toBe(r.status)
    expect(errorOf(f)?.code, `${method} ${path}: code`).toBe(errorOf(r)?.code)
    return { r, f }
  }
  const draft = {
    title: "Fewer attempts a day",
    hypothesis: "A tighter daily cap loses no merged work",
    changes: [{ path: "attempts.perDay", after: 20 }],
    primaryMetric: "changeFailRate",
    guardrails: [{ id: "changeFailRate" }],
    window: { kind: "items", n: 15 },
  }
  // zod's plain object drops a key it does not know, so the view is first held to its exact key
  // set, in both: a key hq adds to an experiment, a proposal or a change-log entry fails here.
  const view = async (send: typeof real | typeof faked) => {
    const body = (await send("GET", "/v1/tuning")).body
    expect(tuningStrict.safeParse(body).success, "get_tuning carries exactly hq's keys").toBe(true)
    return tuningViewSchema.parse(body)
  }
  /** What an experiment's view says that is not an id or a time. */
  const stable = (e: ReturnType<typeof tuningViewSchema.parse>["experiments"][number]) => {
    const { id: _id, startedAt: _startedAt, ...rest } = e
    return rest
  }
  const logOf = (v: ReturnType<typeof tuningViewSchema.parse>) =>
    v.changeLog.map(({ at: _at, by: _by, experiment, ...rest }) => ({
      ...rest,
      experiment: experiment && {
        number: experiment.number,
        title: experiment.title,
        status: experiment.status,
      },
    }))
  const seedRealProposal = (
    id: string,
    kind: "experiment" | "promotion",
    changes: TuningChange[],
  ) =>
    hq.db.insert(tuningProposals).values({
      id,
      kind,
      status: "pending",
      source: kind === "promotion" ? "earned_autonomy" : "tuner",
      title: `Proposal ${id}`,
      evidence: "Some evidence",
      risk: "Some risk",
      changes,
      signalClass: kind === "promotion" ? "github_issue" : null,
      dedupeKey: id,
      createdAt: new Date("2026-11-17T12:00:00Z"),
    })
  const seedFakeProposal = (
    id: string,
    kind: "experiment" | "promotion",
    changes: TuningChange[],
  ) => {
    // hq lists pending proposals newest first, then by id descending.
    const sorted = (list: typeof fake.state.tuning.proposals) =>
      [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : -1))
    fake.state.tuning = {
      ...fake.state.tuning,
      proposals: sorted([
        ...fake.state.tuning.proposals,
        {
          id,
          kind,
          source: kind === "promotion" ? "earned_autonomy" : "tuner",
          title: `Proposal ${id}`,
          evidence: "Some evidence",
          risk: "Some risk",
          changes,
          createdAt: "2026-11-17T12:00:00.000Z",
        },
      ]),
    }
  }
  const seedProposal = async (
    id: string,
    kind: "experiment" | "promotion",
    changes: TuningChange[],
  ) => {
    await seedRealProposal(id, kind, changes)
    seedFakeProposal(id, kind, changes)
  }
  const PROMO = [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }]

  it("a signed-out caller is 401, a non-founder 403 and a refused boot 503 on every Tuning operation, in both", async () => {
    const calls: ["GET" | "POST", string, unknown][] = [
      ["GET", "/v1/tuning", undefined],
      ["POST", "/v1/experiments", draft],
      ["POST", "/v1/experiments/x/decision", { experimentId: "x", decision: "revert" }],
      ["POST", "/v1/tuning/proposals/x/decision", { proposalId: "x", decision: "decline" }],
      ["POST", "/v1/tuning/replay", { changes: [{ path: "attempts.perDay", after: 5 }] }],
    ]
    for (const [as, status, code] of [
      ["signed-out", 401, "UNAUTHORIZED"],
      ["non-founder", 403, "FORBIDDEN"],
    ] as const) {
      const other = createFakeHq({ caller: as })
      for (const [method, path, body] of calls) {
        // The replay and the read need only a signed-in key's read grant, but a session of a
        // non-founder is refused by hq before any operation: the same for all five.
        const r = await real(method, path, body, as)
        const f = await faked(method, path, body, other)
        expect(r.status, `${as} ${path}`).toBe(status)
        expect(f.status, `${as} ${path} fake`).toBe(status)
        expect(errorOf(r)?.code).toBe(code)
        expect(errorOf(f)).toEqual(errorOf(r))
      }
    }
    const refusedApp = createLazyHq(
      async () => {
        throw new Error("boom")
      },
      { error: () => {} },
    )
    const refused = createFakeHq({ caller: "refused" })
    for (const [method, path, body] of calls) {
      const r = await one(
        await harnessFetch(refusedApp, "")(`${BASE}${path}`, {
          method,
          headers: body === undefined ? {} : { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      const f = await faked(method, path, body, refused)
      expect([r.status, f.status], path).toEqual([503, 503])
      expect(f.body).toEqual(r.body)
    }
  })

  it("a fresh hq: get_tuning is the empty fixture value for value, in both, and parses with the web's schema", async () => {
    const { r, f } = await both("GET", "/v1/tuning")
    expect(r.status).toBe(200)
    expect(tuningViewSchema.safeParse(r.body).success).toBe(true)
    expect(f.body).toEqual(r.body)
    expect(r.body).toEqual(emptyTuningFixture())
  })

  it("create_experiment: the 200 has hq's five keys, and the view, the change log and the policy it leaves agree", async () => {
    const { r, f } = await both("POST", "/v1/experiments", draft)
    expect(r.status).toBe(200)
    for (const seen of [r, f]) {
      expect(createdExperimentStrict.safeParse(seen.body).success).toBe(true)
      expect(createdExperimentSchema.safeParse(seen.body).success).toBe(true)
      expect(Object.keys(seen.body as object).sort()).toEqual(
        ["experimentId", "number", "policyVersion", "status", "widening"].sort(),
      )
      expect(seen.body).toMatchObject({
        number: 1,
        status: "running",
        policyVersion: 1,
        widening: false,
      })
    }
    const [vr, vf] = [await view(real), await view(faked)]
    expect(vf.experiments.map(stable)).toEqual(vr.experiments.map(stable))
    expect(logOf(vf)).toEqual(logOf(vr))
    expect(vf.guardrails).toEqual(vr.guardrails)
    expect(vf.ladder).toEqual(vr.ladder)
    // the policy the experiment saved, its version log and the status count agree
    const [pr, pf] = [
      await real("GET", "/v1/autonomy/policy"),
      await faked("GET", "/v1/autonomy/policy"),
    ]
    const attempts = (s: Seen) => s.body as { policy: { attempts: object }; version: number }
    expect(attempts(pf).policy.attempts).toEqual(attempts(pr).policy.attempts)
    expect(attempts(pf).version).toBe(attempts(pr).version)
    const [cr, cf] = [
      await real("GET", "/v1/autonomy/policy/changes"),
      await faked("GET", "/v1/autonomy/policy/changes"),
    ]
    const notes = (s: Seen) =>
      (s.body as { changes: { note: string; changes: object[] }[] }).changes.map((c) => [
        c.note,
        c.changes,
      ])
    expect(notes(cf)).toEqual(notes(cr))
    const [sr, sf] = [
      await real("GET", "/v1/factory/status"),
      await faked("GET", "/v1/factory/status"),
    ]
    const waiting = (s: Seen) => (s.body as { tuning: { waitingForYou: number } }).tuning
    expect(waiting(sf)).toEqual(waiting(sr))
    // the same path again is held; a different one starts a second; a fourth open is refused
    await both("POST", "/v1/experiments", draft)
    const second = await both("POST", "/v1/experiments", {
      ...draft,
      changes: [{ path: "attempts.perItem", after: 2 }],
    })
    expect(second.r.status).toBe(200)
    expect((second.r.body as { number: number }).number).toBe(2)
  })

  it("create_experiment's refusals say what hq says: the draft's checks, the held path and Phase 5's violations", async () => {
    const bad = async (over: object, status = 400) => {
      const { r } = await both("POST", "/v1/experiments", { ...draft, ...over })
      expect(r.status, JSON.stringify(over)).toBe(status)
    }
    await bad({ primaryMetric: "deployFrequency" })
    await bad({ changes: [{ path: "attempts.perItem", after: 3 }] }) // already 3
    await bad({ changes: [{ path: "attempts.turnLimit", after: 30 }] }) // nothing enforces it
    await bad({ changes: [{ path: "autonomy.github_issue", after: "open_pr" }] }) // recorded only
    await bad({ changes: [{ path: "flags.autoDispatch", after: 1 }] }) // not a setting to tune
    await bad({
      changes: [
        { path: "attempts.perDay", after: 20 },
        { path: "attempts.perDay", after: 10 },
      ],
    })
    await bad({ changes: [{ path: "attempts.perDay", after: "twenty" }] })
    await bad({ guardrails: [{ id: "changeFailRate", limit: 50 }] }) // looser than the policy's 10
    await bad({ guardrails: [{ id: "changeFailRate" }, { id: "changeFailRate" }] })
    await bad({ window: { kind: "days", n: 31 } })
    // zod's own refusals: the same status and code on both sides
    for (const over of [
      { title: "" },
      { title: "t".repeat(121) },
      { hypothesis: "h".repeat(501) },
      { changes: [] },
      { guardrails: [] },
      { primaryMetric: "nonsense" },
      { window: { kind: "weeks", n: 3 } },
      { window: { kind: "items", n: 101 } },
      { autoKeep: "yes" },
      { proposalId: "" },
    ]) {
      const { r } = await bothCode("POST", "/v1/experiments", { ...draft, ...over })
      expect(r.status, JSON.stringify(over)).toBe(400)
    }
    // a value the policy refuses: Phase 5's violation shape (headline in the message, one line per
    // violation in the hint), the audit row it leaves, and the experiment number it burns
    const refused = await both("POST", "/v1/experiments", {
      ...draft,
      changes: [{ path: "attempts.perDay", after: 1000 }],
    })
    expect(refused.r.status).toBe(400)
    expect(errorOf(refused.r)?.message).toContain("Policy refused: attempts.perDay")
    expect(errorOf(refused.r)?.hint).toContain("attempts.perDay")
    for (const send of [real, faked]) {
      const audit = (await send("GET", "/v1/autonomy/audit?kind=policy_refused")).body as {
        events: { kind: string; actorType: string }[]
      }
      expect(audit.events.map((e) => [e.kind, e.actorType])).toContainEqual([
        "policy_refused",
        "founder",
      ])
    }
    const ok = await both("POST", "/v1/experiments", draft)
    expect((ok.r.body as { number: number }).number).toBe(2)
    expect((ok.f.body as { number: number }).number).toBe(2)
    // the same path again: held
    const held = await both("POST", "/v1/experiments", draft)
    expect(held.r.status).toBe(409)
    expect(errorOf(held.r)?.message).toBe("attempts.perDay is held by experiment #2")
    // a second experiment on another path starts; a third on the first's path is still held (the
    // open limit needs three open experiments on three paths, which only the fake's fixtures reach)
    await both("POST", "/v1/experiments", {
      ...draft,
      changes: [{ path: "attempts.perItem", after: 2 }],
    })
    const again = { ...draft, changes: [{ path: "attempts.perDay", after: 10 }] }
    const heldAgain = await both("POST", "/v1/experiments", again)
    expect(heldAgain.r.status).toBe(409)
    expect(errorOf(heldAgain.r)?.message).toBe("attempts.perDay is held by experiment #2")
  })

  it("decide_experiment: keep from running is 409, revert is 200 and puts the value back, a second is 409, and the words agree", async () => {
    const [created] = [await both("POST", "/v1/experiments", draft)]
    const idR = (created.r.body as { experimentId: string }).experimentId
    const idF = (created.f.body as { experimentId: string }).experimentId
    const send = async (decision: object, ids: [string, string] = [idR, idF]) => {
      const r = await real("POST", `/v1/experiments/${ids[0]}/decision`, {
        experimentId: ids[0],
        ...decision,
      })
      const f = await faked("POST", `/v1/experiments/${ids[1]}/decision`, {
        experimentId: ids[1],
        ...decision,
      })
      expect(f.status).toBe(r.status)
      if (r.status >= 400) expect(errorOf(f)).toEqual(errorOf(r))
      return { r, f }
    }
    expect((await send({ decision: "keep" })).r.status).toBe(409)
    for (const bad of [{ decision: "maybe" }, { decision: "revert", note: "n".repeat(301) }]) {
      const { r, f } = await send(bad)
      expect([r.status, f.status]).toEqual([400, 400])
      expect(errorOf(f)?.code).toBe(errorOf(r)?.code)
    }
    const other = crypto.randomUUID()
    const missing = await send({ decision: "revert" }, [other, other])
    expect(missing.r.status).toBe(404)
    const reverted = await send({ decision: "revert", note: "no" })
    expect(reverted.r.status).toBe(200)
    expect(experimentDecisionReplySchema.safeParse(reverted.r.body).success).toBe(true)
    expect(experimentDecisionStrict.safeParse(reverted.r.body).success).toBe(true)
    expect(experimentDecisionStrict.safeParse(reverted.f.body).success).toBe(true)
    expect(reverted.f.body).toEqual(reverted.r.body)
    expect(reverted.r.body).toEqual({ status: "reverted" })
    const [vr, vf] = [await view(real), await view(faked)]
    expect(vf.experiments.map(stable)).toEqual(vr.experiments.map(stable))
    expect(vf.experiments[0]).toMatchObject({ status: "reverted", decision: "reverted_founder" })
    expect(logOf(vf)).toEqual(logOf(vr))
    expect(logOf(vf).map((e) => e.note)).toEqual([
      "Revert experiment #1: Fewer attempts a day",
      "Experiment #1: Fewer attempts a day",
    ])
    const perDay = async (send2: typeof real | typeof faked) =>
      (
        (await send2("GET", "/v1/autonomy/policy")).body as {
          policy: { attempts: { perDay: number } }
        }
      ).policy.attempts.perDay
    expect([await perDay(real), await perDay(faked)]).toEqual([40, 40])
    // reverting again and keeping a reverted one are both 409, with hq's own words
    const again = await send({ decision: "revert" })
    expect(again.r.status).toBe(409)
    expect(errorOf(again.r)?.message).toBe("Experiment #1 is reverted: it cannot be reverted")
    expect((await send({ decision: "keep" })).r.status).toBe(409)
  })

  it("decide_tuning_proposal: decline, the wrong kind, the stale and decided cases, a start and a promotion, in both", async () => {
    await seedProposal("p-decline", "promotion", PROMO)
    await seedProposal("p-exp", "experiment", [{ path: "attempts.perItem", before: 3, after: 2 }])
    await seedProposal("p-promo", "promotion", PROMO)
    await seedProposal("p-ceiling", "promotion", [
      { path: "autonomy.github_issue", before: "open_pr", after: "auto_merge" },
    ])
    const decide = (id: string, b: object) =>
      both("POST", `/v1/tuning/proposals/${id}/decision`, { proposalId: id, ...b })
    // the wrong kind, both ways
    expect((await decide("p-exp", { decision: "promote" })).r.status).toBe(400)
    expect((await decide("p-promo", { decision: "start" })).r.status).toBe(400)
    for (const bad of [{ decision: "maybe" }, { decision: "decline", note: "n".repeat(301) }]) {
      await bothCode("POST", "/v1/tuning/proposals/p-exp/decision", { proposalId: "p-exp", ...bad })
    }
    expect((await decide("nope", { decision: "decline" })).r.status).toBe(404)
    const declined = await decide("p-decline", { decision: "decline" })
    expect(declined.r.status).toBe(200)
    expect(proposalDecisionReplySchema.safeParse(declined.r.body).success).toBe(true)
    expect(proposalDecisionStrict.safeParse(declined.r.body).success).toBe(true)
    expect(proposalDecisionStrict.safeParse(declined.f.body).success).toBe(true)
    expect(declined.f.body).toEqual({ status: "declined" })
    const again = await decide("p-decline", { decision: "decline" })
    expect(again.r.status).toBe(409)
    expect(errorOf(again.r)?.message).toBe("This proposal is already declined")
    // the promotion: one leaf, one level; the ladder row moves in both
    const promoted = await decide("p-promo", { decision: "promote", note: "ok" })
    expect(promoted.r.status).toBe(200)
    expect(promoted.f.body).toEqual(promoted.r.body)
    expect(promoted.r.body).toEqual({ status: "accepted", policyVersion: 1 })
    expect(proposalDecisionStrict.safeParse(promoted.r.body).success).toBe(true)
    const [vr, vf] = [await view(real), await view(faked)]
    expect(vf.ladder).toEqual(vr.ladder)
    expect(vf.ladder[0]).toMatchObject({
      level: "open_pr",
      nextLevel: "auto_merge",
      blockedBy: "founder_decision",
    })
    expect(logOf(vf)).toEqual(logOf(vr))
    expect(vf.proposals.map((p) => p.id)).toEqual(vr.proposals.map((p) => p.id))
    expect(vf.proposals.map((p) => p.id)).toEqual(["p-exp", "p-ceiling"])
    // above the founders' ceiling: refused with the policy's own violations, the proposal stays
    const ceiling = await decide("p-ceiling", { decision: "promote" })
    expect(ceiling.r.status).toBe(400)
    expect(errorOf(ceiling.r)?.message).toContain("Policy refused: autonomy.github_issue")
    // the status count follows the pending promotions (1 left: the ceiling one)
    const status = async (send: typeof real | typeof faked) =>
      ((await send("GET", "/v1/factory/status")).body as { tuning: { waitingForYou: number } })
        .tuning
    expect(await status(faked)).toEqual(await status(real))
    expect(tuningWaitingOf(vf)).toBe(1)
    // a start: the experiment the proposal's default draft makes
    const started = await decide("p-exp", { decision: "start" })
    expect(started.r.status).toBe(200)
    expect(proposalDecisionStrict.safeParse(started.r.body).success).toBe(true)
    expect(proposalDecisionStrict.safeParse(started.f.body).success).toBe(true)
    expect(Object.keys(started.f.body as object).sort()).toEqual([
      "experimentId",
      "policyVersion",
      "status",
    ])
    expect(started.f.body).toMatchObject({ status: "accepted", policyVersion: 2 })
    const [sr, sf] = [await view(real), await view(faked)]
    expect(sf.experiments.map(stable)).toEqual(sr.experiments.map(stable))
    expect(sf.experiments[0]).toMatchObject({
      title: "Proposal p-exp",
      progress: { label: "0 of 7 days" },
      sofar: "attemptsPerFix: no data yet",
    })
    expect(sf.guardrails).toEqual(sr.guardrails)
    expect(sf.proposals.map((p) => p.id)).toEqual(["p-ceiling"])
    expect(sr.proposals.map((p) => p.id)).toEqual(["p-ceiling"])
    // and a start is stale once the policy moved
    await seedProposal("p-stale", "experiment", [
      { path: "attempts.perDay", before: 99, after: 98 },
    ])
    const stale = await decide("p-stale", { decision: "start" })
    expect(stale.r.status).toBe(409)
    expect(errorOf(stale.r)?.message).toBe("The policy changed since this was proposed")
  })

  it("replay_policy_change: the report is hq's, key for key and value for value, blocked or not, and its refusals agree", async () => {
    // one incident with two fix attempts (the newest an hour before hq's clock), so a real row exists
    const firstAt = new Date("2026-11-17T10:00:00Z")
    const startedAt = new Date("2026-11-17T11:00:00Z")
    const item = await seedItem(hq.db, {
      source: "github_issue",
      state: "stopped",
      title: "A replayed incident",
      now: firstAt,
    })
    await seedAttempt(hq.db, item.id, { number: 1, now: firstAt, result: "approved" })
    await seedAttempt(hq.db, item.id, { number: 2, now: startedAt, result: "approved" })
    fake.state.replayItems = [
      {
        itemId: item.id,
        displayId: item.displayId,
        title: "A replayed incident",
        cls: "github_issue",
        at: startedAt,
        attemptsToday: 1,
        itemAttemptsUsed: 1,
        itemAttemptLimit: null,
        merge: null,
        outcome: "stopped",
      },
    ]
    const ok = await both("POST", "/v1/tuning/replay", {
      changes: [{ path: "attempts.perDay", after: 5 }],
    })
    expect(ok.r.status).toBe(200)
    expect(replayReportSchema.safeParse(ok.r.body).success).toBe(true)
    expect(ok.f.body).toEqual(ok.r.body)
    expect((ok.r.body as { evaluated: number }).evaluated).toBe(1)
    // a change that moves the incident: a real row, which the web's row schema must parse
    const moved = await both("POST", "/v1/tuning/replay", {
      changes: [{ path: "attempts.perItem", after: 1 }],
    })
    expect(replayReportStrict.safeParse(moved.r.body).success).toBe(true)
    const rows = (moved.r.body as { rows: unknown[] }).rows
    expect(rows).toHaveLength(1)
    expect(replayRowSchema.safeParse(rows[0]).success).toBe(true)
    expect(moved.f.body).toEqual(moved.r.body)
    // a second incident whose only fix attempt is ten days old: `days` decides who is replayed
    const oldAt = new Date("2026-11-07T11:00:00Z")
    const old = await seedItem(hq.db, {
      source: "ci_failure",
      state: "done",
      title: "An older incident",
      now: oldAt,
    })
    await seedAttempt(hq.db, old.id, { number: 1, now: oldAt, result: "approved" })
    fake.state.replayItems = [
      {
        itemId: old.id,
        displayId: old.displayId,
        title: "An older incident",
        cls: "ci_failure",
        at: oldAt,
        attemptsToday: 0,
        itemAttemptsUsed: 0,
        itemAttemptLimit: null,
        merge: null,
        outcome: "done",
      },
      ...fake.state.replayItems,
    ]
    for (const [days, evaluated] of [
      [7, 1],
      [30, 2],
    ] as const) {
      const windowed = await both("POST", "/v1/tuning/replay", {
        changes: [{ path: "attempts.perDay", after: 5 }],
        days,
      })
      expect((windowed.r.body as { evaluated: number }).evaluated, `days ${days}`).toBe(evaluated)
      expect(windowed.f.body, `days ${days}`).toEqual(windowed.r.body)
    }
    const blocked = await both("POST", "/v1/tuning/replay", {
      changes: [{ path: "autonomy.ci_failure", after: "auto_merge" }],
      days: 7,
    })
    expect(blocked.f.body).toEqual(blocked.r.body)
    expect(
      (blocked.r.body as { blocked: { violations: { rule: string }[] } }).blocked.violations[0]
        ?.rule,
    ).toBe("level_above_founder_ceiling")
    const notConnected = await both("POST", "/v1/tuning/replay", {
      changes: [{ path: "autonomy.sentry", after: "open_pr" }],
    })
    expect(notConnected.f.body).toEqual(notConnected.r.body)
    expect(JSON.stringify(notConnected.r.body)).toContain("Not connected")
    const unenforced = await both("POST", "/v1/tuning/replay", {
      changes: [{ path: "attempts.turnLimit", after: 30 }],
    })
    expect(unenforced.f.body).toEqual(unenforced.r.body)
    expect((unenforced.r.body as { cannotReplay: string[] }).cannotReplay).toEqual([
      "attempts.turnLimit",
    ])
    for (const body of [
      { changes: [{ path: "tiers.tier1.checks", after: "x" }] },
      {
        changes: [
          { path: "attempts.perDay", after: 5 },
          { path: "attempts.perDay", after: 6 },
        ],
      },
    ]) {
      expect((await both("POST", "/v1/tuning/replay", body)).r.status).toBe(400)
    }
    for (const body of [
      { changes: [] },
      { changes: Array.from({ length: 4 }, (_, i) => ({ path: `attempts.perDay${i}`, after: 1 })) },
      { changes: [{ path: "attempts.perDay", after: 5 }], days: 0 },
      { changes: [{ path: "attempts.perDay", after: 5 }], days: 91 },
      { changes: [{ path: "attempts.perDay", after: 5 }], days: 1.5 },
    ]) {
      await bothCode("POST", "/v1/tuning/replay", body)
    }
    // it writes nothing: the policy and the experiments are as they were
    expect((await view(real)).experiments).toEqual([])
    expect((await real("GET", "/v1/autonomy/policy")).body).toMatchObject({ version: 0 })
  })

  it("the vocabularies the web names are the ones hq's schema and constant modules declare", () => {
    expect([...PROPOSAL_KINDS]).toEqual([...TUNING_PROPOSAL_KINDS])
    expect([...PROPOSAL_SOURCES]).toEqual([...TUNING_PROPOSAL_SOURCES])
    expect([...WINDOW_KINDS]).toEqual([...EXPERIMENT_WINDOW_KINDS])
    expect([...PROPOSAL_DECIDED_STATUSES]).toEqual(
      TUNING_PROPOSAL_STATUSES.filter((status) => status !== "pending"),
    )
  })
})
