import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { onCheckSuite, onComment, onIssue, onPullRequest } from "#lib/github/hooks.js"
import { log } from "#lib/log.js"
import { recorderStats, resetRecorderStats } from "#lib/work/recorder.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { REPO, useRealHq } from "../work/attempts-support.js"

/**
 * The two dispatching hooks (`onIssue` with the factory label, `onCheckSuite` on a factory branch)
 * ask hq whether agents may start, after they have recorded the signal, and return null when hq
 * says no, cannot be asked or is not configured. A hook never throws. `onComment` and
 * `onPullRequest` start no attempt and are not gated.
 */
const SHA = "a".repeat(40)

const context = (permission = "write") =>
  ({
    conversation: { issueNumber: 12, kind: "issue", pullRequestNumber: null },
    delivery: { id: "delivery-1" },
    github: {
      installationId: 99,
      request: async () => ({ body: { role_name: permission }, ok: true }),
    },
    repository: { fullName: REPO, id: 1, name: "widgets", owner: "acme" },
    sender: { id: 583_231, login: "maintainer", type: "User" },
    thread: {},
  }) as never

const issueEvent = (action: string, number = 12) =>
  ({
    action,
    issueNumber: number,
    raw: {
      title: "Checkout fails",
      body: "Steps: pay.",
      author_association: "MEMBER",
      user: { login: "maintainer", type: "User" },
      updated_at: "2026-11-24T10:00:00Z",
      labels: [{ name: "agent:build" }],
    },
  }) as never

const suiteEvent = (branch = "agent/bug-y") =>
  ({
    action: "completed",
    app: { slug: "github-actions" },
    checkSuiteId: 4242,
    conclusion: "failure",
    headSha: SHA,
    pullRequests: [34],
    raw: { head_branch: branch, head_sha: SHA },
    status: "completed",
  }) as never

const prEvent = () =>
  ({
    action: "opened",
    headSha: SHA,
    pullRequestNumber: 34,
    raw: {
      number: 34,
      state: "open",
      draft: false,
      merged: false,
      additions: 1,
      deletions: 1,
      changed_files: 1,
      html_url: "https://github.com/acme/widgets/pull/34",
      head: { ref: "feature/x", sha: SHA, repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO, default_branch: "main" } },
    },
  }) as never

const comment = {
  author: { id: 1, login: "maintainer", type: "User" },
  body: "@foreman fix this",
  raw: { author_association: "MEMBER" },
} as never

let hq: HqFixture
beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)
afterAll(async () => {
  await hq.close()
})
beforeEach(() => {
  hq.newDay()
  vi.stubEnv("FACTORY_BOT_NAME", "foreman")
  resetRecorderStats()
  vi.spyOn(log, "warn").mockImplementation(() => undefined)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await hq.asFounder("POST", "/v1/autonomy/resume", {})
})

const pause = () => hq.asFounder("POST", "/v1/autonomy/pause", { note: "stand down" })
const checks = (requests: string[]) =>
  requests.filter((r) => r.endsWith("/v1/autonomy/attempt-checks"))

describe("while paused", () => {
  test("onIssue with the agent:build label and onCheckSuite on a factory branch return null, dispatch nothing and still record the signal; unpaused they return the same dispatch as before", async () => {
    const bridge = useRealHq(hq)
    const open = await onIssue(context(), issueEvent("labeled", 501))
    expect(open).not.toBeNull()
    expect(open?.context).toHaveLength(1)
    expect(await onCheckSuite(context(), suiteEvent())).not.toBeNull()

    await pause()
    bridge.requests.length = 0
    expect(await onIssue(context(), issueEvent("labeled", 502))).toBeNull()
    expect(await onCheckSuite(context(), suiteEvent())).toBeNull()
    // The signal is recorded first, then asked: recording is never blocked by the policy.
    const items = await hq.client.listWorkItems({ dedupeKey: `github-issue:${REPO}#502` })
    expect(items.items).toHaveLength(1)
    expect(bridge.requests.indexOf("POST /v1/signals")).toBeLessThan(
      bridge.requests.indexOf("POST /v1/autonomy/attempt-checks"),
    )
    expect(bridge.requests.indexOf("POST /v1/pull-requests")).toBeLessThan(
      bridge.requests.lastIndexOf("POST /v1/autonomy/attempt-checks"),
    )
    expect(checks(bridge.requests)).toHaveLength(2)
    expect(vi.mocked(log.warn).mock.calls.some((c) => String(c[0]).includes("policy"))).toBe(true)
  })

  test("in label mode a paused hq still stops a label-triggered build (the label is the dispatch, the gate is hq's)", async () => {
    useRealHq(hq)
    await pause()
    expect(await onIssue(context(), issueEvent("labeled", 503))).toBeNull()
    await hq.asFounder("POST", "/v1/autonomy/resume", {})
    expect(await onIssue(context(), issueEvent("labeled", 503))).not.toBeNull()
  })

  test("onComment and onPullRequest are not gated: a paused hq changes neither result and neither asks hq", async () => {
    const bridge = useRealHq(hq)
    await pause()
    bridge.requests.length = 0
    expect(await onComment(context(), comment)).not.toBeNull()
    expect(await onPullRequest(context(), prEvent())).not.toBeNull()
    expect(checks(bridge.requests)).toEqual([])
  })

  test("an issue that is no dispatch (no label) asks nothing", async () => {
    const bridge = useRealHq(hq)
    expect(
      await onIssue(context(), {
        ...(issueEvent("opened") as object),
        raw: { ...(issueEvent("opened") as { raw: object }).raw, labels: [] },
      } as never),
    ).toBeNull()
    expect(checks(bridge.requests)).toEqual([])
  })
})

