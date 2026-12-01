import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  appBotLogin,
  DesignGitHubError,
  designReadToken,
  resetBotLoginCache,
  restDesignGitHub,
} from "#lib/design/github.js"
import { ownDesignPr } from "#lib/design/ref.js"
import { NarrowTokenError, resetTokenScopeMemo } from "#lib/github/lease.js"
import { stubGitHubApp } from "../github/support/github-app.js"
import { createFakeGitHub, FACTORY, FAKE_TOKEN } from "./support/fake-github.js"

// `appBotLogin` asks GitHub for the App's slug (`GET /app`, signed with the App's JWT); the fake in
// `tests/github/support/github-app.ts` answers it and refuses a request GitHub would refuse.
describe("appBotLogin", () => {
  let app: ReturnType<typeof stubGitHubApp> | undefined
  const slugRequests = () => app?.requests.filter((r) => r.url.endsWith("/app")) ?? []

  beforeEach(() => {
    resetBotLoginCache()
    vi.stubEnv("FACTORY_BOT_NAME", undefined)
    vi.stubEnv("GITHUB_APP_SLUG", undefined)
  })
  afterEach(() => {
    app?.restore()
    app = undefined
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    resetBotLoginCache()
  })

  test("appBotLogin is the App slug plus [bot]; with FACTORY_BOT_NAME=Foreman and GITHUB_APP_SLUG=foreman set and the App slug acme-factory, ownDesignPr accepts an author acme-factory[bot] and refuses foreman[bot]", async () => {
    vi.stubEnv("FACTORY_BOT_NAME", "Foreman")
    vi.stubEnv("GITHUB_APP_SLUG", "foreman")
    app = stubGitHubApp(undefined, "acme-factory")
    // stubGitHubApp stubs the environment too: put the persona override back on top of it.
    vi.stubEnv("FACTORY_BOT_NAME", "Foreman")
    vi.stubEnv("GITHUB_APP_SLUG", "foreman")

    const login = await appBotLogin()
    expect(login).toBe("acme-factory[bot]")
    expect(slugRequests()).toHaveLength(1)

    const facts = (authorLogin: string) => ({
      headRepo: FACTORY,
      baseRepo: FACTORY,
      headRef: "agent/design-x-v1",
      authorLogin,
      authorType: "Bot",
      authorAssociation: "NONE",
    })
    const ctx = { repo: FACTORY, prefix: "agent/", botLogin: login }
    expect(ownDesignPr(facts("acme-factory[bot]"), ctx)).toBe(true)
    expect(ownDesignPr(facts("foreman[bot]"), ctx)).toBe(false)
    expect(ownDesignPr(facts("Foreman[bot]"), ctx)).toBe(false)
  })

  test("it asks GitHub with the App's JWT, once, and the answer is kept", async () => {
    app = stubGitHubApp(undefined, "acme-factory")
    expect(await appBotLogin()).toBe("acme-factory[bot]")
    expect(await appBotLogin()).toBe("acme-factory[bot]")
    expect(slugRequests()).toHaveLength(1)
    const [request] = slugRequests()
    expect(request?.method).toBe("GET")
    expect(request?.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
  })

  test("two asks at once share one request", async () => {
    app = stubGitHubApp(undefined, "acme-factory")
    const both = await Promise.all([appBotLogin(), appBotLogin()])
    expect(both).toEqual(["acme-factory[bot]", "acme-factory[bot]"])
    expect(slugRequests()).toHaveLength(1)
  })

  test("appBotLogin caches a success and, after a failure, rejects and is retried (a wrong value is never cached)", async () => {
    // First: GitHub answers with no slug.
    app = stubGitHubApp(undefined, undefined)
    await expect(appBotLogin()).rejects.toThrow(/slug/i)
    await expect(appBotLogin()).rejects.toThrow(/slug/i)
    expect(slugRequests()).toHaveLength(2)
    app.restore()
    // GitHub recovers: the next ask is answered, not remembered as the failure.
    app = stubGitHubApp(undefined, "acme-factory")
    expect(await appBotLogin()).toBe("acme-factory[bot]")
    expect(slugRequests()).toHaveLength(1)
    // And now it is kept, even if GitHub goes away.
    app.restore()
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")))
    expect(await appBotLogin()).toBe("acme-factory[bot]")
  })

  test("a slug that is not a slug is refused, never turned into a login", async () => {
    for (const slug of ["Acme-Factory", "evil name (x)", "a".repeat(81), 42]) {
      app = stubGitHubApp(undefined, slug)
      await expect(appBotLogin(), String(slug)).rejects.toThrow()
      app.restore()
    }
  })

  test("missing credentials reject naming the variable, not a value", async () => {
    vi.stubEnv("GITHUB_APP_ID", "")
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "")
    await expect(appBotLogin()).rejects.toThrow(/GITHUB_APP_ID/)
  })
})

