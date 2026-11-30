import { FatalError } from "eve/workflow"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { createHqClient, type HqClient } from "#lib/hq/client.js"
import { log } from "#lib/log.js"
import {
  agentsMayStart,
  failSessionFix,
  PolicyRefusal,
  requireRunningFix,
  resolveStationItem,
} from "#lib/policy/gate.js"
import { autonomousForTicket, stampIssueIntake, stampTrusted } from "#lib/trust.js"
import {
  attendedOf,
  type ItemLookup,
  POLICY_REFUSAL_PREFIX,
  stationKey,
} from "#lib/work/attempts-shared.js"
import { CALLERS } from "../helpers.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { newItem, toPlan } from "../work/attempts-support.js"

/**
 * The gate's pure and hq-asking functions, against the real hq of the fixture (its policy, its pause,
 * its daily count, its attempts) and a wire that misbehaves where a test says so.
 */

let hq: HqFixture
beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)
afterAll(async () => {
  await hq.close()
})
beforeEach(() => {
  hq.newDay()
  vi.spyOn(log, "warn").mockImplementation(() => undefined)
  vi.spyOn(log, "error").mockImplementation(() => undefined)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await hq.asFounder("POST", "/v1/autonomy/resume", {})
})

/** Unique ids per test: the hq of the fixture is shared by the whole file and keys are global. */
let counter = 0
const uid = (prefix: string) => `${prefix}${Date.now().toString(36)}${++counter}`
const ticketOf = () => {
  const id = uid("t").padEnd(32, "0")
  return { id, auth: autonomousForTicket(id, "intake:shared-token") }
}

/** An hq client whose wire answers `reply` (or throws), for the failures the real hq will not make. */
const wire = (reply: () => Response | Promise<Response>): HqClient =>
  createHqClient({
    baseUrl: "http://hq.test",
    apiKey: "k",
    fetch: (async () => reply()) as unknown as typeof fetch,
    timeoutMs: 3000,
  })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const pause = () => hq.asFounder("POST", "/v1/autonomy/pause", { note: "stand down" })

describe("PolicyRefusal", () => {
  test("is a FatalError whose message starts with POLICY_REFUSAL_PREFIX", async () => {
    const refusal = new PolicyRefusal("Agents are paused; stop and say so")
    expect(refusal).toBeInstanceOf(FatalError)
    expect(refusal.message.startsWith(POLICY_REFUSAL_PREFIX)).toBe(true)
    expect(POLICY_REFUSAL_PREFIX).toBe("Policy refusal: ")
    // The platform decides "never retry" with FatalError.is (the name or the inherited fatal flag), not
    // instanceof: pin the answer it gives for a refusal.
    const isFatal = Reflect.get(FatalError, "is") as (error: unknown) => boolean
    expect(isFatal.call(FatalError, refusal)).toBe(true)
    expect(isFatal.call(FatalError, new Error("plain"))).toBe(false)
  })
})

