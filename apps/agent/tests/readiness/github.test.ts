import { afterEach, describe, expect, test, vi } from "vitest"
import { log } from "#lib/log.js"
import {
  mintScopedToken,
  permissionsFor,
  resetTokenScopeMemo,
  TOKEN_SCOPES,
  type TokenMinter,
} from "#lib/github/lease.js"
import {
  contentsDirReply,
  contentsFileReply,
  createReadinessGitHub,
  ReadinessGitHubError,
  ReadinessTokenError,
  repoReply,
  workflowRunsReply,
} from "#lib/readiness/github.js"
import { ago, ghOver, REAL, recordingMint, restFake, TOKEN, urlOf } from "./support.js"

/**
 * The read-only GitHub client the probes use. Its zod schemas parse REAL recorded replies (the
 * same schemas the test fake builds its replies with), it sends GET only, and its token is the
 * strict `repo-probe` scope.
 */
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  resetTokenScopeMemo()
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

describe("real recorded replies", () => {
  test("the schemas the fake uses parse the replies GitHub really sent (jarod-lab/lab, 2026-11-25)", () => {
    expect(contentsFileReply.parse(REAL.contentsFile)).toMatchObject({
      type: "file",
      encoding: "base64",
    })
    expect(contentsDirReply.parse(REAL.contentsDir).length).toBeGreaterThan(0)
    expect(contentsDirReply.parse(REAL.workflowsDir).map((e) => e.name)).toEqual(
      expect.arrayContaining(["ci.yml"]),
    )
    expect(workflowRunsReply.parse(REAL.workflowRuns).workflow_runs.length).toBeGreaterThan(0)
    expect(repoReply.parse(REAL.repo).default_branch).toBe("main")
    expect(workflowRunsReply.parse(REAL.scheduleRuns)).toEqual({
      total_count: 0,
      workflow_runs: [],
    })
  })

  test("the client over a fetch that serves them reads the manifest, lists a directory and maps the runs", async () => {
    const fetched: string[] = []
    const fetchReal = (async (input: RequestInfo | URL) => {
      const { pathname } = new URL(urlOf(input))
      fetched.push(pathname)
      if (pathname.endsWith("/contents/package.json")) return json(REAL.contentsFile)
      if (pathname.endsWith("/contents/scripts")) return json(REAL.contentsDir)
      if (pathname.endsWith("/runs")) return json(REAL.workflowRuns)
      return json(REAL.notFound, 404)
    }) as typeof fetch
    const gh = createReadinessGitHub({
      fetch: fetchReal,
      mint: recordingMint().mint,
      repo: "jarod-lab/lab",
    })
    const text = await gh.getFile("package.json")
    expect(JSON.parse(text ?? "{}")).toMatchObject({ name: "lab" })
    expect(await gh.listDir("scripts")).toEqual(
      (REAL.contentsDir as { name: string }[]).map((entry) => entry.name),
    )
    const runs = await gh.listWorkflowRuns("ci.yml")
    expect(runs.length).toBeGreaterThan(0)
    expect(runs[0]?.at).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(await gh.getFile("factory/readiness.json")).toBeNull()
    expect(await gh.listDir("nope")).toEqual([])
    expect(fetched[0]).toBe("/repos/jarod-lab/lab/contents/package.json")
  })

  test("the fake emits exactly the keys the real replies have", async () => {
    const fake = restFake({
      files: { "package.json": "{}", "scripts/seed.mjs": "//" },
      runs: { "ci.yml": [{ at: ago(1), conclusion: "success" }] },
    })
    const get = async (path: string): Promise<unknown> =>
      (await fake.fetch(`https://api.github.com/repos/acme/widgets/${path}`)).json()
    const keys = (value: unknown): string[] => Object.keys(value as object).sort()
    expect(keys(await get("contents/package.json"))).toEqual(keys(REAL.contentsFile))
    const dir = (await get("contents/scripts")) as unknown[]
    expect(keys(dir[0])).toEqual(keys(REAL.contentsDir[0]))
    const runs = (await get("actions/workflows/ci.yml/runs?per_page=5")) as {
      workflow_runs: unknown[]
    }
    expect(keys(runs)).toEqual(keys(REAL.workflowRuns))
    expect(keys(runs.workflow_runs[0])).toEqual(keys(REAL.workflowRuns.workflow_runs[0]))
    expect(keys(await get("contents/x"))).toEqual(keys(REAL.notFound))
    expect(keys(await get(""))).toEqual(keys(REAL.repo))
  })
})

