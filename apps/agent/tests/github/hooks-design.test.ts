import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { designRecord, readDesignPrFacts } from "#lib/design/pr.js"
import { resetBotLoginCache } from "#lib/design/github.js"
import { onCheckSuite, onPullRequest } from "#lib/github/hooks.js"
import { log } from "#lib/log.js"
import { pullRequestRecord, readPrFacts } from "#lib/work/signals.js"
import { recorderStats, resetRecorderStats } from "#lib/work/recorder.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { stubGitHubApp } from "./support/github-app.js"

/**
 * The design pull request hooks (Phase 6, Task 11b): a pull request on `<prefix>design-<slug>-v<N>`
 * reaches the design recorder alone, and only when it is the App's own (or a founder collaborator's)
 * from this repository; a check suite on such a branch starts and records nothing.
 *
 * Nothing is mocked: the hooks build their own hq client from the environment and read the App's
 * login from GitHub (`GET /app`), so the global `fetch` is a router to a fake GitHub (the App's, as
 * strict as `stubGitHubApp`) and either a recording fake hq on the wire or the real hq.
 */
const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const REPO = "acme/widgets"
const DESIGN_REF = "agent/design-onboarding-v2"
const APP_LOGIN = "acme-factory[bot]"

type Handler = (path: string, body: unknown) => Response | Promise<Response>
interface WireCall {
  path: string
  body: Record<string, unknown>
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** What a happy hq answers on each path the hooks use. */
const happy: Handler = (path) => {
  if (path === "/v1/design-pull-requests") return json({ matched: true })
  if (path === "/v1/signals") {
    return json({ signalId: "s", itemId: "i", displayId: "FAC-1", outcome: "created" })
  }
  if (path === "/v1/autonomy/attempt-checks") {
    return json({ allowed: true, reason: null, message: null, attemptLimit: null })
  }
  return json({ matched: true, itemId: "i", state: "review" })
}

let app: ReturnType<typeof stubGitHubApp> | undefined

/**
 * The App's GitHub (its slug is `acme-factory`) and a fake hq share the global fetch: anything
 * for api.github.com goes to the App's fake, everything else to `hq`.
 */
function wire(hq: Handler) {
  app = stubGitHubApp(undefined, "acme-factory")
  const github = globalThis.fetch
  // The persona the mention matcher answers to is NOT the App's login.
  vi.stubEnv("FACTORY_BOT_NAME", "foreman")
  vi.stubEnv("HQ_BASE_URL", "http://hq.test")
  vi.stubEnv("HQ_AGENT_API_KEY", "the-key")
  const calls: WireCall[] = []
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (new URL(url).origin === "https://api.github.com") return github(url, init)
    const path = new URL(url).pathname
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    calls.push({ path, body })
    return hq(path, body)
  })
  return {
    calls,
    /** What was recorded as a design pull request, and what was not. */
    design: () => calls.filter((c) => c.path === "/v1/design-pull-requests"),
    phase4: () => calls.filter((c) => c.path === "/v1/pull-requests" || c.path === "/v1/signals"),
    github: () => (app?.requests ?? []).map((r) => `${r.method} ${new URL(r.url).pathname}`),
  }
}

const context = (options: { senderType?: "User" | "Bot"; repo?: string } = {}) => {
  const fullName = options.repo ?? REPO
  return {
    conversation: { issueNumber: 12, kind: "issue", pullRequestNumber: null },
    delivery: { id: "delivery-1" },
    github: {
      installationId: 99,
      request: async () => ({ body: { role_name: "write" }, ok: true }),
    },
    repository: { fullName, id: 1, name: fullName.split("/")[1], owner: fullName.split("/")[0] },
    sender: { id: 583_231, login: "maintainer", type: options.senderType ?? "User" },
    thread: {},
  } as never
}

interface PrOptions {
  ref?: string
  sha?: string
  headRepo?: string | null
  /** The payload has no head repository key at all. */
  noHeadRepo?: boolean
  login?: string
  type?: string
  association?: string
  merged?: boolean
  state?: "open" | "closed"
  extra?: Record<string, unknown>
  /** `wrapped`: raw is the webhook body, the pull request under `pull_request`; else the object. */
  shape?: "wrapped" | "bare"
}