describe("agentsMayStart", () => {
  test("is ok when hq allows; paused is { ok: false } naming the pause", async () => {
    expect(await agentsMayStart(hq.client)).toEqual({ ok: true })
    await pause()
    const refused = await agentsMayStart(hq.client)
    expect(refused.ok).toBe(false)
    expect((refused as { reason: string }).reason).toMatch(/paused/i)
  })

  test("hq down, a 500, a hang past 3 s, a malformed body, a 404, a 400 and an unexpected shape are { ok: false, reason: 'hq could not be asked' } and nothing throws", async () => {
    const down = createHqClient({
      baseUrl: "http://hq.test",
      apiKey: "k",
      fetch: (async () => {
        throw new TypeError("fetch failed")
      }) as unknown as typeof fetch,
    })
    const hang = createHqClient({
      baseUrl: "http://hq.test",
      apiKey: "k",
      timeoutMs: 3000,
      fetch: ((_url: string, init: RequestInit) =>
        init.signal?.aborted
          ? Promise.reject(init.signal.reason)
          : new Promise<Response>(() => undefined)) as unknown as typeof fetch,
    })
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const fired = new AbortController()
      fired.abort(new DOMException("The operation timed out", "TimeoutError"))
      return fired.signal
    })
    const cases: [string, HqClient | null][] = [
      ["down", down],
      ["a 500", wire(() => json({ error: { code: "INTERNAL", message: "boom" } }, 500))],
      ["a hang", hang],
      ["a malformed body", wire(() => new Response("<html>", { status: 200 }))],
      [
        "a 404 (an unknown item)",
        wire(() => json({ error: { code: "NOT_FOUND", message: "x" } }, 404)),
      ],
      ["a 400", wire(() => json({ error: { code: "BAD_REQUEST", message: "x" } }, 400))],
      ["a reply of the wrong shape", wire(() => json({ allowed: "yes" }))],
      ["an allowed reply with no fields", wire(() => json({}))],
      ["a null client (hq not configured)", null],
    ]
    for (const [name, client] of cases) {
      await expect(agentsMayStart(client), name).resolves.toMatchObject({
        ok: false,
        reason: "hq could not be asked",
      })
    }
    expect(timeout).toHaveBeenCalled()
  })

  test("a refusal carries hq's own message, and the item, station and key reach hq", async () => {
    const seen: unknown[] = []
    const client = wire(() =>
      json({
        allowed: false,
        reason: "item_attempts",
        message: "No attempts left",
        attemptLimit: null,
      }),
    )
    const spy = vi.spyOn(client, "checkAttemptStart")
    seen.push(
      await agentsMayStart(client, {
        itemRef: "FAC-1",
        station: "implementer",
        externalRef: "s:c:implementer",
      }),
    )
    expect(spy).toHaveBeenCalledWith({
      itemRef: "FAC-1",
      station: "implementer",
      externalRef: "s:c:implementer",
    })
    expect(seen[0]).toEqual({ ok: false, reason: "No attempts left" })
  })
})

describe("attendedOf", () => {
  const slack = {
    attributes: {},
    authenticator: "slack",
    principalId: "slack:T1:U1",
    principalType: "user",
  } as const
  test("is true for CALLERS.trusted and a Slack person slack:T1:U1", () => {
    expect(attendedOf(CALLERS.trusted)).toBe(true)
    expect(attendedOf(slack)).toBe(true)
  })
  test("is false for an unstamped signed-in person, a Vercel-OIDC user, null, autonomous, summary, ticket and schedule", () => {
    expect(attendedOf(CALLERS.untrusted)).toBe(false)
    expect(
      attendedOf({
        attributes: { external_sub: "u" },
        authenticator: "vercel-oidc",
        principalId: "vercel:team:user",
        principalType: "user",
      }),
    ).toBe(false)
    for (const caller of ["anonymous", "autonomous", "summary", "ticket", "schedule"] as const) {
      expect(attendedOf(CALLERS[caller]), caller).toBe(false)
    }
  })
  test("the Slack shape needs a user principal, three parts and no app authenticator", () => {
    expect(attendedOf({ ...slack, principalType: "service" })).toBe(false)
    expect(attendedOf({ ...slack, principalId: "slack:T1" })).toBe(false)
    expect(attendedOf({ ...slack, principalId: "github:slack:T1:U1" })).toBe(false)
    expect(attendedOf({ ...slack, authenticator: "app" })).toBe(false)
  })
  test("a trusted stamp on a runtime or autonomous principal is still not a person", () => {
    expect(attendedOf(stampTrusted(CALLERS.schedule))).toBe(false)
    expect(attendedOf(stampTrusted(CALLERS.autonomous))).toBe(false)
  })
})

describe("resolveStationItem", () => {
  const found: ItemLookup = { kind: "found", itemRef: "item-1" }
  const none: ItemLookup = { kind: "none" }
  const failed: ItemLookup = { kind: "failed" }
  test("found returns its itemRef for every station and every session", () => {
    for (const station of ["analyst", "implementer", "reviewer"] as const) {
      for (const attended of [true, false]) {
        expect(resolveStationItem(found, { station, attended })).toBe("item-1")
      }
    }
  })
  test("none and failed return null for an attended session", () => {
    for (const lookup of [none, failed]) {
      expect(resolveStationItem(lookup, { station: "analyst", attended: true })).toBeNull()
      expect(resolveStationItem(lookup, { station: "implementer", attended: true })).toBeNull()
    }
  })
  test("none and failed throw PolicyRefusal for an unattended analyst and implementer", () => {
    for (const lookup of [none, failed]) {
      for (const station of ["analyst", "implementer"] as const) {
        expect(() => resolveStationItem(lookup, { station, attended: false })).toThrow(
          PolicyRefusal,
        )
      }
    }
  })
  test("the reviewer gets null for none and failed whoever the session is", () => {
    for (const lookup of [none, failed]) {
      for (const attended of [true, false]) {
        expect(resolveStationItem(lookup, { station: "reviewer", attended })).toBeNull()
      }
    }
  })
})