describe("the client reads, and only reads", () => {
  test("every request is a GET with the token in the header only, a timeout and no body", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = []
    const fetchSpy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: urlOf(input), init })
      const url = urlOf(input)
      if (url.endsWith("/repos/acme/widgets")) return json(REAL.repo)
      return url.includes("/runs") ? json(REAL.workflowRuns) : json(REAL.contentsFile)
    }) as typeof fetch
    const gh = createReadinessGitHub({
      fetch: fetchSpy,
      mint: recordingMint().mint,
      repo: "acme/widgets",
    })
    await gh.getFile("package.json")
    await gh.listDir("apps")
    await gh.listWorkflowRuns("e2e.yml", { event: "schedule" })
    await gh.listWorkflowRuns("e2e.yml", { branch: "main" })
    await gh.defaultBranch()
    expect(seen).toHaveLength(5)
    for (const { url, init } of seen) {
      expect(url.startsWith("https://api.github.com/repos/acme/widgets")).toBe(true)
      expect(url).not.toContain(TOKEN)
      expect(init?.method).toBe("GET")
      expect(init?.body).toBeUndefined()
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`)
    }
    expect(seen[2]?.url).toBe(
      "https://api.github.com/repos/acme/widgets/actions/workflows/e2e.yml/runs?per_page=10&event=schedule",
    )
    expect(seen[3]?.url).toBe(
      "https://api.github.com/repos/acme/widgets/actions/workflows/e2e.yml/runs?per_page=10&branch=main",
    )
    expect(seen[4]?.url).toBe("https://api.github.com/repos/acme/widgets")
  })

  test("paths are percent-encoded per segment, so a name cannot add a segment or a query", async () => {
    const seen: string[] = []
    const gh = createReadinessGitHub({
      fetch: (async (input: RequestInfo | URL) => {
        seen.push(urlOf(input))
        return json(REAL.notFound, 404)
      }) as typeof fetch,
      mint: recordingMint().mint,
      repo: "acme/widgets",
    })
    await gh.getFile("a b/c?d#e.json")
    await gh.listWorkflowRuns("x/../y.yml?event=push").catch(() => undefined)
    expect(seen[0]).toBe("https://api.github.com/repos/acme/widgets/contents/a%20b/c%3Fd%23e.json")
    expect(seen[1]).not.toContain("/../")
    expect(new URL(seen[1] ?? "").searchParams.get("event")).toBeNull()
  })

  test("the source has no verb but GET", async () => {
    const { readFileSync } = await import("node:fs")
    const source = readFileSync(
      new URL("../../agent/lib/readiness/github.ts", import.meta.url),
      "utf8",
    )
    expect(source).toMatch(/method:\s*"GET"/)
    expect(source).not.toMatch(/["'](POST|PUT|PATCH|DELETE)["']/)
  })
})

describe("answers", () => {
  test("a 404 on a file is null and on a directory is an empty list; a directory where a file was asked for is null", async () => {
    const { gh } = ghOver({ files: { "dir/inner.json": "{}" } })
    expect(await gh.getFile("absent.json")).toBeNull()
    expect(await gh.getFile("dir")).toBeNull()
    expect(await gh.listDir("absent")).toEqual([])
    expect(await gh.listDir("dir/inner.json")).toEqual([])
    expect(await gh.listDir("dir")).toEqual(["inner.json"])
    expect(await gh.getFile("dir/inner.json")).toBe("{}")
  })

  test("a file's text round-trips base64 with newlines, multi-byte text and an empty file", async () => {
    const text = "héllo wörld 🌍 ".repeat(40)
    const { gh } = ghOver({ files: { "a.txt": text, "empty.txt": "" } })
    expect(await gh.getFile("a.txt")).toBe(text)
    expect(await gh.getFile("empty.txt")).toBe("")
  })

  test("runs are the run's start time, conclusion, event and branch, newest first as GitHub sent them", async () => {
    const { gh } = ghOver({
      files: {},
      runs: {
        "ci.yml": [
          { at: ago(1), conclusion: "success", event: "schedule" },
          { at: ago(2), conclusion: null, event: "schedule" },
          { at: ago(3), conclusion: "success", event: "pull_request", branch: "feature" },
        ],
      },
    })
    expect(await gh.listWorkflowRuns("ci.yml", { event: "schedule" })).toEqual([
      { at: ago(1), conclusion: "success", event: "schedule", branch: "main" },
      { at: ago(2), conclusion: null, event: "schedule", branch: "main" },
    ])
    expect(await gh.listWorkflowRuns("ci.yml", { event: "push" })).toEqual([])
    expect(await gh.listWorkflowRuns("ci.yml", { branch: "feature" })).toEqual([
      { at: ago(3), conclusion: "success", event: "pull_request", branch: "feature" },
    ])
    expect(await gh.listWorkflowRuns("ci.yml")).toHaveLength(3)
    expect(await gh.defaultBranch()).toBe("main")
  })

  test("a 403, a 500, a 404 on runs and a network failure throw ReadinessGitHubError with the status, 0 for the network", async () => {
    for (const [fail, status] of [
      [403, 403],
      [500, 500],
      ["network", 0],
    ] as const) {
      const { gh } = ghOver({ files: { "a.json": "{}" }, failAll: fail })
      for (const call of [
        () => gh.getFile("a.json"),
        () => gh.listDir("a"),
        () => gh.listWorkflowRuns("ci.yml"),
      ]) {
        const error = await call().then(
          () => null,
          (e: unknown) => e,
        )
        expect(error).toBeInstanceOf(ReadinessGitHubError)
        expect((error as ReadinessGitHubError).status).toBe(status)
      }
    }
    const { gh } = ghOver({ files: {} })
    const missing = await gh.listWorkflowRuns("none.yml").then(
      () => null,
      (e: unknown) => e,
    )
    expect((missing as ReadinessGitHubError).status).toBe(404)
  })

  test("a reply that is not the shape asked for, or not JSON, is an error and never a guess", async () => {
    for (const body of ["<html>oops</html>", JSON.stringify({ unexpected: true }), "null"]) {
      const gh = createReadinessGitHub({
        fetch: (async () => new Response(body, { status: 200 })) as typeof fetch,
        mint: recordingMint().mint,
        repo: "acme/widgets",
      })
      await expect(gh.getFile("a.json")).rejects.toBeInstanceOf(ReadinessGitHubError)
      await expect(gh.listWorkflowRuns("ci.yml")).rejects.toBeInstanceOf(ReadinessGitHubError)
    }
  })

  test("the token never appears in an error, a log or a returned value", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    const { gh } = ghOver({ files: {}, failAll: 403 })
    const error = await gh.getFile("a.json").then(
      () => null,
      (e: unknown) => e,
    )
    expect(JSON.stringify([String(error), (error as Error).stack, warn.mock.calls])).not.toContain(
      TOKEN,
    )
  })
})

describe("the token", () => {
  const PERMS = ["contents:read", "actions:read"]

  test("the scope table's repo-probe row: contents required, actions optional, all read, nothing else (no deployments, pull requests or statuses)", () => {
    expect(TOKEN_SCOPES["repo-probe"]).toEqual({
      required: ["contents:read"],
      optional: ["actions:read"],
    })
    expect(permissionsFor("repo-probe")).toBe(TOKEN_SCOPES["repo-probe"])
    const all = [...TOKEN_SCOPES["repo-probe"].required, ...TOKEN_SCOPES["repo-probe"].optional]
    expect(all.every((entry) => entry.endsWith(":read"))).toBe(true)
    expect(all).toEqual(["contents:read", "actions:read"])
    vi.stubEnv("FACTORY_ALLOW_WORKFLOW_CHANGES", "1")
    expect(permissionsFor("repo-probe")).toBe(TOKEN_SCOPES["repo-probe"])
  })

  test("a client mints the repo-probe scope strict, once, for all its reads", async () => {
    const { gh, mints } = ghOver({ files: { "a.json": "{}" } })
    await gh.getFile("a.json")
    await gh.listDir("x")
    await gh.getFile("b.json")
    expect(mints).toHaveLength(1)
    expect(mints[0]?.[0]).toBe("repo-probe")
    expect(mints[0]?.[2]).toEqual({ strict: true })
  })

  test("a failing mint is a ReadinessGitHubError with no status, every read fails and the mint is tried once", async () => {
    let tries = 0
    const mint: typeof mintScopedToken = async () => {
      tries += 1
      throw new Error("could not narrow")
    }
    const fake = restFake({ files: {} })
    const gh = createReadinessGitHub({ fetch: fake.fetch, mint, repo: "acme/widgets" })
    for (const call of [
      () => gh.getFile("a"),
      () => gh.listDir("a"),
      () => gh.listWorkflowRuns("a.yml"),
    ]) {
      const error = await call().then(
        () => null,
        (e: unknown) => e,
      )
      expect((error as ReadinessGitHubError).status).toBe(0)
    }
    expect(tries).toBe(1)
    expect(fake.calls).toEqual([])
  })

  test("through the real mint the first rung holds when the App grants contents and actions, never null, whatever FACTORY_TOKEN_FALLBACK says", async () => {
    for (const fallback of ["", "repository", "installation"]) {
      resetTokenScopeMemo()
      vi.stubEnv("FACTORY_TOKEN_FALLBACK", fallback)
      const requests: (readonly string[] | null)[] = []
      const mint: TokenMinter = async (permissions) => {
        requests.push(permissions)
        return TOKEN
      }
      const gh = createReadinessGitHub({
        fetch: restFake({ files: { "a.json": "{}" } }).fetch,
        mint: mintScopedToken,
        repo: "acme/widgets",
        mintDependencies: {
          mint,
          installationToken: async () => {
            throw new Error("the connector's full token must never be asked for")
          },
        },
      })
      expect(await gh.getFile("a.json")).toBe("{}")
      expect(requests).toEqual([PERMS])
      expect(requests).not.toContain(null)
    }
  })

  test("an installation without actions:read gets the contents-only rung, and then the runs read is a 403 result, not a wider token", async () => {
    for (const fallback of ["", "repository", "installation"]) {
      resetTokenScopeMemo()
      vi.stubEnv("FACTORY_TOKEN_FALLBACK", fallback)
      const requests: (readonly string[] | null)[] = []
      const gh = createReadinessGitHub({
        fetch: restFake({ files: { "a.json": "{}" }, failPaths: { "/actions/": 403 } }).fetch,
        mint: mintScopedToken,
        repo: "acme/widgets",
        mintDependencies: {
          mint: async (permissions) => {
            requests.push(permissions)
            if (permissions?.includes("actions:read")) throw new Error("422: not granted")
            return TOKEN
          },
          installationToken: async () => {
            throw new Error("the connector's full token must never be asked for")
          },
        },
      })
      expect(await gh.getFile("a.json")).toBe("{}")
      await expect(gh.listWorkflowRuns("a.yml")).rejects.toMatchObject({ status: 403 })
      expect(requests).toEqual([PERMS, ["contents:read"]])
    }
  })

  test("a failed mint is logged with the error's class and message, capped, and never the token", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    const mint: typeof mintScopedToken = async () => {
      throw new TypeError(
        `GitHub refused the installation token request (HTTP 422): ${"x".repeat(900)}`,
      )
    }
    const gh = createReadinessGitHub({
      fetch: restFake({ files: {} }).fetch,
      mint,
      repo: "acme/widgets",
    })
    await expect(gh.getFile("a")).rejects.toBeInstanceOf(ReadinessTokenError)
    expect(warn).toHaveBeenCalledTimes(1)
    const [message, detail] = warn.mock.calls[0] ?? []
    expect(message).toBe("readiness: the probe token could not be minted")
    expect(detail).toMatchObject({ error: "TypeError" })
    expect((detail as { message: string }).message.length).toBe(300)
    expect((detail as { message: string }).message).toContain("HTTP 422")
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN)
  })

  test("with no narrow token at all the read fails closed: no wider token is taken", async () => {
    for (const fallback of ["repository", "installation"]) {
      resetTokenScopeMemo()
      vi.stubEnv("FACTORY_TOKEN_FALLBACK", fallback)
      const requests: (readonly string[] | null)[] = []
      const fake = restFake({ files: { "a.json": "{}" } })
      const gh = createReadinessGitHub({
        fetch: fake.fetch,
        mint: mintScopedToken,
        repo: "acme/widgets",
        mintDependencies: {
          mint: async (permissions) => {
            requests.push(permissions)
            if (permissions !== null) throw new Error("422")
            return TOKEN
          },
          installationToken: async () => TOKEN,
        },
      })
      await expect(gh.getFile("a.json")).rejects.toBeInstanceOf(ReadinessGitHubError)
      expect(requests).not.toContain(null)
      expect(fake.calls).toEqual([])
    }
  })
})