/** A pull request on a design branch, as the App opens one (GitHub's own shape). */
const prObject = (o: PrOptions = {}) => ({
  number: 41,
  state: o.state ?? "open",
  draft: false,
  merged: o.merged ?? false,
  merged_at: null,
  merged_by: null,
  html_url: "https://evil.example/pull/41",
  url: "https://evil.example/api/pull/41",
  _links: { html: { href: "https://evil.example/pull/41" } },
  // P11: GitHub sends CONTRIBUTOR (not NONE) for a bot that has a history in the repository.
  author_association: o.association ?? "CONTRIBUTOR",
  user: { login: o.login ?? APP_LOGIN, type: o.type ?? "Bot" },
  head: {
    ref: o.ref ?? DESIGN_REF,
    sha: o.sha ?? SHA_A,
    ...(o.noHeadRepo === true
      ? {}
      : { repo: o.headRepo === null ? null : { full_name: o.headRepo ?? REPO } }),
  },
  base: { ref: "main", repo: { full_name: REPO, default_branch: "main" } },
  ...o.extra,
})
const prEvent = (action: string, o: PrOptions = {}) => {
  const pr = prObject(o)
  return {
    action,
    headSha: o.sha ?? SHA_A,
    pullRequestNumber: 41,
    raw: o.shape === "bare" ? pr : { action, pull_request: pr },
  } as never
}

const suiteEvent = (branch: string, overrides: Record<string, unknown> = {}) =>
  ({
    action: "completed",
    app: { slug: "github-actions" },
    checkSuiteId: 4242,
    conclusion: "failure",
    headSha: SHA_A,
    pullRequests: [41],
    raw: { head_branch: branch, head_sha: SHA_A },
    status: "completed",
    ...overrides,
  }) as never

beforeEach(() => {
  resetBotLoginCache()
  resetRecorderStats()
  vi.spyOn(log, "warn").mockImplementation(() => undefined)
})