describe("restDesignGitHub", () => {
  const SHA = "a".repeat(40)
  let gh: ReturnType<typeof createFakeGitHub>
  let minted: number
  const token = () => {
    minted += 1
    return Promise.resolve(FAKE_TOKEN)
  }
  const rest = () => restDesignGitHub(token, { fetch: gh.fetch })

  beforeEach(() => {
    gh = createFakeGitHub()
    minted = 0
  })

  test("getPull reads GET /repos/<factory repo>/pulls/<n> and returns the facts the trust check needs", async () => {
    gh.addPull(7, "x", 1, { headSha: SHA, authorAssociation: "MEMBER" })
    expect(await rest().getPull(7)).toEqual({
      state: "open",
      headRef: "agent/design-x-v1",
      headSha: SHA,
      headRepo: FACTORY,
      baseRepo: FACTORY,
      authorLogin: "acme-factory[bot]",
      authorType: "Bot",
      authorAssociation: "MEMBER",
      changedFiles: 1,
    })
    expect(gh.requests).toEqual([{ method: "GET", path: `/repos/${FACTORY}/pulls/7`, query: "" }])
  })

  test("a deleted fork is a null head repository, not a refusal to parse", async () => {
    gh.addPull(7, "x", 1, { headRepo: null })
    expect((await rest().getPull(7)).headRepo).toBeNull()
  })

  test("listPullFiles asks for two files and returns filename, status and previous_filename", async () => {
    gh.addPull(7, "x", 1, {
      files: [
        { filename: "design/x.svg", status: "renamed", previous_filename: "design/old.svg" },
        { filename: "README.md", status: "modified" },
        { filename: "third.md", status: "added" },
      ],
      changedFiles: 3,
    })
    const files = await rest().listPullFiles(7)
    expect(files).toEqual([
      { filename: "design/x.svg", status: "renamed", previous_filename: "design/old.svg" },
      { filename: "README.md", status: "modified" },
    ])
    expect(gh.requests[0]).toEqual({
      method: "GET",
      path: `/repos/${FACTORY}/pulls/7/files`,
      query: "?per_page=2",
    })
  })

  test("getFileText reads contents at the sha, decodes base64 and says how many bytes", async () => {
    const text = '<svg xmlns="http://www.w3.org/2000/svg"><title>Café ☕</title></svg>\n'.repeat(5)
    gh.putFile("design/x.svg", SHA, text)
    const file = await rest().getFileText("design/x.svg", SHA)
    expect(file).toEqual({ text, bytes: Buffer.byteLength(text) })
    expect(gh.requests[0]).toEqual({
      method: "GET",
      path: `/repos/${FACTORY}/contents/design/x.svg`,
      query: `?ref=${SHA}`,
    })
  })

  test("a file that is not at that sha is null, and so is a 404 on the ref", async () => {
    gh.putFile("design/x.svg", SHA, "<svg/>")
    expect(await rest().getFileText("design/x.svg", "b".repeat(40))).toBeNull()
    expect(await rest().getFileText("design/y.svg", SHA)).toBeNull()
  })

  test("a file over a megabyte comes with no text (GitHub sends no content) and its size", async () => {
    gh.putFile("design/big.html", SHA, Buffer.alloc(1_200_000, 0x61))
    expect(await rest().getFileText("design/big.html", SHA)).toEqual({ text: "", bytes: 1_200_000 })
  })

  test("bytes that are not UTF-8 text are refused, not stored as garbage", async () => {
    gh.putFile("design/x.html", SHA, Buffer.from([0xff, 0xfe, 0x00, 0x41]))
    await expect(rest().getFileText("design/x.html", SHA)).rejects.toThrow(/UTF-8/)
  })

  test("a path is percent-encoded per segment: a name cannot add a segment or a query", async () => {
    await rest().getFileText("design/a b?x=1#.svg", SHA)
    expect(gh.requests[0]?.path).toBe(`/repos/${FACTORY}/contents/design/a%20b%3Fx%3D1%23.svg`)
    expect(gh.requests[0]?.query).toBe(`?ref=${SHA}`)
  })

  test("only GETs are sent, with the minted token, and a refusal is an error with the status and no token", async () => {
    gh.addPull(7, "x", 1)
    await rest().getPull(7)
    await rest().listPullFiles(7)
    await rest().getFileText("design/x.svg", SHA)
    expect(gh.requests.every((r) => r.method === "GET")).toBe(true)
    expect(minted).toBeGreaterThan(0)

    const error = await rest()
      .getPull(404)
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(DesignGitHubError)
    expect(error).toMatchObject({ status: 404 })
    expect(String((error as Error).message)).not.toContain(FAKE_TOKEN)
  })

  test("a token that cannot be minted is an error naming no secret, and no request is sent", async () => {
    const failing = restDesignGitHub(() => Promise.reject(new Error(`mint failed ${FAKE_TOKEN}`)), {
      fetch: gh.fetch,
    })
    const error = await failing.getPull(7).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).not.toContain(FAKE_TOKEN)
    expect(gh.requests).toEqual([])
  })

  test("a reply of the wrong shape is an error, not a half-trusted fact", async () => {
    const odd: typeof fetch = () =>
      Promise.resolve(new Response(JSON.stringify({ state: "open" }), { status: 200 }))
    await expect(restDesignGitHub(token, { fetch: odd }).getPull(7)).rejects.toThrow(
      DesignGitHubError,
    )
  })

  test("the repository is the factory's, and a request names no other", async () => {
    gh.addPull(7, "x", 1)
    await rest().getPull(7)
    expect(gh.requests.every((r) => r.path.startsWith(`/repos/${FACTORY}/`))).toBe(true)
  })
})