describe("with hq failing or absent", () => {
  const jsonReply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const wireFailures: [string, () => Response | Promise<Response>][] = [
    ["a 500", () => jsonReply({ error: { code: "X", message: "boom" } }, 500)],
    [
      "a Policy: 403",
      () => jsonReply({ error: { code: "FORBIDDEN", message: "Policy: agents are paused" } }, 403),
    ],
    ["a 404", () => jsonReply({ error: { code: "NOT_FOUND", message: "x" } }, 404)],
    ["a malformed body", () => new Response("<html>")],
    ["a reply of the wrong shape", () => jsonReply({ allowed: "maybe" })],
    [
      "a refused connection",
      () => {
        throw new TypeError("fetch failed")
      },
    ],
  ]

  test.each(wireFailures)(
    "with hq answering %s, onIssue and onCheckSuite return null and never throw, and onPullRequest, onComment and signal recording behave as before",
    async (_name, fail) => {
      vi.stubEnv("HQ_BASE_URL", "http://hq.test")
      vi.stubEnv("HQ_AGENT_API_KEY", "k")
      const recorded: string[] = []
      vi.stubGlobal("fetch", async (url: string) => {
        const path = new URL(url).pathname
        if (path === "/v1/autonomy/attempt-checks") return fail()
        recorded.push(path)
        return jsonReply(
          path === "/v1/signals"
            ? { signalId: "s", itemId: "i", displayId: "FAC-1", outcome: "created" }
            : { matched: true, itemId: "i", state: "review" },
        )
      })
      await expect(onIssue(context(), issueEvent("labeled"))).resolves.toBeNull()
      await expect(onCheckSuite(context(), suiteEvent())).resolves.toBeNull()
      await expect(onPullRequest(context(), prEvent())).resolves.not.toBeNull()
      await expect(onComment(context(), comment)).resolves.not.toBeNull()
      expect(recorded).toContain("/v1/signals")
      expect(recorded).toContain("/v1/pull-requests")
    },
  )

  test("with hq down onIssue and onCheckSuite return null and never throw (the 3 s timeout holds)", async () => {
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const fired = new AbortController()
      fired.abort(new DOMException("The operation timed out", "TimeoutError"))
      return fired.signal
    })
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      init.signal?.aborted
        ? Promise.reject(init.signal.reason)
        : new Promise<Response>(() => undefined),
    )
    await expect(onIssue(context(), issueEvent("labeled"))).resolves.toBeNull()
    await expect(onCheckSuite(context(), suiteEvent())).resolves.toBeNull()
    await expect(onPullRequest(context(), prEvent())).resolves.not.toBeNull()
    await expect(onComment(context(), comment)).resolves.not.toBeNull()
    expect(timeout).toHaveBeenCalledWith(3000)
    expect(recorderStats().unavailable).toBeGreaterThanOrEqual(2)
  })

  test("with hq not configured the dispatching hooks return null (fail closed), the rest are as before", async () => {
    vi.stubEnv("HQ_BASE_URL", "")
    vi.stubEnv("HQ_AGENT_API_KEY", "")
    vi.stubGlobal("fetch", () => {
      throw new Error("The network was used: this suite must stay offline.")
    })
    await expect(onIssue(context(), issueEvent("labeled"))).resolves.toBeNull()
    await expect(onCheckSuite(context(), suiteEvent())).resolves.toBeNull()
    await expect(onPullRequest(context(), prEvent())).resolves.not.toBeNull()
    await expect(onComment(context(), comment)).resolves.not.toBeNull()
  })

  test("a hook never throws whatever the gate does: a throwing logger or a client that throws in the gate included", async () => {
    useRealHq(hq)
    vi.mocked(log.warn).mockImplementation(() => {
      throw new Error("logger down")
    })
    await pause()
    await expect(onIssue(context(), issueEvent("labeled", 504))).resolves.toBeNull()
    await expect(onCheckSuite(context(), suiteEvent())).resolves.toBeNull()
  })
})
