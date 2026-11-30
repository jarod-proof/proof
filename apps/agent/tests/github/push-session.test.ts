import type { SessionAuthContext } from "eve/context"
import { type BashToolInput } from "eve/tools/bash"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import * as nightly from "#lib/digest/nightly.js"
import { mintScopedToken, permissionsFor, resetTokenScopeMemo } from "#lib/github/lease.js"
import { LEASE_RESET_MESSAGE } from "#lib/github/push-check.js"
import { bashTool } from "#lib/github/tools.js"
import { createHqClient, type HqClient } from "#lib/hq/client.js"
import { log } from "#lib/log.js"
import { PolicyRefusal } from "#lib/policy/gate.js"
import { stampIssueIntake } from "#lib/trust.js"
import { CALLERS } from "../helpers.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { newItem, toPlan } from "../work/attempts-support.js"
import { github, newWorld, SHA, type World } from "./support/push-world.js"

/**
 * `runPush` as the implementer's child session meets it: the session it builds from `execute`'s
 * context (the child's own id and auth, and its parent's session and call), the invariant that a
 * push needs this session's own running fix in hq, the check from outside, and the notification.
 * hq is the real one of the fixture; GitHub's reads, the sandbox and the minter are fakes.
 */
const TOKEN = "ghs_test_token_0123456789abcdefghij"
const AFTER = SHA(2)

let hq: HqFixture
beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)
afterAll(async () => {
  await hq.close()
})
beforeEach(() => {
  hq.newDay()
  resetTokenScopeMemo()
  vi.stubEnv("FACTORY_TOKEN_FALLBACK", "")
  vi.stubEnv("FACTORY_ALLOW_WORKFLOW_CHANGES", "")
  // Hermetic: a finding reaches the real notifier, which must never find a channel or a token, and
  // nothing here may use the network (hq is the fixture's, GitHub is a fake).
  vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", "")
  vi.stubEnv("SLACK_BOT_TOKEN", "")
  vi.stubGlobal("fetch", () => {
    throw new Error("The network was used: this suite must stay offline.")
  })
  vi.spyOn(log, "warn").mockImplementation(() => undefined)
  vi.spyOn(log, "error").mockImplementation(() => undefined)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await hq.asFounder("POST", "/v1/autonomy/resume", {})
})

interface Options {
  world?: World
  resetFails?: boolean
  stop?: (() => Promise<void>) | null
  client?: HqClient | null
  firstLine?: boolean
  diff?: string
  onRun?: (command: string) => void
}

function rig(options: Options = {}) {
  const world = options.world ?? newWorld()
  const gh = github(world)
  const events: string[] = []
  let policies = 0
  const stop =
    options.stop === undefined
      ? vi.fn(async () => {
          events.push("stop")
          gh.calls.push("stop")
        })
      : options.stop
  const sandbox = {
    name: `sbx_push_${Math.random()}`,
    run: async ({ command }: { command: string }) => {
      events.push(
        command.includes(" diff --name-only ") ? "diff" : command.includes("push") ? "push" : "run",
      )
      options.onRun?.(command)
      if (command.includes(" diff --name-only "))
        return { exitCode: 0, stderr: "", stdout: options.diff ?? "" }
      if (command.includes("push")) world.heads["agent/x"] = AFTER
      return { exitCode: 0, stderr: "", stdout: "" }
    },
    setNetworkPolicy: async () => {
      policies += 1
      events.push("policy")
      if (options.resetFails && policies > 1) throw new Error("firewall gone")
    },
    writeTextFile: async () => undefined,
    ...(stop === null ? {} : { stop }),
  }
  const minted: string[] = []
  const tool = bashTool({
    environment: {} as never,
    lease: {
      id: () => "t",
      mint: async () => {
        minted.push("mint")
        events.push("mint")
        return TOKEN
      },
    },
    role: "implementer",
    push: {
      github: () => gh.gh,
      hq: () => (options.client === undefined ? hq.client : options.client),
      ...(options.firstLine === undefined ? {} : { firstLine: options.firstLine }),
    },
  }) as unknown as {
    execute: (input: BashToolInput, ctx: never) => Promise<{ exitCode: number; stdout: string }>
  }
  const ctxOf = (session: {
    id: string
    auth: SessionAuthContext | null
    parent?: { sessionId: string; callId: string; rootSessionId?: string }
  }) =>
    ({
      abortSignal: new AbortController().signal,
      callId: "child-call",
      getSandbox: async () => sandbox,
      session: {
        id: session.id,
        auth: { current: session.auth, initiator: session.auth },
        ...(session.parent === undefined ? {} : { parent: session.parent }),
      },
    }) as never
  const push = (ctx: never, command = "git push origin agent/x") => tool.execute({ command }, ctx)
  return { world, gh, events, minted, sandbox, ctxOf, push, stop, tool }
}