describe("the design read token is minted strict", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    resetTokenScopeMemo()
  })

  test.each(["", "none", "repository", "installation"])(
    "with FACTORY_TOKEN_FALLBACK=%j a refusal to narrow is a NarrowTokenError, never a wider token",
    async (setting) => {
      resetTokenScopeMemo()
      vi.stubEnv("FACTORY_TOKEN_FALLBACK", setting)
      const requests: (readonly string[] | null)[] = []
      let installationCalls = 0
      await expect(
        designReadToken({
          installationToken: async () => {
            installationCalls += 1
            return "FULL-INSTALLATION-TOKEN"
          },
          mint: async (permissions) => {
            requests.push(permissions)
            if (permissions !== null) throw new Error("422: cannot narrow")
            return "WIDE-REPOSITORY-TOKEN"
          },
        }),
      ).rejects.toBeInstanceOf(NarrowTokenError)
      // Only the repo-read scope's own rungs were asked for: never every permission the App holds.
      expect(requests.length).toBeGreaterThan(0)
      expect(requests).not.toContain(null)
      expect(installationCalls).toBe(0)
    },
  )

  test("a narrow token is taken, for the repo-read scope", async () => {
    const asked: (readonly string[] | null)[] = []
    const token = await designReadToken({
      mint: async (permissions) => {
        asked.push(permissions)
        return "ghs_narrow"
      },
    })
    expect(token).toBe("ghs_narrow")
    expect(asked[0]).toEqual(expect.arrayContaining(["contents:read", "pull_requests:read"]))
    expect(asked[0]?.some((permission) => permission.endsWith(":write"))).toBe(false)
  })

  test("the memory slot gets its GitHub from the strict mint and mints nothing itself", () => {
    const slot = readFileSync(join(import.meta.dirname, "../../agent/memory/hq.ts"), "utf8")
    expect(slot).toContain("designGitHubFromEnv")
    expect(slot).not.toContain("mintScopedToken")
  })
})
