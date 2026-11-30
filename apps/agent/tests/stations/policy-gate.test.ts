import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { SessionAuthContext } from "eve/context"
import { FatalError } from "eve/workflow"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from "vitest"
import { log } from "#lib/log.js"
import { PolicyRefusal } from "#lib/policy/gate.js"
import * as attempts from "#lib/work/attempts.js"
import { ATTEMPT_LIMIT_MESSAGE, beginStation, endStation, failStation } from "#lib/work/attempts.js"
import * as shared from "#lib/work/attempts-shared.js"
import * as record from "#lib/work/attempts-record.js"
import { POLICY_REFUSAL_PREFIX } from "#lib/work/attempts-shared.js"
import { recorderStats, resetRecorderStats } from "#lib/work/recorder.js"
import { autonomousForTicket, stampIssueIntake } from "#lib/trust.js"
import runAnalyst from "#tools/run_analyst.js"
import runImplementer from "#tools/run_implementer.js"
import runReviewer from "#tools/run_reviewer.js"
import { CALLERS } from "../helpers.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import {
  callOf,
  newItem,
  nextIssue,
  REPO,
  setupFix,
  toPlan,
  useRealHq,
} from "../work/attempts-support.js"

/**
 * The gate inside `beginStation` and in the three `run_*` wrappers, against the real hq: a station
 * that may not run throws `PolicyRefusal` before any work, and only a null RETURN from `beginStation`
 * runs a station unrecorded.
 */

type Station = "analyst" | "implementer" | "reviewer"
const TOOLS = { analyst: runAnalyst, implementer: runImplementer, reviewer: runReviewer } as const
const STATIONS = ["analyst", "implementer", "reviewer"] as const
const OUTPUTS: Record<Station, unknown> = {
  analyst: { problem_statement: "x", acceptance_criteria: ["It works"] },
  implementer: {
    base: "main",
    branch: "agent/fix-x",
    change_summary: [{ path: "src/x.ts", change: "x" }],
    deviations: [],
    known_limitations: [],
    pushed: true,
    verification: [],
  },
  reviewer: {
    blocking_findings: [],
    criteria_results: [],
    head_sha: "a".repeat(40),
    suggestions: [],
    summary: "ok",
    verdict: "approve",
  },
}

function context(options: {
  auth: SessionAuthContext | null
  callId?: string
  sessionId?: string
}) {
  const sent: string[] = []
  const ctx = {
    abortSignal: new AbortController().signal,
    agent: (name: Station) => ({
      send: async () => {
        sent.push(name)
        return { result: async () => ({ status: "completed", data: OUTPUTS[name] }) }
      },
    }),
    callId: options.callId ?? "call-1",
    session: { auth: { current: options.auth }, id: options.sessionId ?? "wrun_gate1" },
  }
  return { ctx, sent }
}
const run = (station: Station, ctx: unknown): Promise<unknown> =>
  (
    TOOLS[station] as unknown as {
      execute: (input: { message: string }, ctx: unknown) => Promise<unknown>
    }
  ).execute({ message: `run ${station}` }, ctx)

let hq: HqFixture
beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)
afterAll(async () => {
  await hq.close()
})

let bridge: ReturnType<typeof useRealHq>
beforeEach(() => {
  hq.newDay()
  resetRecorderStats()
  vi.spyOn(log, "warn").mockImplementation(() => undefined)
  bridge = useRealHq(hq)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await hq.asFounder("POST", "/v1/autonomy/resume", {})
})

/** A ticket id no other test of this file (or its shared hq) has claimed. */
let tickets = 0
const newTicket = () => {
  const id = `${Date.now().toString(16)}${++tickets}`.padEnd(32, "b")
  return { id, auth: autonomousForTicket(id, "intake:shared-token") }
}

const pause = () => hq.asFounder("POST", "/v1/autonomy/pause", { note: "stand down" })
const issueSubject = (n: number) => ({ kind: "issue" as const, issueNumber: n })
const writes = () =>
  bridge.requests.filter((r) => r.startsWith("POST") && !r.endsWith("/attempt-checks"))