const childOf = (session: string, call: string) => ({ sessionId: session, callId: call })

describe("runPush builds its session from execute's ctx", () => {
  test("the child's parent { sessionId, callId } finds the running fix by the exact key; the child's own id is not the key", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: "wrun_P:call_P:implementer",
      attemptLimit: 3,
    })
    const r = rig()
    const out = await r.push(
      r.ctxOf({ id: "wrun_CHILD", auth: null, parent: childOf("wrun_P", "call_P") }),
    )
    expect(out.exitCode).toBe(0)
    // No running fix under the child's own session: refused with nothing minted.
    const lost = rig()
    await expect(
      lost.push(lost.ctxOf({ id: "wrun_P", auth: null, parent: childOf("wrun_OTHER", "call_X") })),
    ).rejects.toThrow(PolicyRefusal)
    expect(lost.minted).toEqual([])
  })

  test("a child with no parent uses its own session id as the owner (the prefix rule, with a subject)", async () => {
    const { itemId, n } = await newItem(hq)
    await toPlan(hq, itemId)
    await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: "wrun_SELF:c:implementer",
      attemptLimit: 3,
    })
    const r = rig()
    await expect(
      r.push(r.ctxOf({ id: "wrun_SELF", auth: stampIssueIntake(CALLERS.untrusted, n) })),
    ).resolves.toMatchObject({ exitCode: 0 })
  })

  test("no running fix of this session: PolicyRefusal, no lease is minted, nothing is pushed", async () => {
    const r = rig()
    await expect(
      r.push(r.ctxOf({ id: "wrun_C", auth: CALLERS.autonomous, parent: childOf("wrun_P", "c") })),
    ).rejects.toThrow(PolicyRefusal)
    expect(r.events).toEqual([])
  })

  test("hq down or not configured: PolicyRefusal and no lease", async () => {
    const down = createHqClient({
      baseUrl: "http://hq.test",
      apiKey: "k",
      fetch: (async () => {
        throw new TypeError("fetch failed")
      }) as unknown as typeof fetch,
    })
    for (const client of [down, null]) {
      const r = rig({ client })
      await expect(
        r.push(r.ctxOf({ id: "c", auth: null, parent: childOf("wrun_P", "c") })),
      ).rejects.toThrow(PolicyRefusal)
      expect(r.minted).toEqual([])
    }
  })
})