afterEach(() => {
  app?.restore()
  app = undefined
  resetBotLoginCache()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("a design pull request records through the design recorder alone", () => {
  test("an opened PR on agent/design-x-v2 by the App from this repository records a design pull request, starts no run and does not call record_pull_request (FACTORY_BOT_NAME is a persona: the override is not used)", async () => {
    const hq = wire(happy)
    // A person (not a bot) is the sender: Phase 4 would start a summary run for any other branch.
    const result = await onPullRequest(context({ senderType: "User" }), prEvent("opened"))
    expect(result).toBeNull()
    expect(hq.design()).toEqual([
      {
        path: "/v1/design-pull-requests",
        body: { branch: DESIGN_REF, number: 41, state: "open", headSha: SHA_A },
      },
    ])
    expect(hq.phase4()).toEqual([])
    // GitHub was asked one thing: the App's own login.
    expect(hq.github()).toEqual(["GET /app"])
  })

  test("it works when the payload is the pull request itself, not the webhook body", async () => {
    const hq = wire(happy)
    expect(await onPullRequest(context(), prEvent("opened", { shape: "bare" }))).toBeNull()
    expect(hq.design()).toHaveLength(1)
    expect(hq.phase4()).toEqual([])
  })

  test("a bot with a persona login (foreman[bot], the FACTORY_BOT_NAME) is not the App", async () => {
    const hq = wire(happy)
    expect(await onPullRequest(context(), prEvent("opened", { login: "foreman[bot]" }))).toBeNull()
    expect(hq.calls).toEqual([])
  })

  test("the App's login is matched on the login, never on author_association (CONTRIBUTOR and NONE both record)", async () => {
    for (const association of ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR", "MEMBER"]) {
      const hq = wire(happy)
      await onPullRequest(context(), prEvent("opened", { association }))
      expect(hq.design(), association).toHaveLength(1)
      app?.restore()
      resetBotLoginCache()
      vi.unstubAllGlobals()
    }
  })

  test("a founder collaborator's own design pull request records too, without asking GitHub anything", async () => {
    const hq = wire(happy)
    const event = prEvent("opened", { login: "jarod", type: "User", association: "COLLABORATOR" })
    expect(await onPullRequest(context(), event)).toBeNull()
    expect(hq.design()).toHaveLength(1)
    expect(hq.phase4()).toEqual([])
  })

  test("a synchronize with a new head records that head; closed and merged records merged; closed unmerged records closed", async () => {
    const hq = wire(happy)
    await onPullRequest(context(), prEvent("synchronize", { sha: SHA_B }))
    await onPullRequest(context(), prEvent("closed", { sha: SHA_B, merged: true, state: "closed" }))
    await onPullRequest(context(), prEvent("closed", { sha: SHA_B, state: "closed" }))
    await onPullRequest(context(), prEvent("reopened", { sha: SHA_B }))
    expect(hq.design().map((c) => c.body)).toEqual([
      { branch: DESIGN_REF, number: 41, state: "open", headSha: SHA_B },
      { branch: DESIGN_REF, number: 41, state: "merged", headSha: SHA_B },
      { branch: DESIGN_REF, number: 41, state: "closed", headSha: SHA_B },
      { branch: DESIGN_REF, number: 41, state: "open", headSha: SHA_B },
    ])
    expect(hq.phase4()).toEqual([])
  })

  test("the head comes from the pull request object, else the event's own head sha", async () => {
    const hq = wire(happy)
    const event = prEvent("synchronize", { sha: SHA_B }) as unknown as {
      raw: { pull_request: { head: { sha?: string } } }
    }
    delete event.raw.pull_request.head.sha
    ;(event as unknown as { headSha: string }).headSha = SHA_B
    await onPullRequest(context(), event as never)
    expect(hq.design()[0]?.body.headSha).toBe(SHA_B)
  })

  test("a late event on a closed pull request never says open (a label or an edit after the close)", async () => {
    const hq = wire(happy)
    await onPullRequest(context(), prEvent("labeled", { state: "closed" }))
    await onPullRequest(context(), prEvent("edited", { state: "closed", merged: true }))
    expect(hq.design().map((c) => c.body.state)).toEqual(["closed", "merged"])
  })

  test.each(["labeled", "unlabeled", "edited", "ready_for_review", "converted_to_draft"])(
    "a %s on a design pull request is recorded as open at its head, and starts nothing",
    async (action) => {
      const hq = wire(happy)
      expect(await onPullRequest(context(), prEvent(action))).toBeNull()
      expect(hq.design().map((c) => c.body)).toEqual([
        { branch: DESIGN_REF, number: 41, state: "open", headSha: SHA_A },
      ])
    },
  )

  test("the pull request url is never read from the payload (nothing the payload says about a url reaches hq)", async () => {
    const hq = wire(happy)
    await onPullRequest(context(), prEvent("opened"))
    const [call] = hq.design()
    expect(Object.keys(call?.body ?? {}).sort()).toEqual(["branch", "headSha", "number", "state"])
    expect(JSON.stringify(hq.calls)).not.toContain("evil.example")
  })

  test("only a boolean true merged is a merge (a string says closed, not merged)", async () => {
    const hq = wire(happy)
    const event = prEvent("closed", { state: "closed", extra: { merged: "yes" } })
    await onPullRequest(context(), event)
    expect(hq.design().map((c) => c.body.state)).toEqual(["closed"])
  })

  test("a hq that has no design with that branch (matched false) is not an error", async () => {
    const hq = wire((path) =>
      path === "/v1/design-pull-requests" ? json({ matched: false }) : happy(path, {}),
    )
    expect(await onPullRequest(context(), prEvent("opened"))).toBeNull()
    expect(hq.design()).toHaveLength(1)
    expect(recorderStats().dropped).toBe(0)
  })
})

describe("what is not the App's own design pull request is recorded by neither recorder", () => {
  const refused: [string, PrOptions][] = [
    ["a fork's (head repository another)", { headRepo: "mallory/widgets" }],
    ["a fork of the same name in another owner", { headRepo: "acme/widgets-fork" }],
    ["one whose head repository is missing (null: a deleted fork)", { headRepo: null }],
    ["one whose head repository is absent from the payload", { noHeadRepo: true }],
    ["a stranger's (NONE)", { login: "mallory", type: "User", association: "NONE" }],
    ["a CONTRIBUTOR's", { login: "mallory", type: "User", association: "CONTRIBUTOR" }],
    [
      "a FIRST_TIME_CONTRIBUTOR's",
      { login: "mallory", type: "User", association: "FIRST_TIME_CONTRIBUTOR" },
    ],
    ["another bot's (dependabot[bot])", { login: "dependabot[bot]", type: "Bot" }],
    [
      "another bot's, with a trusted association",
      { login: "other[bot]", type: "Bot", association: "MEMBER" },
    ],
    [
      "a user posing as the App's login (type User)",
      { login: APP_LOGIN, type: "User", association: "NONE" },
    ],
    ["an Organization's", { login: "acme", type: "Organization", association: "OWNER" }],
    ["an author with no type", { type: "" }],
  ]

  test.each(refused)(
    "%s PR with the design ref is recorded by neither recorder and the hook returns null",
    async (_name, o) => {
      for (const action of ["opened", "synchronize", "closed", "reopened"]) {
        const hq = wire(happy)
        // The sender is a person: Phase 4 would start a summary run for it.
        expect(await onPullRequest(context({ senderType: "User" }), prEvent(action, o))).toBeNull()
        expect(hq.calls, `${action} sent hq something`).toEqual([])
        app?.restore()
        resetBotLoginCache()
        vi.unstubAllGlobals()
      }
    },
  )

  test("a pull request with no author at all is recorded by neither", async () => {
    const hq = wire(happy)
    const event = prEvent("opened") as unknown as {
      raw: { pull_request: Record<string, unknown> }
    }
    delete event.raw.pull_request.user
    delete event.raw.pull_request.author_association
    expect(await onPullRequest(context(), event as never)).toBeNull()
    expect(hq.calls).toEqual([])
  })

  test("a design pull request for the wrong repository (the webhook's repository is not the factory's) records nothing", async () => {
    const hq = wire(happy)
    expect(await onPullRequest(context({ repo: "mallory/widgets" }), prEvent("opened"))).toBeNull()
    expect(hq.calls).toEqual([])
  })

  test("with the App's login unavailable, a bot's pull request is not recorded, a founder collaborator's is", async () => {
    const hq = wire(happy)
    // GitHub refuses the App lookup: no bot can match and nothing falls back to FACTORY_BOT_NAME.
    const github = globalThis.fetch
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      new URL(url).origin === "https://api.github.com"
        ? Promise.resolve(json({ message: "boom" }, 500))
        : github(url, init),
    )
    vi.stubEnv("FACTORY_BOT_NAME", "acme-factory")
    expect(await onPullRequest(context(), prEvent("opened"))).toBeNull()
    expect(hq.calls).toEqual([])
    const person = prEvent("opened", { login: "jarod", type: "User", association: "OWNER" })
    expect(await onPullRequest(context(), person)).toBeNull()
    expect(hq.design()).toHaveLength(1)
  })

  test("a design ref is not recorded while hq is not configured, and GitHub is not asked either", async () => {
    const hq = wire(happy)
    vi.stubEnv("HQ_BASE_URL", "")
    expect(await onPullRequest(context(), prEvent("opened"))).toBeNull()
    expect(hq.calls).toEqual([])
    expect(hq.github()).toEqual([])
  })
})

describe("every other pull request follows the existing path unchanged", () => {
  test("a same-repository PR on agent/bug-y by a person still follows the existing path unchanged", async () => {
    const hq = wire(happy)
    const event = prEvent("opened", {
      ref: "agent/bug-y",
      login: "jarod",
      type: "User",
      association: "MEMBER",
    })
    const result = await onPullRequest(context({ senderType: "User" }), event)
    expect(result).not.toBeNull()
    expect(result?.context).toHaveLength(1)
    expect(hq.design()).toEqual([])
    expect(hq.phase4().map((c) => c.path)).toEqual(["/v1/pull-requests"])
    expect(hq.phase4()[0]?.body).toMatchObject({ branch: "agent/bug-y", number: 41 })
    // The App's login was never asked for: only design refs need it.
    expect(hq.github()).toEqual([])
  })

  test("a bot's PR on agent/bug-y is recorded in full and returns null, as before", async () => {
    const hq = wire(happy)
    expect(
      await onPullRequest(
        context({ senderType: "Bot" }),
        prEvent("synchronize", { ref: "agent/bug-y" }),
      ),
    ).toBeNull()
    expect(hq.design()).toEqual([])
    expect(hq.phase4().map((c) => c.path)).toEqual(["/v1/pull-requests"])
  })

  test.each([
    "agent/design-onboarding",
    "agent/design-onboarding-v0",
    "agent/design-Onboarding-v1",
    "agent/design-a/b-v1",
    "other/design-onboarding-v1",
    "agent/redesign-onboarding-v1",
    "my-agent/design-onboarding-v1",
  ])("%s is not a design ref: no design record", async (ref) => {
    const hq = wire(happy)
    await onPullRequest(context({ senderType: "Bot" }), prEvent("opened", { ref }))
    expect(hq.design()).toEqual([])
  })

  test("a branch that is not a design ref but starts with the factory prefix still reaches Phase 4's recorder", async () => {
    const hq = wire(happy)
    await onPullRequest(
      context({ senderType: "Bot" }),
      prEvent("opened", { ref: "agent/design-onboarding" }),
    )
    expect(hq.phase4().map((c) => c.path)).toEqual(["/v1/pull-requests"])
  })

  test("Phase 4's recorder is unchanged: it still maps a design branch (the hook, not the recorder, keeps design refs out)", () => {
    const event = prEvent("opened", { ref: DESIGN_REF }) as never
    const facts = readPrFacts(context(), event)
    expect(facts).not.toBeNull()
    expect(facts && pullRequestRecord(facts)).toMatchObject({ branch: DESIGN_REF, number: 41 })
  })
})

describe("a check suite on a design branch", () => {
  test("a failed check suite on agent/design-x-v2 returns null and records nothing; on agent/bug-y it still returns the CI-fix dispatch", async () => {
    const hq = wire(happy)
    expect(await onCheckSuite(context(), suiteEvent(DESIGN_REF))).toBeNull()
    // Not a Phase 4 check, not hq's policy question (mayDispatch), and not GitHub either.
    expect(hq.calls).toEqual([])
    expect(hq.github()).toEqual([])

    const dispatched = await onCheckSuite(context(), suiteEvent("agent/bug-y"))
    expect(dispatched).not.toBeNull()
    expect(dispatched?.context).toHaveLength(1)
    expect(hq.calls.map((c) => c.path)).toEqual([
      "/v1/pull-requests",
      "/v1/autonomy/attempt-checks",
    ])
  })

  test("the design branch is decided before anything else: a failed suite on it never reads the delivery context (checkSuiteDispatch would)", async () => {
    const hq = wire(happy)
    const untouchable = new Proxy(
      {},
      {
        get() {
          throw new Error("the context was read")
        },
      },
    ) as never
    await expect(onCheckSuite(untouchable, suiteEvent(DESIGN_REF))).resolves.toBeNull()
    expect(hq.calls).toEqual([])
  })

  test("the branch is read from check_suite.head_branch too, and any conclusion records nothing", async () => {
    const hq = wire(happy)
    for (const conclusion of ["failure", "success", "cancelled", "timed_out", "neutral"]) {
      for (const raw of [
        { head_branch: DESIGN_REF },
        { check_suite: { head_branch: DESIGN_REF } },
      ]) {
        expect(
          await onCheckSuite(context(), suiteEvent("x", { conclusion, raw })),
          `${conclusion} ${JSON.stringify(raw)}`,
        ).toBeNull()
      }
    }
    expect(
      await onCheckSuite(context(), suiteEvent(DESIGN_REF, { action: "requested" })),
    ).toBeNull()
    expect(hq.calls).toEqual([])
  })

  test("a design branch's suite starts no CI-fix session even when hq would say yes, and a design suite with no pull request records no signal", async () => {
    const hq = wire(happy)
    expect(await onCheckSuite(context(), suiteEvent(DESIGN_REF, { pullRequests: [] }))).toBeNull()
    expect(hq.calls).toEqual([])
  })

  test("the check suites of other branches are unchanged: main with no pull request is a ci_failure signal, a green factory branch updates the checks", async () => {
    const hq = wire(happy)
    const noPr = suiteEvent("main", {
      pullRequests: [],
      raw: { head_branch: "main", head_sha: SHA_A },
    })
    expect(await onCheckSuite(context(), noPr)).toBeNull()
    expect(hq.calls.map((c) => c.path)).toEqual(["/v1/signals"])
    await onCheckSuite(context(), suiteEvent("agent/bug-y", { conclusion: "success" }))
    expect(hq.calls.map((c) => c.path)).toEqual(["/v1/signals", "/v1/pull-requests"])
  })
})

describe("the hooks never throw and a failing hq never changes a result", () => {
  const failures: [string, Handler][] = [
    ["a 409", () => json({ error: { code: "CONFLICT", message: "SECRET design text" } }, 409)],
    ["a 400", () => json({ error: { code: "BAD_REQUEST", message: "bad" } }, 400)],
    ["a 503", () => json({ error: { code: "UNAVAILABLE", message: "down" } }, 503)],
    ["a reply of the wrong shape", () => json({ nope: true })],
    ["a body that is not JSON", () => new Response("<html>", { status: 502 })],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    [
      "a synchronous throw",
      () => {
        throw new Error("sync")
      },
    ],
  ]

  test.each(failures)(
    "with hq answering %s, a design pull request still returns null and a design suite still returns null",
    async (_name, fail) => {
      wire(fail)
      await expect(onPullRequest(context(), prEvent("opened"))).resolves.toBeNull()
      await expect(
        onPullRequest(context(), prEvent("synchronize", { sha: SHA_B })),
      ).resolves.toBeNull()
      await expect(onCheckSuite(context(), suiteEvent(DESIGN_REF))).resolves.toBeNull()
      expect(recorderStats().dropped).toBe(2)
      expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("SECRET")
    },
  )

  test("a hq that never answers (3 s timeout) is dropped and the hook returns null", async () => {
    wire(happy)
    const github = globalThis.fetch
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const fired = new AbortController()
      fired.abort(new DOMException("The operation timed out", "TimeoutError"))
      return fired.signal
    })
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      new URL(url).origin === "https://api.github.com"
        ? github(url, { ...init, signal: undefined })
        : init.signal?.aborted
          ? Promise.reject(init.signal.reason)
          : new Promise<Response>(() => undefined),
    )
    expect(await onPullRequest(context(), prEvent("opened"))).toBeNull()
    expect(timeout).toHaveBeenCalledWith(3000)
    expect(recorderStats()).toMatchObject({ dropped: 1, unavailable: 1 })
  })

  test("GitHub failing for the App's login does not throw out of the hook", async () => {
    wire(happy)
    vi.stubGlobal("fetch", () => {
      throw new Error("The network is down")
    })
    await expect(onPullRequest(context(), prEvent("opened"))).resolves.toBeNull()
  })

  test.each([
    ["no raw", { action: "opened", headSha: SHA_A, pullRequestNumber: 41 }],
    ["raw null", { action: "opened", headSha: SHA_A, pullRequestNumber: 41, raw: null }],
    ["raw a string", { action: "opened", headSha: SHA_A, pullRequestNumber: 41, raw: "x" }],
    ["head null", { action: "opened", headSha: null, pullRequestNumber: 41, raw: { head: null } }],
    ["head a number", { action: "opened", headSha: null, pullRequestNumber: 41, raw: { head: 7 } }],
    [
      "head ref a number",
      { action: "opened", headSha: null, pullRequestNumber: 41, raw: { head: { ref: 7 } } },
    ],
    [
      "user null",
      {
        action: "opened",
        headSha: SHA_A,
        pullRequestNumber: 41,
        raw: prObject({ extra: { user: null } }),
      },
    ],
    [
      "user a string",
      {
        action: "opened",
        headSha: SHA_A,
        pullRequestNumber: 41,
        raw: prObject({ extra: { user: "x" } }),
      },
    ],
    [
      "head sha garbage",
      { action: "synchronize", headSha: "zz", pullRequestNumber: 41, raw: prObject({ sha: "zz" }) },
    ],
    [
      "number not an integer",
      { action: "opened", headSha: SHA_A, pullRequestNumber: 1.5, raw: prObject() },
    ],
    ["number zero", { action: "opened", headSha: SHA_A, pullRequestNumber: 0, raw: prObject() }],
  ])(
    "an odd payload (%s) never throws out of the hook and records nothing",
    async (_name, event) => {
      const hq = wire(happy)
      // A bot sender: whatever the payload holds, Phase 4 starts no summary run for it either.
      await expect(
        onPullRequest(context({ senderType: "Bot" }), event as never),
      ).resolves.toBeNull()
      expect(hq.design()).toEqual([])
    },
  )

  test("an odd check suite (no raw, no pull requests array) never throws", async () => {
    wire(happy)
    await expect(
      onCheckSuite(context(), { action: "completed", raw: null } as never),
    ).resolves.toBeNull()
    await expect(
      onCheckSuite(context(), { action: "completed", raw: {}, pullRequests: "x" } as never),
    ).resolves.toBeNull()
  })
})