const checks = () => bridge.requests.filter((r) => r.endsWith("/v1/autonomy/attempt-checks"))

describe("the attempt limit is read before the gate", () => {
  test("run_implementer for an item at its attempt limit still throws Phase 4's limit message, not PolicyRefusal", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    for (const i of [1, 2, 3]) {
      await setupFix(hq, itemId, { limit: i === 1 ? 3 : undefined })
    }
    const { ctx, sent } = context({ auth: stampIssueIntake(CALLERS.untrusted, n) })
    const error = await run("implementer", ctx).catch((e: unknown) => e)
    expect((error as Error).message).toBe(ATTEMPT_LIMIT_MESSAGE)
    expect(error).not.toBeInstanceOf(PolicyRefusal)
    expect(sent).toEqual([])
    // The limit read ended the call before the pre-flight: hq was never asked to check.
    expect(checks()).toEqual([])
  })
})

describe("every station is gated before any work", () => {
  test.each(STATIONS)(
    "%s while paused throws PolicyRefusal, runs no station, pushes nothing and records nothing",
    async (station) => {
      const { itemId, n } = await newItem(hq)
      await toPlan(hq, itemId)
      if (station === "reviewer")
        await setupFix(hq, itemId, { result: "approved", limit: 3 }).catch(() => undefined)
      await pause()
      const before = (await hq.client.getWorkItem({ itemId })).attemptList.length
      bridge.requests.length = 0
      const { ctx, sent } = context({ auth: stampIssueIntake(CALLERS.untrusted, n) })
      const error = await run(station, ctx).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(FatalError)
      expect((error as Error).message.startsWith(POLICY_REFUSAL_PREFIX)).toBe(true)
      expect(sent).toEqual([])
      expect(writes()).toEqual([])
      expect((await hq.client.getWorkItem({ itemId })).attemptList).toHaveLength(before)
    },
  )

  test.each(STATIONS)("with hq down %s throws PolicyRefusal before any work", async (station) => {
    const { n } = await newItem(hq)
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")))
    const { ctx, sent } = context({ auth: stampIssueIntake(CALLERS.untrusted, n) })
    await expect(run(station, ctx)).rejects.toThrow(POLICY_REFUSAL_PREFIX)
    expect(sent).toEqual([])
    // endStation and failStation still never throw.
    await expect(
      endStation(null, { station: "analyst", acceptanceCriteria: [] }),
    ).resolves.toBeUndefined()
    await expect(
      failStation({ itemId: "i", attemptId: "a", kind: "fix", key: "s:c:implementer" }, "x"),
    ).resolves.toBeUndefined()
  })

  test("a lookup that errors (hq listWorkItems 500) and then a passing check: the implementer and the analyst of an unattended session throw PolicyRefusal before any work, create no attempt and push nothing", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    useRealHq(hq, (_method, path) => (path === "/v1/work-items" ? "unavailable" : undefined))
    const before = (await hq.client.getWorkItem({ itemId })).attemptList.length
    for (const station of ["analyst", "implementer"] as const) {
      const { ctx, sent } = context({ auth: stampIssueIntake(CALLERS.untrusted, n) })
      await expect(run(station, ctx)).rejects.toThrow(POLICY_REFUSAL_PREFIX)
      expect(sent).toEqual([])
    }
    expect((await hq.client.getWorkItem({ itemId })).attemptList).toHaveLength(before)
  })

  test("a lookup that finds no item for an issue, a ticket and a ci_fix subject throws PolicyRefusal for the analyst and the implementer", async () => {
    const unknown = nextIssue() + 5000
    const subjects: [string, SessionAuthContext][] = [
      ["an issue", stampIssueIntake(CALLERS.untrusted, unknown)],
      ["a ticket", newTicket().auth],
      [
        "a ci_fix run",
        {
          ...CALLERS.autonomous,
          attributes: { ...CALLERS.autonomous.attributes, intakeIssue: String(unknown) },
        },
      ],
    ]
    for (const [name, auth] of subjects) {
      for (const station of ["analyst", "implementer"] as const) {
        const { ctx, sent } = context({ auth })
        await expect(run(station, ctx), `${name} ${station}`).rejects.toThrow(POLICY_REFUSAL_PREFIX)
        expect(sent).toEqual([])
      }
    }
    expect(writes()).toEqual([])
  })

  test("an intake-ticket session under label dispatch (no claimed attempt) is refused for the analyst and the implementer before any work, while a ticket whose attempt a claimant holds finds its item", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const ticket = newTicket()
    for (const station of ["analyst", "implementer"] as const) {
      await expect(run(station, context({ auth: ticket.auth }).ctx)).rejects.toThrow(
        POLICY_REFUSAL_PREFIX,
      )
    }
    // A claimant starts the fix with externalRef = the ticket id (as a dispatcher would).
    const claimed = await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: ticket.id,
      attemptLimit: 3,
    })
    const { ctx, sent } = context({ auth: ticket.auth, sessionId: "wrun_ticket" })
    expect(await run("implementer", ctx)).toBe(OUTPUTS.implementer)
    expect(sent).toEqual(["implementer"])
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.find((a) => a.id === claimed.id)
        ?.status,
    ).toBe("running")
  })
})