describe("attended pushes", () => {
  test("a trusted mention (attended, no item) pushes only when pause and the daily count allow, leaves no attempt row and is checked from outside", async () => {
    const r = rig()
    const ctx = r.ctxOf({ id: "wrun_M", auth: CALLERS.trusted, parent: childOf("wrun_MP", "c") })
    await expect(r.push(ctx)).resolves.toMatchObject({ exitCode: 0 })
    expect(r.gh.calls).toContain("listRefs")
    await hq.asFounder("POST", "/v1/autonomy/pause", {})
    const paused = rig()
    await expect(
      paused.push(
        paused.ctxOf({ id: "wrun_M", auth: CALLERS.trusted, parent: childOf("wrun_MP", "c") }),
      ),
    ).rejects.toThrow(PolicyRefusal)
    expect(paused.minted).toEqual([])
  })

  test("a Slack person (slack:T1:U1, no trusted stamp, no subject) pushes, is checked from outside, writes no attempt row, and is refused with nothing minted while paused", async () => {
    // Its repository write waits for a founder's approval at the channel (lib/slack/policy); this is
    // the push point's half: pause and the day's count, and the check from outside.
    const slack: SessionAuthContext = {
      attributes: {},
      authenticator: "slack",
      principalId: "slack:T1:U1",
      principalType: "user",
    }
    const session = `wrun_SL${Date.now().toString(36)}`
    const ctxOf = (r: ReturnType<typeof rig>) =>
      r.ctxOf({ id: "wrun_SLC", auth: slack, parent: childOf(session, "c") })
    const r = rig({ world: newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } }) })
    await expect(r.push(ctxOf(r))).resolves.toMatchObject({ exitCode: 0 })
    expect(r.gh.calls).toContain("listRefs")
    expect(r.minted).toEqual(["mint"])
    // No attempt row: nothing in hq is keyed on this session.
    expect(await hq.client.listAttempts({ externalRef: `${session}:c:implementer` })).toEqual([])
    await hq.asFounder("POST", "/v1/autonomy/pause", {})
    const paused = rig()
    await expect(paused.push(ctxOf(paused))).rejects.toThrow(PolicyRefusal)
    expect(paused.minted).toEqual([])
    expect(paused.events).toEqual([])
  })

  test("a child auth that is null never gets the attended exemption: an attended mention's push is refused with a reason naming the unproven auth", async () => {
    const r = rig()
    const error = await r
      .push(r.ctxOf({ id: "wrun_M", auth: null, parent: childOf("wrun_MP", "c") }))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PolicyRefusal)
    expect((error as Error).message).toMatch(/auth/i)
    expect(r.minted).toEqual([])
  })

  test("a schedule, a summary-only run and an unstamped person with no fix are refused too", async () => {
    for (const caller of ["schedule", "summary", "untrusted"] as const) {
      const r = rig()
      await expect(
        r.push(r.ctxOf({ id: "c", auth: CALLERS[caller], parent: childOf("p", "c") })),
      ).rejects.toThrow(PolicyRefusal)
      expect(r.minted).toEqual([])
    }
  })
})