describe("designRecord and readDesignPrFacts", () => {
  const ctx = { repo: REPO, prefix: "agent/", botLogin: APP_LOGIN }
  const facts = (over: Partial<Parameters<typeof designRecord>[0]> = {}) => ({
    repo: REPO,
    number: 41,
    action: "opened",
    merged: false,
    prState: "open" as const,
    headSha: SHA_A,
    headRef: DESIGN_REF,
    headRepo: REPO,
    baseRepo: REPO,
    authorLogin: APP_LOGIN,
    authorType: "Bot",
    authorAssociation: "CONTRIBUTOR",
    ...over,
  })

  test("it maps the action and the merge to a state, and carries the head", () => {
    expect(designRecord(facts(), ctx)).toEqual({
      branch: DESIGN_REF,
      number: 41,
      state: "open",
      headSha: SHA_A,
    })
    expect(
      designRecord(facts({ action: "closed", prState: "closed", merged: true }), ctx)?.state,
    ).toBe("merged")
    expect(designRecord(facts({ action: "closed", prState: "closed" }), ctx)?.state).toBe("closed")
    expect(designRecord(facts({ action: "synchronize", headSha: SHA_B }), ctx)?.headSha).toBe(SHA_B)
  })

  test("it omits a head it cannot trust, and a synchronize with no usable head records nothing", () => {
    expect(designRecord(facts({ headSha: null }), ctx)).toEqual({
      branch: DESIGN_REF,
      number: 41,
      state: "open",
    })
    expect(designRecord(facts({ headSha: "zz" }), ctx)).not.toHaveProperty("headSha")
    expect(designRecord(facts({ action: "synchronize", headSha: null }), ctx)).toBeNull()
    expect(designRecord(facts({ action: "synchronize", headSha: "zz" }), ctx)).toBeNull()
  })

  test("it is null unless ownDesignPr holds, and never reads a url", () => {
    expect(designRecord(facts({ headRepo: "mallory/widgets" }), ctx)).toBeNull()
    expect(designRecord(facts({ headRepo: null }), ctx)).toBeNull()
    expect(designRecord(facts({ authorLogin: "dependabot[bot]" }), ctx)).toBeNull()
    expect(designRecord(facts({ headRef: "agent/bug-y" }), ctx)).toBeNull()
    expect(designRecord(facts(), { ...ctx, botLogin: "" })).toBeNull()
    expect(designRecord(facts({ number: 0 }), ctx)).toBeNull()
    expect(designRecord(facts({ number: 1.5 }), ctx)).toBeNull()
    expect(Object.keys(designRecord(facts(), ctx) ?? {}).sort()).toEqual([
      "branch",
      "headSha",
      "number",
      "state",
    ])
  })

  test("readDesignPrFacts reads the author, association and type beside what readPrFacts reads, and the base repository from the webhook", () => {
    const event = prEvent("opened", { login: "Jarod", type: "User", association: "OWNER" })
    expect(readDesignPrFacts(context({ repo: "Acme/Widgets" }), event)).toEqual({
      repo: "acme/widgets",
      number: 41,
      action: "opened",
      merged: false,
      prState: "open",
      headSha: SHA_A,
      headRef: DESIGN_REF,
      headRepo: REPO,
      baseRepo: "acme/widgets",
      authorLogin: "Jarod",
      authorType: "User",
      authorAssociation: "OWNER",
    })
  })

  test("readDesignPrFacts: no head ref means no facts; a missing head repository is null; a missing author is empty strings", () => {
    const noRef = {
      action: "opened",
      headSha: SHA_A,
      pullRequestNumber: 41,
      raw: { head: {} },
    } as never
    expect(readDesignPrFacts(context(), noRef)).toBeNull()
    const f = readDesignPrFacts(
      context(),
      prEvent("opened", { headRepo: null, extra: { user: null } }),
    )
    expect(f).toMatchObject({ headRepo: null, authorLogin: "", authorType: "", prState: "open" })
  })
})