describe("attended and unattended sessions with no item", () => {
  test("an attended session (attended: true, subject null) is gated before beginStation's early return: paused it throws, otherwise it returns null with exactly one check_attempt_start request and no write", async () => {
    for (const station of STATIONS) {
      bridge.requests.length = 0
      expect(await beginStation(callOf(station, null, { attended: true }))).toBeNull()
      expect(bridge.requests).toEqual(["POST /v1/autonomy/attempt-checks"])
    }
    await pause()
    for (const station of STATIONS) {
      await expect(beginStation(callOf(station, null, { attended: true }))).rejects.toThrow(
        PolicyRefusal,
      )
    }
  })

  test("at the daily count an attended session throws PolicyRefusal", async () => {
    const { itemId } = await newItem(hq)
    for (let i = 0; i < 40; i++) {
      const a = await hq.client.startAttempt({
        itemId,
        kind: "investigate",
        externalRef: `fill:${i}`,
      })
      await hq.client.finishAttempt({ attemptId: a.id, result: "investigated" })
    }
    await expect(beginStation(callOf("analyst", null, { attended: true }))).rejects.toThrow(
      PolicyRefusal,
    )
  })

  test("an unattended session with no subject and attended false (null auth, a summary-only run, eve's schedule) is refused for the analyst and the implementer, and the reviewer is checked only", async () => {
    for (const auth of [null, CALLERS.summary, CALLERS.schedule, CALLERS.untrusted]) {
      for (const station of ["analyst", "implementer"] as const) {
        const { ctx, sent } = context({ auth })
        await expect(run(station, ctx), `${station}`).rejects.toThrow(POLICY_REFUSAL_PREFIX)
        expect(sent).toEqual([])
      }
      const reviewer = context({ auth })
      expect(await run("reviewer", reviewer.ctx)).toBeDefined()
      expect(reviewer.sent).toEqual(["reviewer"])
    }
  })

  test("a mention session (attended: true, null subject) with no item runs the analyst and the implementer with pause checked, and a paused hq refuses it", async () => {
    const { ctx, sent } = context({ auth: CALLERS.trusted })
    expect(await run("implementer", ctx)).toBe(OUTPUTS.implementer)
    expect(sent).toEqual(["implementer"])
    await pause()
    const paused = context({ auth: CALLERS.trusted })
    await expect(run("implementer", paused.ctx)).rejects.toThrow(PolicyRefusal)
    expect(paused.sent).toEqual([])
    await expect(run("reviewer", context({ auth: CALLERS.trusted }).ctx)).rejects.toThrow(
      PolicyRefusal,
    )
  })
})