describe("the check from outside, wired", () => {
  /** A fix of the session, running in hq. */
  async function fix(session: string, call: string) {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const row = await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: `${session}:${call}:implementer`,
      attemptLimit: 3,
    })
    return { itemId, row }
  }

  test("a moved .github branch is deleted, the attempt reads failed in hq (the real hq), runPush throws PolicyRefusal, and a second push in the same session is refused before any lease is minted", async () => {
    const { itemId, row } = await fix("wrun_A", "call_A")
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    const r = rig({ world })
    const ctx = r.ctxOf({ id: "wrun_CH", auth: null, parent: childOf("wrun_A", "call_A") })
    await expect(r.push(ctx)).rejects.toThrow(PolicyRefusal)
    expect(r.gh.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.find((a) => a.id === row.id),
    ).toMatchObject({ status: "finished", result: "failed" })
    const mintsBefore = r.minted.length
    await expect(r.push(ctx)).rejects.toThrow(PolicyRefusal)
    expect(r.minted).toHaveLength(mintsBefore)
  })

  test("in claim mode the claimed attempt, found through its ticket, is the one marked failed and the next push is refused", async () => {
    const { itemId } = await newItem(hq)
    await toPlan(hq, itemId)
    const claimed = await hq.client.startAttempt({
      itemId,
      kind: "fix",
      externalRef: "a".repeat(32),
      attemptLimit: 3,
    })
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    const r = rig({ world })
    const ctx = r.ctxOf({
      id: "wrun_T",
      auth: CALLERS.ticket,
      parent: childOf("wrun_TP", "call_T"),
    })
    await expect(r.push(ctx)).rejects.toThrow(PolicyRefusal)
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.find((a) => a.id === claimed.id)
        ?.result,
    ).toBe("failed")
    const mints = r.minted.length
    await expect(r.push(ctx)).rejects.toThrow(PolicyRefusal)
    expect(r.minted).toHaveLength(mints)
  })

  test("a clean push returns the output and leaves the attempt running", async () => {
    const { itemId, row } = await fix("wrun_B", "call_B")
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const r = rig({ world })
    await expect(
      r.push(r.ctxOf({ id: "wrun_CH", auth: null, parent: childOf("wrun_B", "call_B") })),
    ).resolves.toMatchObject({ exitCode: 0 })
    expect(
      (await hq.client.getWorkItem({ itemId })).attemptList.find((a) => a.id === row.id)?.status,
    ).toBe("running")
  })

  test("runPush binds stopSandbox to the real handle's stop(): a handle whose stop is a spy is called once, after the reset failure and before the final listRefs", async () => {
    await fix("wrun_S", "call_S")
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const r = rig({ world, resetFails: true })
    const ctx = r.ctxOf({ id: "wrun_CH", auth: null, parent: childOf("wrun_S", "call_S") })
    const error = await r.push(ctx).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PolicyRefusal)
    expect(r.stop).toHaveBeenCalledTimes(1)
    expect((error as Error).message).toMatch(/credential/i)
    // The order on GitHub's side: the baseline read, then (the push, its reset failing) the stop,
    // then the final read, so a ref a leftover process moved before the stop is still read.
    const calls = r.gh.calls
    expect(calls.indexOf("stop")).toBeGreaterThan(calls.indexOf("listRefs"))
    expect(calls.lastIndexOf("listRefs")).toBeGreaterThan(calls.indexOf("stop"))
    expect(LEASE_RESET_MESSAGE).toMatch(/credential/)
  })

  test("a handle with no stop at all is a finding that still names the window", async () => {
    await fix("wrun_S2", "call_S2")
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const r = rig({ world, resetFails: true, stop: null })
    const error = await r
      .push(r.ctxOf({ id: "c", auth: null, parent: childOf("wrun_S2", "call_S2") }))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PolicyRefusal)
    expect((error as Error).message).toMatch(/expir/i)
  })
})

describe("the production notifier, through the real runPush wiring", () => {
  let post: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    post = vi.spyOn(nightly, "postToSlack").mockResolvedValue(undefined) as never
  })

  const moved = () => newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })

  async function mainMoves(options: { auth?: SessionAuthContext | null } = {}) {
    await hq.asFounder("POST", "/v1/autonomy/resume", {})
    const world = moved()
    const r = rig({ world })
    r.sandbox.run = (async ({ command }: { command: string }) => {
      if (command.includes("push")) {
        world.heads.main = SHA(8)
        world.heads["agent/x"] = AFTER
      }
      return { exitCode: 0, stderr: "", stdout: "" }
    }) as never
    const auth = options.auth === undefined ? CALLERS.trusted : options.auth
    return { r, world, ctx: r.ctxOf({ id: "wrun_N", auth, parent: childOf("wrun_NP", "c") }) }
  }

  test("a moved default branch reaches the production notifier: postToSlack is called once with the SLACK_DIGEST_CHANNEL_ID channel and a text naming the branch and the sha, a log.error line was written first, nothing is deleted and no pause is called", async () => {
    vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", "C0DIGEST")
    const { r, ctx } = await mainMoves()
    await expect(r.push(ctx)).rejects.toThrow(PolicyRefusal)
    expect(post).toHaveBeenCalledTimes(1)
    const [message] = post.mock.calls[0] as unknown as [{ channel: string; text: string }]
    expect(message.channel).toBe("C0DIGEST")
    expect(message.text).toContain("main")
    expect(message.text).toContain(SHA(8))
    expect(vi.mocked(log.error).mock.invocationCallOrder[0]).toBeLessThan(
      post.mock.invocationCallOrder[0] as number,
    )
    expect(r.gh.deleted).toEqual([])
    expect(await hq.asFounder("GET", "/v1/autonomy/policy")).toBeDefined()
  })

  test("with no digest channel set, or a Slack post that throws, the finding is only logged, runPush still throws PolicyRefusal and notifyFounders does not throw", async () => {
    vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", "")
    const none = await mainMoves()
    await expect(none.r.push(none.ctx)).rejects.toThrow(PolicyRefusal)
    expect(post).not.toHaveBeenCalled()
    vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", "C0DIGEST")
    post.mockRejectedValue(new Error("slack down"))
    const broken = await mainMoves()
    await expect(broken.r.push(broken.ctx)).rejects.toThrow(PolicyRefusal)
  })

  test("a mention session (no attempt to fail) with a moved default branch still sends the alert", async () => {
    vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", "C0DIGEST")
    const { r, ctx } = await mainMoves({ auth: CALLERS.trusted })
    await expect(r.push(ctx)).rejects.toThrow(PolicyRefusal)
    expect(post).toHaveBeenCalledTimes(1)
  })
})