/** A running fix of `itemId` started under `key`, as beginStation starts one. */
async function runningFix(itemId: string, key: string) {
  return hq.client.startAttempt({ itemId, kind: "fix", externalRef: key, attemptLimit: 3 })
}

describe("requireRunningFix", () => {
  let S = ""
  let C = ""
  beforeEach(() => {
    S = uid("wrun_S")
    C = uid("call_C")
  })
  const session = (over: Partial<Parameters<typeof requireRunningFix>[1]> = {}) => ({
    auth: null as Parameters<typeof requireRunningFix>[1]["auth"],
    sessionId: "child-1",
    parent: { sessionId: S, callId: C },
    ...over,
  })

  test("keys on the owner: a child whose parent is { S, C } finds the running fix S:C:implementer by the exact key, with one listAttempts call and no auth read", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const fix = await runningFix(
      itemId,
      stationKey({ sessionId: S, callId: C, station: "implementer" }),
    )
    const list = vi.spyOn(hq.client, "listAttempts")
    const get = vi.spyOn(hq.client, "listWorkItems")
    expect(await requireRunningFix(hq.client, session({ auth: null }))).toEqual({
      ok: true,
      attemptId: fix.id,
    })
    expect(list).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledWith({ externalRef: `${S}:${C}:implementer` })
    expect(get).not.toHaveBeenCalled()
  })

  test("a second implementer call in the same orchestrator session (another callId) does not match it", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    await runningFix(itemId, `${S}:${C}:implementer`)
    const result = await requireRunningFix(
      hq.client,
      session({ parent: { sessionId: S, callId: "call_D" } }),
    )
    expect(result.ok).toBe(false)
  })

  test("with the exact key absent and a subject on the child's auth, the prefix S: finds the running fix", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    const fix = await runningFix(itemId, `${S}:call_OTHER:implementer`)
    const auth = stampIssueIntake(CALLERS.untrusted, n)
    expect(await requireRunningFix(hq.client, session({ auth }))).toEqual({
      ok: true,
      attemptId: fix.id,
    })
    // The prefix is the PARENT's session, not the child's own id.
    const lost = await requireRunningFix(
      hq.client,
      session({ auth, parent: { sessionId: "wrun_OTHER", callId: "x" } }),
    )
    expect(lost.ok).toBe(false)
  })

  test("with no parent the session's own id is the owner", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    const fix = await runningFix(itemId, "wrun_self:call_1:implementer")
    const auth = stampIssueIntake(CALLERS.untrusted, n)
    expect(
      await requireRunningFix(hq.client, session({ auth, sessionId: "wrun_self", parent: null })),
    ).toEqual({
      ok: true,
      attemptId: fix.id,
    })
  })

  test("another session's running fix is not this session's: the push is refused", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    await runningFix(itemId, "wrun_ELSE:call_1:implementer")
    const auth = stampIssueIntake(CALLERS.untrusted, n)
    expect((await requireRunningFix(hq.client, session({ auth }))).ok).toBe(false)
  })

  test("a failed fix is no running fix", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const key = `${S}:${C}:implementer`
    const fix = await runningFix(itemId, key)
    await hq.client.finishAttempt({ attemptId: fix.id, result: "failed", note: "x" })
    expect((await requireRunningFix(hq.client, session())).ok).toBe(false)
  })

  test("a claimed fix is found through its ticket (the claimant's externalRef is the ticket id)", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const ticket = ticketOf()
    const fix = await runningFix(itemId, ticket.id)
    // The ticket's own session is unrelated to the claim's key.
    expect(
      await requireRunningFix(
        hq.client,
        session({ auth: ticket.auth, parent: { sessionId: "wrun_T", callId: "c" } }),
      ),
    ).toEqual({ ok: true, attemptId: fix.id })
  })

  test("an attended session (a trusted mention) with no subject is exempt after the pause and daily-count check", async () => {
    const check = vi.spyOn(hq.client, "checkAttemptStart")
    expect(await requireRunningFix(hq.client, session({ auth: CALLERS.trusted }))).toEqual({
      ok: true,
      attemptId: null,
    })
    expect(check).toHaveBeenCalledWith({})
    await pause()
    expect((await requireRunningFix(hq.client, session({ auth: CALLERS.trusted }))).ok).toBe(false)
  })

  test("a child auth that is null NEVER yields the attended exemption, nor does a schedule, a summary, an untrusted person or an autonomous run without a fix", async () => {
    for (const caller of [
      "anonymous",
      "schedule",
      "summary",
      "untrusted",
      "autonomous",
      "ticket",
    ] as const) {
      const result = await requireRunningFix(hq.client, session({ auth: CALLERS[caller] }))
      expect(result.ok, caller).toBe(false)
    }
  })

  test("hq down, a 500 or a malformed reply is ok false", async () => {
    for (const client of [
      wire(() => json({ error: { code: "X", message: "boom" } }, 500)),
      wire(() => new Response("nope", { status: 200 })),
      wire(() => json({ attempts: "no" })),
    ]) {
      expect((await requireRunningFix(client, session())).ok).toBe(false)
    }
    expect((await requireRunningFix(null, session())).ok).toBe(false)
  })

  test("never throws: a client that throws something odd is ok false", async () => {
    const odd = {
      listAttempts: () => {
        throw new TypeError("x")
      },
    } as unknown as HqClient
    expect((await requireRunningFix(odd, session())).ok).toBe(false)
  })
})