describe("an unconfigured hq", () => {
  test("throws PolicyRefusal for the analyst, the implementer and the reviewer, and returns null under AGENT_OFFLINE=1; endStation and failStation still never throw", async () => {
    vi.stubEnv("HQ_BASE_URL", "")
    vi.stubEnv("HQ_AGENT_API_KEY", "")
    vi.stubGlobal("fetch", () => {
      throw new Error("no network")
    })
    for (const station of STATIONS) {
      await expect(beginStation(callOf(station, issueSubject(1)))).rejects.toThrow(PolicyRefusal)
      await expect(beginStation(callOf(station, null, { attended: true }))).rejects.toThrow(
        PolicyRefusal,
      )
    }
    vi.stubEnv("AGENT_OFFLINE", "1")
    for (const station of STATIONS) {
      expect(await beginStation(callOf(station, issueSubject(1)))).toBeNull()
    }
    vi.stubEnv("AGENT_OFFLINE", "")
    await expect(
      endStation(null, { station: "reviewer", verdict: "approve", findings: "", summary: "" }),
    ).resolves.toBeUndefined()
  })

  test("AGENT_OFFLINE=1 where the agent looks real is no way past the gate: it refuses", async () => {
    vi.stubEnv("HQ_BASE_URL", "")
    vi.stubEnv("AGENT_OFFLINE", "1")
    vi.stubEnv("VERCEL_ENV", "production")
    await expect(beginStation(callOf("analyst", issueSubject(1)))).rejects.toThrow(PolicyRefusal)
  })
})

describe("an error inside the gate path", () => {
  test("a TypeError from the lookup or from adoptOrStartAttempt is a PolicyRefusal for the analyst and the implementer, never the outer catch's recordDropped plus null; the reviewer's adopt error stays a counted null", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    const lookup = vi
      .spyOn(record, "findItem")
      .mockRejectedValue(new TypeError("items[0] is not iterable"))
    for (const station of ["analyst", "implementer"] as const) {
      await expect(beginStation(callOf(station, issueSubject(n)))).rejects.toThrow(PolicyRefusal)
    }
    lookup.mockRestore()
    vi.spyOn(shared, "adoptOrStartAttempt").mockRejectedValue(new TypeError("boom"))
    for (const station of ["analyst", "implementer"] as const) {
      await expect(beginStation(callOf(station, issueSubject(n)))).rejects.toThrow(PolicyRefusal)
    }
    resetRecorderStats()
    expect(await beginStation(callOf("reviewer", issueSubject(n)))).toBeNull()
    expect(recorderStats().dropped).toBe(1)
  })
})