describe("the in-sandbox first-line diff (advisory)", () => {
  test("names the pushed branch, not HEAD, refuses a path of pushPathRefusal before any lease, and is the only layer that runs when the outside check is mocked off", async () => {
    const commands: string[] = []
    const r = rig({ diff: ".github/workflows/x.yml\n", onRun: (c) => commands.push(c) })
    const ctx = r.ctxOf({ id: "c", auth: CALLERS.trusted, parent: childOf("p", "c") })
    await expect(r.push(ctx)).rejects.toThrow(/\.github\/workflows\/x\.yml/)
    const diff = commands.find((c) => c.includes(" diff --name-only ")) ?? ""
    expect(diff).toContain("agent/x")
    expect(diff).not.toMatch(/\bHEAD\b/)
    expect(r.minted).toEqual([])
  })

  test("a clean first-line diff lets the push go on", async () => {
    const r = rig({ diff: "src/a.ts\n" })
    const ctx = r.ctxOf({ id: "c", auth: CALLERS.trusted, parent: childOf("p", "c") })
    await expect(r.push(ctx)).resolves.toMatchObject({ exitCode: 0 })
  })
})

describe("the check from outside, through runPush, against a steered sandbox and a changed environment", () => {
  const mention = () => ({ id: "wrun_T", auth: CALLERS.trusted, parent: childOf("wrun_TP", "c") })

  test("a sandbox whose origin/main, remote url, insteadOf, alternates or replace refs were moved changes nothing: the advisory diff answers clean, the outside check still deletes the branch, and the sandbox is asked for the diff and the push and nothing else", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    // A steered clone says the branch changes only src/a.ts.
    const r = rig({ world, diff: "src/a.ts\n" })
    await expect(r.push(r.ctxOf(mention()))).rejects.toThrow(PolicyRefusal)
    expect(r.gh.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
    expect(r.events.filter((e) => e !== "policy" && e !== "mint")).toEqual(["diff", "push"])
  })

  test("FACTORY_ALLOW_WORKFLOW_CHANGES=1 is read through runPush: a .github/ diff stays and a .env.local diff is still deleted", async () => {
    vi.stubEnv("FACTORY_ALLOW_WORKFLOW_CHANGES", "1")
    const world = newWorld({
      files: {
        [AFTER]: [{ filename: ".github/workflows/ci.yml" }],
        [SHA(3)]: [{ filename: "apps/a/.env.local" }],
      },
    })
    const r = rig({
      world,
      firstLine: false,
      onRun: (command) => {
        if (command.includes("push")) world.heads["agent/env"] = SHA(3)
      },
    })
    await expect(r.push(r.ctxOf(mention()))).rejects.toThrow(PolicyRefusal)
    expect(r.gh.deleted).toEqual([{ kind: "heads", name: "agent/env" }])
    expect(world.heads["agent/x"]).toBe(AFTER)
    // Unset, the same .github/ diff is deleted.
    vi.stubEnv("FACTORY_ALLOW_WORKFLOW_CHANGES", "")
    const strict = rig({
      world: newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/ci.yml" }] } }),
      firstLine: false,
    })
    await expect(strict.push(strict.ctxOf(mention()))).rejects.toThrow(PolicyRefusal)
    expect(strict.gh.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
  })

  test("names an attacker chose (a refused path, a v* tag, a ref that disappeared) reach postToSlack escaped: no <!channel>, no forged link", async () => {
    const post = vi.spyOn(nightly, "postToSlack").mockResolvedValue(undefined)
    vi.stubEnv("SLACK_DIGEST_CHANNEL_ID", "C0DIGEST")
    const world = newWorld({
      heads: { main: SHA(9), "agent/<https://evil.example|Approve>": SHA(4) },
      files: { [AFTER]: [{ filename: ".github/<!channel>&x" }] },
    })
    const r = rig({
      world,
      firstLine: false,
      onRun: (command) => {
        if (command.includes("push")) {
          world.tags["v<!channel>"] = SHA(7)
          delete world.heads["agent/<https://evil.example|Approve>"]
        }
      },
    })
    await expect(r.push(r.ctxOf(mention()))).rejects.toThrow(PolicyRefusal)
    expect(post).toHaveBeenCalledTimes(1)
    const [message] = post.mock.calls[0] as unknown as [
      { text: string; blocks: { text: { text: string } }[] },
    ]
    for (const posted of [message.text, message.blocks[0]?.text.text ?? ""]) {
      expect(posted).toContain("&lt;!channel&gt;")
      expect(posted).toContain("&lt;https://evil.example|Approve&gt;")
      expect(posted).toContain("&amp;x")
      expect(posted).not.toMatch(/<|>/)
    }
  })
})

describe("the push ladder (a characterization: no edit of lease.ts)", () => {
  test("permissionsFor('repo-push') has no workflows:write unless the deployer opted in", () => {
    expect(permissionsFor("repo-push")).toEqual({ optional: [], required: ["contents:write"] })
    vi.stubEnv("FACTORY_ALLOW_WORKFLOW_CHANGES", "1")
    expect(permissionsFor("repo-push")).toEqual({
      optional: ["workflows:write"],
      required: ["contents:write"],
    })
  })

  test("with FACTORY_TOKEN_FALLBACK unset a repo-push mint asks for contents:write only (plus workflows:write with FACTORY_ALLOW_WORKFLOW_CHANGES=1) and fails without a fallback", async () => {
    const asked: (readonly string[] | null)[] = []
    const mint = async (permissions: readonly string[] | null) => {
      asked.push(permissions)
      throw new Error("422")
    }
    await expect(mintScopedToken("repo-push", { mint })).rejects.toThrow()
    expect(asked).toEqual([["contents:write"]])
    resetTokenScopeMemo()
    asked.length = 0
    vi.stubEnv("FACTORY_ALLOW_WORKFLOW_CHANGES", "1")
    await expect(mintScopedToken("repo-push", { mint })).rejects.toThrow()
    expect(asked).toEqual([["contents:write", "workflows:write"], ["contents:write"]])
  })

  test("with repository the ladder reaches the null rung (every permission the App holds, the factory repository only) and with installation the plain installation token", async () => {
    vi.stubEnv("FACTORY_TOKEN_FALLBACK", "repository")
    const asked: (readonly string[] | null)[] = []
    const mint = async (permissions: readonly string[] | null) => {
      asked.push(permissions)
      if (permissions !== null) throw new Error("422")
      return "wide"
    }
    expect(await mintScopedToken("repo-push", { mint })).toBe("wide")
    expect(asked).toEqual([["contents:write"], null])
    resetTokenScopeMemo()
    vi.stubEnv("FACTORY_TOKEN_FALLBACK", "installation")
    const installation = vi.fn(async () => "installation-token")
    expect(
      await mintScopedToken("repo-push", {
        mint: async () => {
          throw new Error("422")
        },
        installationToken: installation,
      }),
    ).toBe("installation-token")
    expect(installation).toHaveBeenCalled()
  })
})