describe("failSessionFix", () => {
  let S = ""
  let C = ""
  let session: Parameters<typeof requireRunningFix>[1]
  beforeEach(() => {
    S = uid("wrun_F")
    C = uid("call_F")
    session = { auth: null, sessionId: "child-1", parent: { sessionId: S, callId: C } }
  })

  test("finishes the same attempt failed, so the invariant refuses every later push (label mode)", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const fix = await runningFix(itemId, `${S}:${C}:implementer`)
    expect(await failSessionFix(hq.client, session, "The push touched .github/x")).toBe(true)
    const detail = await hq.client.getWorkItem({ itemId })
    const row = detail.attemptList.find((a) => a.id === fix.id)
    expect(row).toMatchObject({ status: "finished", result: "failed" })
    expect(row?.note).toContain(".github/x")
    expect((await requireRunningFix(hq.client, session)).ok).toBe(false)
  })

  test("in claim mode the claimed attempt, found through its ticket, is the one marked failed", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const ticket = ticketOf()
    const fix = await runningFix(itemId, ticket.id)
    const ticketSession = { ...session, auth: ticket.auth }
    expect(await failSessionFix(hq.client, ticketSession, "bad push")).toBe(true)
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.find((a) => a.id === fix.id)?.result,
    ).toBe("failed")
    expect((await requireRunningFix(hq.client, ticketSession)).ok).toBe(false)
  })

  test("returns false when hq cannot be asked (one inline retry), and the attempt stays running", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const fix = await runningFix(itemId, `${S}:${C}:implementer`)
    let calls = 0
    const down = wire(() => {
      calls += 1
      throw new TypeError("fetch failed")
    })
    expect(await failSessionFix(down, session, "x")).toBe(false)
    expect(calls).toBeGreaterThanOrEqual(1)
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.find((a) => a.id === fix.id)?.status,
    ).toBe("running")
    // hq answers again: the next push passes the invariant (the check from outside is the control).
    expect((await requireRunningFix(hq.client, session)).ok).toBe(true)
    expect(await failSessionFix(null, session, "x")).toBe(false)
  })

  test("a session with no attempt to fail (an attended mention) has nothing to latch and says so with true", async () => {
    expect(
      await failSessionFix(hq.client, { ...session, auth: CALLERS.trusted, parent: null }, "x"),
    ).toBe(true)
  })
})