describe("the reservation", () => {
  test("two sessions at 39 of 40 attempts today: one implementer starts, the other throws PolicyRefusal before running (the real hq)", async () => {
    const a = await newItem(hq)
    const b = await newItem(hq)
    await toPlan(hq, a.itemId)
    await toPlan(hq, b.itemId)
    // 2 investigate attempts above; 37 more bring the day to 39.
    const filler = await newItem(hq)
    for (let i = 0; i < 37; i++) {
      const row = await hq.client.startAttempt({
        itemId: filler.itemId,
        kind: "investigate",
        externalRef: `fill:${i}`,
      })
      await hq.client.finishAttempt({ attemptId: row.id, result: "investigated" })
    }
    const outcomes = await Promise.allSettled([
      beginStation(callOf("implementer", issueSubject(a.n), { sessionId: "wrun_A" })),
      beginStation(callOf("implementer", issueSubject(b.n), { sessionId: "wrun_B" })),
    ])
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1)
    const rejected = outcomes.filter((o) => o.status === "rejected") as PromiseRejectedResult[]
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toBeInstanceOf(PolicyRefusal)
  })

  test("the reviewer of the 3rd of 3 attempts runs and finishes it; a station of the 40th attempt of the day runs; a 4th new attempt is refused", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    await setupFix(hq, itemId, { limit: 3 })
    await setupFix(hq, itemId)
    const third = await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: "wrun_R:c3:implementer",
    })
    const reviewer = await beginStation(
      callOf("reviewer", issueSubject(n), { sessionId: "wrun_R", callId: "c-review" }),
    )
    expect(reviewer).toMatchObject({ itemId, attemptId: third.id })
    // A 4th new fix of this item: the implementer's own limit read answers first.
    await hq.client.finishAttempt({ attemptId: third.id, result: "failed", note: "x" })
    await expect(
      beginStation(callOf("implementer", issueSubject(n), { sessionId: "wrun_R2" })),
    ).rejects.toThrow(ATTEMPT_LIMIT_MESSAGE)
  })

  test("a replayed reservation adopts the one running attempt", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    const call = callOf("implementer", issueSubject(n), { sessionId: "wrun_rep" })
    const first = await beginStation(call)
    const again = await beginStation(call)
    expect(first?.attemptId).toBeTruthy()
    expect(again?.attemptId).toBe(first?.attemptId)
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.filter((a) => a.kind === "fix"),
    ).toHaveLength(1)
  })

  test("an analyst or implementer whose item holds another session's running attempt of its kind throws PolicyRefusal, creates no second attempt and the drop is counted", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: "wrun_ELSE:c:implementer",
      attemptLimit: 3,
    })
    resetRecorderStats()
    await expect(
      beginStation(callOf("implementer", issueSubject(n), { sessionId: "wrun_ME" })),
    ).rejects.toThrow(PolicyRefusal)
    expect(recorderStats()).toMatchObject({ dropped: 1, conflicts: 1 })
    expect((await hq.client.getWorkItem({ itemId })).attemptList).toHaveLength(2)
  })

  test("another session's running investigation: the analyst throws PolicyRefusal, creates no second attempt", async () => {
    const { itemId, n } = await newItem(hq)
    await hq.client.startAttempt({
      itemId,
      kind: "investigate",
      externalRef: "wrun_ELSE:c:analyst",
    })
    await expect(
      beginStation(callOf("analyst", issueSubject(n), { sessionId: "wrun_ME" })),
    ).rejects.toThrow(PolicyRefusal)
    expect((await hq.client.getWorkItem({ itemId })).attemptList).toHaveLength(1)
  })

  test.each([
    ["hq_unreachable (a second timeout)", { ok: false, reason: "hq_unreachable" }],
    ["conflict_other_session", { ok: false, reason: "conflict_other_session" }],
    ["conflict_limit", { ok: false, reason: "conflict_limit" }],
    ["error", { ok: false, reason: "error" }],
  ] as const)(
    "adoptOrStartAttempt returning %s makes the analyst and the implementer throw PolicyRefusal (the drop counted first), and the reviewer returns null",
    async (_name, result) => {
      const { itemId, n } = await newItem(hq)
      await toPlan(hq, itemId)
      vi.spyOn(shared, "adoptOrStartAttempt").mockResolvedValue(result)
      for (const station of ["analyst", "implementer"] as const) {
        resetRecorderStats()
        await expect(beginStation(callOf(station, issueSubject(n)))).rejects.toThrow(PolicyRefusal)
        expect(recorderStats().dropped).toBe(1)
      }
      resetRecorderStats()
      expect(await beginStation(callOf("reviewer", issueSubject(n)))).toBeNull()
      expect(recorderStats().dropped).toBe(1)
    },
  )

  test("only ok: true lets them run", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    vi.spyOn(shared, "adoptOrStartAttempt").mockResolvedValue({
      ok: true,
      attemptId: "att-1",
      adopted: false,
    })
    expect(await beginStation(callOf("analyst", issueSubject(n)))).toMatchObject({
      itemId,
      attemptId: "att-1",
    })
  })
})