describe("with the real hq", () => {
  let hq: HqFixture
  beforeAll(async () => {
    hq = await createHqFixture()
  }, 60_000)
  afterAll(async () => {
    await hq.close()
  })

  let seq = 0
  /** A design with a recorded version at SHA_A and its pull request open, accepted by the founder. */
  async function accepted() {
    seq += 1
    const slug = `onboarding${seq}`
    const made = await hq.asFounder("POST", "/v1/designs", {
      name: `Onboarding ${seq}`,
      slug,
      extension: "svg",
      repo: REPO,
    })
    expect(made.status, JSON.stringify(made.body)).toBe(200)
    const designId = (made.body as { designId: string }).designId
    const branch = `agent/design-${slug}-v1`
    await hq.client.recordDesignVersion({
      designId,
      branch,
      headSha: SHA_A,
      summary: "First",
      content: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      branchPrefix: "agent/",
    })
    await hq.client.recordDesignPullRequest({ branch, number: 41, state: "open", headSha: SHA_A })
    const accept = await hq.asFounder("POST", `/v1/designs/${designId}/accept`, {
      designId,
      versionNumber: 1,
      headSha: SHA_A,
    })
    expect(accept.status, JSON.stringify(accept.body)).toBe(200)
    return { designId, branch }
  }

  /** The hooks' fetch: the App's GitHub, and every other request replayed on the real hq. */
  function useRealHq() {
    app = stubGitHubApp(undefined, "acme-factory")
    const github = globalThis.fetch
    vi.stubEnv("FACTORY_BOT_NAME", "foreman")
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "not-the-fixtures-key")
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (new URL(url).origin === "https://api.github.com") return github(url, init)
      const { pathname, search } = new URL(url)
      const reply = await hq.asAgent("POST", pathname + search, JSON.parse(init.body as string))
      return json(reply.body, reply.status)
    })
  }

  const version = async (designId: string) => {
    const reply = await hq.asAgent("GET", `/v1/designs/${designId}`)
    return (
      reply.body as unknown as {
        versions: {
          accepted: unknown
          moved: boolean
          pullRequest: { number: number; state: string; headSha: string | null } | null
        }[]
      }
    ).versions[0]
  }

  test("a synchronize at a new head voids an accept: the hook passes the new head through to hq", async () => {
    const { designId, branch } = await accepted()
    expect((await version(designId))?.accepted).toBeTruthy()
    useRealHq()
    const event = prEvent("synchronize", { ref: branch, sha: SHA_B })
    expect(await onPullRequest(context(), event)).toBeNull()
    expect(await version(designId)).toMatchObject({
      accepted: null,
      moved: true,
      pullRequest: { number: 41, state: "open", headSha: SHA_B },
    })
    expect(recorderStats().dropped).toBe(0)
    const again = await hq.asFounder("POST", `/v1/designs/${designId}/accept`, {
      designId,
      versionNumber: 1,
      headSha: SHA_A,
    })
    expect(again.status).toBe(409)
  })

  test("a fork's pull request on the same branch changes nothing in hq", async () => {
    const { designId, branch } = await accepted()
    useRealHq()
    for (const action of ["synchronize", "closed"]) {
      const forked = prEvent(action, {
        ref: branch,
        sha: SHA_B,
        headRepo: "mallory/widgets",
        state: action === "closed" ? "closed" : "open",
      })
      expect(await onPullRequest(context(), forked)).toBeNull()
    }
    const stranger = prEvent("closed", {
      ref: branch,
      login: "mallory",
      type: "User",
      association: "NONE",
      state: "closed",
    })
    expect(await onPullRequest(context(), stranger)).toBeNull()
    expect(await version(designId)).toMatchObject({
      moved: false,
      pullRequest: { number: 41, state: "open", headSha: SHA_A },
    })
    expect((await version(designId))?.accepted).toBeTruthy()
  })

  test("closed unmerged voids the accept; a merge at the accepted head records merged", async () => {
    const closed = await accepted()
    useRealHq()
    await onPullRequest(context(), prEvent("closed", { ref: closed.branch, state: "closed" }))
    expect(await version(closed.designId)).toMatchObject({
      accepted: null,
      pullRequest: { state: "closed" },
    })

    const merged = await accepted()
    await onPullRequest(
      context(),
      prEvent("closed", { ref: merged.branch, state: "closed", merged: true }),
    )
    expect(await version(merged.designId)).toMatchObject({ pullRequest: { state: "merged" } })
  })

  test("the pull request a design's version names and a PR for an unknown branch: matched false, no error", async () => {
    useRealHq()
    expect(
      await onPullRequest(context(), prEvent("opened", { ref: "agent/design-nobody-v1" })),
    ).toBeNull()
    expect(recorderStats().dropped).toBe(0)
  })
})
