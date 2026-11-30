import type { Session } from "eve/sessions"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import intake from "#channels/intake.js"
import { ticketIdFor } from "#lib/intake/ticket.js"
import { log } from "#lib/log.js"
import { subjectOf, attendedOf } from "#lib/work/attempts-shared.js"
import { beginStation } from "#lib/work/attempts.js"
import { PolicyRefusal } from "#lib/policy/gate.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { newItem, REPO, useRealHq } from "../work/attempts-support.js"

/**
 * The intake ticket route starts an UNATTENDED session, so it asks hq whether agents may start
 * first: 503 `agents_unavailable` while paused or with hq down, and the session starts when hq says
 * yes. Under label dispatch a ticket session has no work item, so every analyst and implementer
 * station of it is refused later (`tests/stations/policy-gate.test.ts`); the route itself still
 * answers 202, because it cannot know whether a claim will come.
 */
const TOKEN = "test-intake-token-0123456789abcdef"
const ORIGIN = "https://factory.test"
const CALLER = "intake:shared-token"

const route = intake.routes.find((r) => r.method === "POST" && r.path === "/intake/v1/tickets")
if (!route || route.transport === "websocket") throw new Error("no POST route")
const submit = route

type HandlerArgs = Parameters<typeof submit.handler>[1]

function harness() {
  const owners = new Map<string, Session>()
  const sends: { address: string; options: { auth?: never } }[] = []
  const forbidden = (name: string) => () => {
    throw new Error(`the intake routes must not call ${name}`)
  }
  const args = {
    attachSession: forbidden("attachSession"),
    describe: forbidden("describe"),
    from: (address: string) => ({
      send: (_message: unknown, options: { auth?: never }) => {
        sends.push({ address, options })
        const sessionId = `wrun_${sends.length}`
        owners.set(address, { id: sessionId, stream: () => ({}) } as unknown as Session)
        return Promise.resolve({ deliveryId: `d_${sends.length}`, sessionId })
      },
    }),
    invokeTool: forbidden("invokeTool"),
    listSkillFiles: forbidden("listSkillFiles"),
    params: {},
    readSkill: forbidden("readSkill"),
    requestIp: null,
    resolveSession: (address: string) => Promise.resolve(owners.get(address)),
    to: forbidden("to"),
    waitUntil: () => undefined,
  } as unknown as HandlerArgs
  return { args, sends, owners }
}

const post = (externalId: string) =>
  new Request(`${ORIGIN}/intake/v1/tickets`, {
    body: JSON.stringify({ title: "Login returns 500", body: "It fails.", externalId }),
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    method: "POST",
  })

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
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await hq.asFounder("POST", "/v1/autonomy/resume", {})
})

describe("the intake ticket route and the policy gate", () => {
  test("starts the session and answers 202 when hq allows", async () => {
    useRealHq(hq)
    const { args, sends } = harness()
    const response = await submit.handler(post("HELP-1"), args)
    expect(response.status).toBe(202)
    expect(sends).toHaveLength(1)
  })

  test("answers 503 agents_unavailable while paused, and starts no session", async () => {
    useRealHq(hq)
    await hq.asFounder("POST", "/v1/autonomy/pause", {})
    const { args, sends } = harness()
    const response = await submit.handler(post("HELP-2"), args)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "agents_unavailable", ok: false })
    expect(sends).toEqual([])
    // Resumed, the same ticket starts.
    await hq.asFounder("POST", "/v1/autonomy/resume", {})
    expect((await submit.handler(post("HELP-2"), args)).status).toBe(202)
  })

  test("answers 503 with hq down, with hq not configured, and with a malformed reply, and starts no session", async () => {
    const { args, sends } = harness()
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")))
    expect((await submit.handler(post("HELP-3"), args)).status).toBe(503)
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }))
    expect((await submit.handler(post("HELP-3"), args)).status).toBe(503)
    vi.stubEnv("HQ_BASE_URL", "")
    expect((await submit.handler(post("HELP-3"), args)).status).toBe(503)
    expect(sends).toEqual([])
  })

  test("a duplicate submission of a ticket that already has a session still answers 200 and asks nothing", async () => {
    useRealHq(hq)
    const { args, sends } = harness()
    expect((await submit.handler(post("HELP-4"), args)).status).toBe(202)
    const bridge = useRealHq(hq)
    const again = await submit.handler(post("HELP-4"), args)
    expect(again.status).toBe(200)
    expect(sends).toHaveLength(1)
    expect(bridge.requests).toEqual([])
  })

  test("an intake ticket whose item no claimant holds is still accepted (202): its stations are refused later, not here", async () => {
    useRealHq(hq)
    // An item exists in hq, but nothing claimed an attempt under this ticket's id.
    await newItem(hq)
    const { args } = harness()
    expect((await submit.handler(post("HELP-5"), args)).status).toBe(202)
    expect(ticketIdFor(CALLER, "HELP-5")).toMatch(/^[0-9a-f]{32}$/)
    expect(REPO).toBe("acme/widgets")
  })

  test("a ticket whose signal record failed (no item, no claim) starts the route's session, and its implementer is refused before work", async () => {
    useRealHq(hq)
    const { args, sends } = harness()
    expect((await submit.handler(post("HELP-6"), args)).status).toBe(202)
    // The session the route started runs as the ticket's principal; nothing in hq holds its item.
    const auth = sends[0]?.options.auth as unknown as Parameters<typeof subjectOf>[0]
    expect(subjectOf(auth)).toMatchObject({ kind: "ticket" })
    for (const station of ["implementer", "analyst"] as const) {
      await expect(
        beginStation({
          station,
          sessionId: "wrun_ticket6",
          callId: "c",
          subject: subjectOf(auth),
          attended: attendedOf(auth),
        }),
      ).rejects.toThrow(PolicyRefusal)
    }
  })
})