describe("the wrappers rethrow every error beginStation throws", () => {
  let end: MockInstance
  let fail: MockInstance
  beforeEach(() => {
    end = vi.spyOn(attempts, "endStation") as unknown as MockInstance
    fail = vi.spyOn(attempts, "failStation") as unknown as MockInstance
  })

  const errors: [string, () => Error][] = [
    ["a PolicyRefusal", () => new PolicyRefusal("Agents are paused")],
    ["the limit FatalError", () => new FatalError(ATTEMPT_LIMIT_MESSAGE)],
    [
      "a platform FatalError('Step \"begin\" failed after 3 retries: platform kill')",
      () => new FatalError('Step "begin" failed after 3 retries: platform kill'),
    ],
    ["a plain error", () => new Error("boom")],
  ]

  test.each(
    STATIONS.flatMap((station) => errors.map(([name, make]) => [station, name, make] as const)),
  )(
    "%s: %s is rethrown as it is, no station runs and neither endStation nor failStation is called",
    async (station, _name, make) => {
      const thrown = make()
      vi.spyOn(attempts, "beginStation").mockRejectedValue(thrown)
      const { ctx, sent } = context({ auth: CALLERS.trusted })
      await expect(run(station, ctx)).rejects.toBe(thrown)
      expect(sent).toEqual([])
      expect(end).not.toHaveBeenCalled()
      expect(fail).not.toHaveBeenCalled()
    },
  )

  test.each(STATIONS)("%s: only a null return runs the station, unrecorded", async (station) => {
    vi.spyOn(attempts, "beginStation").mockResolvedValue(null)
    const { ctx, sent } = context({ auth: CALLERS.trusted })
    expect(await run(station, ctx)).toBeDefined()
    expect(sent).toEqual([station])
  })

  test("each wrapper sends attended from attendedOf(auth), never from the subject", async () => {
    const begin = vi.spyOn(attempts, "beginStation").mockResolvedValue(null)
    const cases: [SessionAuthContext | null, boolean][] = [
      [CALLERS.trusted, true],
      [CALLERS.untrusted, false],
      [null, false],
      [CALLERS.schedule, false],
      [CALLERS.summary, false],
    ]
    for (const station of ["analyst", "implementer", "reviewer"] as const) {
      for (const [auth, attended] of cases) {
        begin.mockClear()
        await run(station, context({ auth }).ctx).catch(() => undefined)
        expect(begin.mock.calls[0]?.[0], `${station}`).toMatchObject({ attended })
      }
    }
  })

  test("a PolicyRefusal's message starts with POLICY_REFUSAL_PREFIX, the wrappers gain no import of the policy modules, and none keeps a catch around beginStation", () => {
    expect(new PolicyRefusal("x").message.startsWith(POLICY_REFUSAL_PREFIX)).toBe(true)
    for (const file of ["run_analyst.ts", "run_implementer.ts", "run_reviewer.ts"]) {
      const text = readFileSync(join(__dirname, "../../agent/tools", file), "utf8")
      expect(text, file).not.toMatch(/from "[^"]*lib\/policy|ATTEMPT_LIMIT_MESSAGE,|record = null/)
      const begin = text.slice(text.indexOf("beginStation({"))
      const before = text.slice(0, text.indexOf("beginStation({"))
      expect(before.slice(-80), file).not.toMatch(/try\s*{\s*record/)
      expect(begin, file).toBeDefined()
    }
  })
})

describe("a claimed session pushes through its fix", () => {
  test("a founder-requested fix running in a claimed session is found: the claimed ticket's implementer runs and records", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const ticket = newTicket()
    const claimed = await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: ticket.id,
      attemptLimit: 3,
    })
    const record = await beginStation(
      callOf("implementer", { kind: "ticket", ticketId: ticket.id }, { sessionId: "wrun_claim" }),
    )
    expect(record?.attemptId).toBe(claimed.id)
    expect(REPO).toBe("acme/widgets")
  })
})
