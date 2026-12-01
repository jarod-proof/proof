import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { restDesignGitHub } from "#lib/design/github.js"
import { recordDesignDraft } from "#lib/design/record.js"
import { createHqClient } from "#lib/hq/client.js"
import { createHqFixture, HQ_BASE_URL, type HqFixture } from "../hq/hq-fixture.js"
import {
  createFakeGitHub,
  FACTORY,
  FAKE_TOKEN,
  type FakeGitHub,
  type FakePull,
} from "./support/fake-github.js"

/**
 * `recordDesignDraft` against hq itself (its registry, its auth, the agent's unchanged key scope)
 * and a fake GitHub that is as strict as the three REST reads. The model supplies a pull request
 * number and a summary; everything else is read from GitHub at the head, and what the code
 * refuses leaves hq with no version.
 */
let hq: HqFixture

beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)

afterAll(async () => {
  await hq.close()
})

const BOT = "acme-factory[bot]"
const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><title>Checklist</title></svg>'

interface Version {
  number: number
  branch: string
  headSha: string
  summary: string
  hasContent: boolean
  sizeBytes: number
  moved: boolean
  pullRequest: { number: number; state: string; headSha: string | null } | null
}
const asJson = (reply: { body: unknown }) => reply.body as Record<string, unknown>

let seq = 0

interface Scene {
  designId: string
  slug: string
  path: string
  pr: number
  gh: FakeGitHub
  hqCalls: { method: string; path: string; body: Record<string, unknown> | undefined }[]
  record: (over?: Record<string, unknown>) => ReturnType<typeof recordDesignDraft>
  versions: () => Promise<Version[]>
  content: (n: number) => Promise<string | null>
}

/** A design in hq and a pull request for its first version on the fake GitHub. */
async function scene(
  o: {
    extension?: "svg" | "html" | "md"
    content?: string | Buffer
    pull?: Partial<FakePull>
    version?: number
    repo?: string
    hqFetch?: (input: string, init?: RequestInit) => Promise<Response> | null
  } = {},
): Promise<Scene> {
  seq += 1
  const slug = `d${seq}`
  const extension = o.extension ?? "svg"
  const path = `design/${slug}.${extension}`
  const made = await hq.asFounder("POST", "/v1/designs", {
    name: `Design ${seq}`,
    slug,
    extension,
    repo: o.repo ?? FACTORY,
  })
  expect(made.status, JSON.stringify(made.body)).toBe(200)
  const designId = asJson(made).designId as string

  const gh = createFakeGitHub()
  const pr = 100 + seq
  gh.addPull(pr, slug, o.version ?? 1, {
    headSha: SHA_A,
    files: [{ filename: path, status: "added" }],
    ...o.pull,
  })
  gh.putFile(path, SHA_A, o.content ?? SVG)

  const hqCalls: Scene["hqCalls"] = []
  const spy: typeof fetch = async (input, init) => {
    hqCalls.push({
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    })
    return (await o.hqFetch?.(String(input), init)) ?? hq.fetch(input, init)
  }
  const client = createHqClient({ baseUrl: HQ_BASE_URL, apiKey: hq.apiKey, fetch: spy })
  const github = restDesignGitHub(() => Promise.resolve(FAKE_TOKEN), { fetch: gh.fetch })

  return {
    designId,
    slug,
    path,
    pr,
    gh,
    hqCalls,
    record: (over = {}) =>
      recordDesignDraft({
        hq: client,
        github,
        botLogin: BOT,
        designId,
        pullNumber: pr,
        summary: "First draft",
        ...over,
      } as never),
    versions: async () =>
      (asJson(await hq.asAgent("GET", `/v1/designs/${designId}`)).versions ?? []) as Version[],
    content: async (n) =>
      asJson(await hq.asAgent("GET", `/v1/designs/${designId}/versions/${n}`)).content as
        | string
        | null,
  }
}

describe("a draft that checks out", () => {
  test("records a version from the pull request's own branch, head and bytes, whatever the model passed", async () => {
    const s = await scene()
    // A model that lies about everything the code reads from GitHub: all of it is ignored.
    const result = await s.record({
      slug: "evil",
      extension: "html",
      branch: "agent/design-evil-v9",
      headSha: "f".repeat(40),
      content: "<script>alert(1)</script>",
      files: ["design/evil.html"],
      repository: "mallory/widgets",
      author: "person",
    })
    expect(result).toEqual({ ok: true, versionNumber: 1 })

    const [version] = await s.versions()
    expect(version).toMatchObject({
      number: 1,
      branch: `agent/design-${s.slug}-v1`,
      headSha: SHA_A,
      summary: "First draft",
      hasContent: true,
      sizeBytes: Buffer.byteLength(SVG),
      moved: false,
      pullRequest: { number: s.pr, state: "open", headSha: SHA_A },
    })
    expect(await s.content(1)).toBe(SVG)
    // GitHub was only read.
    expect(s.gh.requests.every((r) => r.method === "GET")).toBe(true)
  })

  test("the App's own pull request records, and so does a MEMBER's own", async () => {
    const own = await scene()
    expect(await own.record()).toMatchObject({ ok: true })
    const person = await scene({
      pull: { authorLogin: "jarod", authorType: "User", authorAssociation: "MEMBER" },
    })
    expect(await person.record()).toMatchObject({ ok: true })
  })

  test("it sends hq exactly these calls: the version with the configured branchPrefix, then the pull request", async () => {
    const s = await scene()
    await s.record()
    const writes = s.hqCalls.filter((c) => c.method === "POST")
    expect(writes.map((c) => c.path)).toEqual([
      `/v1/designs/${s.designId}/versions`,
      "/v1/design-pull-requests",
    ])
    // The prefix is always sent, so hq refuses any branch that does not carry it.
    expect(writes[0]?.body).toEqual({
      branch: `agent/design-${s.slug}-v1`,
      headSha: SHA_A,
      summary: "First draft",
      content: SVG,
      branchPrefix: "agent/",
    })
    // No person is named in either call: the agent records as the agent.
    expect(writes[1]?.body).toEqual({
      branch: `agent/design-${s.slug}-v1`,
      number: s.pr,
      state: "open",
      headSha: SHA_A,
    })
  })

  test("the configured prefix, not agent/, is what hq is given", async () => {
    const s = await scene()
    s.gh.pulls.get(s.pr)!.headRef = `factory/design-${s.slug}-v1`
    // hq has no prefix of its own: it refuses the branch only because it is told the prefix.
    const result = await s.record({ prefix: "agent/" })
    expect(result).toMatchObject({ ok: false })
    const result2 = await s.record({ prefix: "factory/" })
    const sent = s.hqCalls.find((c) => c.path.endsWith("/versions"))
    expect(result2).toMatchObject({ ok: true })
    expect(sent?.body?.branchPrefix).toBe("factory/")
  })

  test("slug and extension come from getDesign: a design already in_review, which list_design_requests no longer lists, is re-recorded at a pushed new head (moved clears) and Accept is possible again", async () => {
    const s = await scene()
    expect(await s.record()).toEqual({ ok: true, versionNumber: 1 })
    const listed = async () =>
      (
        asJson(await hq.asAgent("GET", "/v1/design-requests")).designs as { designId: string }[]
      ).map((d) => d.designId)
    // In review now: the agent's drafting list no longer holds it.
    expect(await listed()).not.toContain(s.designId)

    // The agent pushes again; the pull request event reaches hq: the version reads moved.
    const pushed = '<svg xmlns="http://www.w3.org/2000/svg"><title>Second</title></svg>'
    s.gh.push(s.pr, SHA_B, s.path, pushed)
    await hq.client.recordDesignPullRequest({
      branch: `agent/design-${s.slug}-v1`,
      number: s.pr,
      state: "open",
      headSha: SHA_B,
    })
    expect((await s.versions())[0]).toMatchObject({ moved: true, headSha: SHA_A })
    expect(await listed()).not.toContain(s.designId)

    // Recorded again, from the design's id alone: the same number, the new head, moved cleared.
    expect(await s.record({ summary: "Second push" })).toEqual({ ok: true, versionNumber: 1 })
    expect((await s.versions())[0]).toMatchObject({
      number: 1,
      headSha: SHA_B,
      summary: "Second push",
      moved: false,
    })
    expect(await s.content(1)).toBe(pushed)
    const accepted = await hq.asFounder("POST", `/v1/designs/${s.designId}/accept`, {
      designId: s.designId,
      versionNumber: 1,
      headSha: SHA_B,
    })
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
  })

  test("the same pull request again returns the same number; a pushed new head, re-recorded, replaces the head", async () => {
    const s = await scene()
    const first = await s.record()
    const again = await s.record()
    expect(again).toEqual(first)
    expect(await s.versions()).toHaveLength(1)

    s.gh.push(s.pr, SHA_B, s.path, '<svg xmlns="http://www.w3.org/2000/svg"/>')
    expect(await s.record()).toEqual({ ok: true, versionNumber: 1 })
    const versions = await s.versions()
    expect(versions).toHaveLength(1)
    expect(versions[0]?.headSha).toBe(SHA_B)
  })
})

describe("what is refused records nothing, and says why", () => {
  const nothing = async (s: Scene) => expect(await s.versions()).toEqual([])
  const reasonOf = (result: { ok: boolean; reason?: string }) => {
    expect(result.ok).toBe(false)
    expect(typeof result.reason).toBe("string")
    expect((result.reason ?? "").length).toBeGreaterThan(0)
    return result.reason ?? ""
  }

  test("an unknown designId is ok false and GitHub is never called", async () => {
    const s = await scene()
    const result = await s.record({ designId: "11111111-1111-1111-1111-111111111111" })
    reasonOf(result as never)
    expect(s.gh.requests).toEqual([])
    await nothing(s)
  })

  test("a design of another repository than the factory's is refused before GitHub is read", async () => {
    const s = await scene({ repo: "someone/else" })
    reasonOf((await s.record()) as never)
    expect(s.gh.requests).toEqual([])
    await nothing(s)
  })

  test("a pull request number or summary that is not one is refused before GitHub is read", async () => {
    const s = await scene()
    for (const pullNumber of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      reasonOf((await s.record({ pullNumber })) as never)
    }
    for (const summary of ["", "   ", "x".repeat(2001)]) {
      reasonOf((await s.record({ summary })) as never)
    }
    expect(s.gh.requests).toEqual([])
    await nothing(s)
  })

  test.each([
    [
      "a second changed file",
      (path: string) => ({
        files: [
          { filename: path, status: "added" },
          { filename: "README.md", status: "modified" },
        ],
      }),
    ],
    [
      "a second changed file that the list of two does not show (changed_files says three)",
      (path: string) => ({
        files: [{ filename: path, status: "added" }],
        changedFiles: 3,
      }),
    ],
    [
      "two files in the list while changed_files says one",
      (path: string) => ({
        files: [
          { filename: path, status: "added" },
          { filename: "README.md", status: "added" },
        ],
        changedFiles: 1,
      }),
    ],
    [
      "a renamed file",
      (path: string) => ({
        files: [{ filename: path, status: "renamed", previous_filename: "design/old.svg" }],
      }),
    ],
    ["another slug's file", () => ({ files: [{ filename: "design/other.svg", status: "added" }] })],
    [
      "a file in a subdirectory",
      (path: string) => ({
        files: [{ filename: path.replace("design/", "design/sub/"), status: "added" }],
      }),
    ],
    [
      "the right slug with the wrong extension for this design",
      (path: string) => ({
        files: [{ filename: path.replace(/\.svg$/, ".html"), status: "added" }],
      }),
    ],
    ["a deleted file", (path: string) => ({ files: [{ filename: path, status: "removed" }] })],
    ["no files at all", () => ({ files: [], changedFiles: 0 })],
  ])("%s", async (_name, make) => {
    const s = await scene()
    Object.assign(s.gh.pulls.get(s.pr) as FakePull, make(s.path))
    const reason = reasonOf((await s.record()) as never)
    expect(reason).toMatch(/file/i)
    // The file's bytes were never read for a pull request that failed the file check.
    expect(s.gh.requests.some((r) => r.path.includes("/contents/"))).toBe(false)
    await nothing(s)
  })

  test("a file that is not there at the head is refused", async () => {
    const s = await scene()
    s.gh.pulls.get(s.pr)!.headSha = SHA_B // no bytes were put at SHA_B
    reasonOf((await s.record()) as never)
    await nothing(s)
  })

  test("a file that is not UTF-8 text is refused", async () => {
    const s = await scene({ content: Buffer.from([0xff, 0xfe, 0x41]) })
    reasonOf((await s.record()) as never)
    await nothing(s)
  })

  test.each([
    ["a fork's pull request whose ref reads agent/design-x-v1", { headRepo: "mallory/widgets" }],
    ["a pull request whose head repository was deleted", { headRepo: null }],
    [
      "a stranger's (NONE)",
      { authorLogin: "mallory", authorType: "User", authorAssociation: "NONE" },
    ],
    [
      "a contributor's",
      { authorLogin: "mallory", authorType: "User", authorAssociation: "CONTRIBUTOR" },
    ],
    ["another bot's", { authorLogin: "dependabot[bot]", authorType: "Bot" }],
    ["a persona's: the mention name is not the App's login", { authorLogin: "foreman[bot]" }],
    ["a closed one", { state: "closed" }],
    ["one for another design", { headRef: "agent/design-other-v1" }],
    ["one outside the prefix", { headRef: "factory/design-d0-v1" }],
    ["one whose ref is not a design ref at all", { headRef: "agent/bug-y" }],
  ] as [string, Partial<FakePull>][])("%s records nothing", async (_name, pull) => {
    const s = await scene({ pull })
    const result = await s.record()
    reasonOf(result as never)
    // Refused on the pull request alone: its files and bytes were not even asked for.
    expect(s.gh.requests.filter((r) => r.path !== `/repos/${FACTORY}/pulls/${s.pr}`)).toEqual([])
    expect(s.hqCalls.filter((c) => c.method === "POST")).toEqual([])
    await nothing(s)
  })

  test("a head that moves between the checks records nothing", async () => {
    const s = await scene()
    s.gh.state.onPullRead = (_n, count, pull) => {
      if (count === 2) pull.headSha = SHA_B
    }
    const reason = reasonOf((await s.record()) as never)
    expect(reason).toMatch(/moved|changed/i)
    expect(s.hqCalls.filter((c) => c.method === "POST")).toEqual([])
    await nothing(s)
  })

  test("a pull request GitHub does not know is ok false and nothing throws", async () => {
    const s = await scene()
    s.gh.pulls.delete(s.pr) // 404 from GitHub
    reasonOf((await s.record()) as never)
    await nothing(s)
  })

  test("hq down is ok false and nothing throws; so is a wrong version number", async () => {
    const down = await scene({ hqFetch: () => Promise.reject(new Error("connect ECONNREFUSED")) })
    reasonOf((await down.record()) as never)
    expect(down.gh.requests).toEqual([])

    // The branch says v3 and hq expects v1: hq's own refusal is the reason.
    const wrong = await scene({ version: 3 })
    const reason = reasonOf((await wrong.record()) as never)
    expect(reason.toLowerCase()).not.toContain("unreachable")
    await nothing(wrong)
  })

  test("hq failing on the version write is ok false, and the pull request is not recorded", async () => {
    const s = await scene({
      hqFetch: (input) =>
        input.endsWith("/versions")
          ? Promise.resolve(
              new Response('{"error":{"code":"INTERNAL","message":"boom"}}', { status: 500 }),
            )
          : null,
    })
    reasonOf((await s.record()) as never)
    expect(s.hqCalls.some((c) => c.path === "/v1/design-pull-requests")).toBe(false)
    await nothing(s)
  })
})

describe("the content sent with a version", () => {
  const stored = async (text: string) => {
    const s = await scene({ content: text })
    expect(await s.record()).toEqual({ ok: true, versionNumber: 1 })
    return { s, version: (await s.versions())[0] as Version }
  }

  test("a 200 001 byte file records the version with no content", async () => {
    const { s, version } = await stored(`<svg>${"a".repeat(200_001 - 11)}</svg>`)
    expect(version).toMatchObject({ hasContent: false, sizeBytes: 0 })
    expect(await s.content(1)).toBeNull()
    expect(s.hqCalls.find((c) => c.path.endsWith("/versions"))?.body?.content).toBeNull()
  })

  test("the cap is in bytes: 66 667 three-byte characters are 200 001 bytes (no content), 66 666 are stored", async () => {
    const over = await stored("€".repeat(66_667))
    expect(over.version.hasContent).toBe(false)
    const under = await stored("€".repeat(66_666))
    expect(under.version).toMatchObject({ hasContent: true, sizeBytes: 199_998 })
    expect(await under.s.content(1)).toBe("€".repeat(66_666))
  })

  test("a file of exactly 200 000 bytes is stored whole", async () => {
    const text = `<svg>${"a".repeat(200_000 - 11)}</svg>`
    const { s, version } = await stored(text)
    expect(version).toMatchObject({ hasContent: true, sizeBytes: 200_000 })
    expect(await s.content(1)).toBe(text)
  })

  test("a file under the cap whose JSON form is over about 900 KB is sent as content null, and the record still succeeds", async () => {
    // 160 000 control characters are 160 000 bytes but 960 000 bytes as JSON (\u0001 is six).
    const text = "\u0001".repeat(160_000)
    const { s, version } = await stored(text)
    expect(version.hasContent).toBe(false)
    expect(s.hqCalls.find((c) => c.path.endsWith("/versions"))?.body?.content).toBeNull()
  })

  test("a file with a NUL byte records the version with no content (hq refuses a NUL)", async () => {
    const { version } = await stored("<svg>\u0000</svg>")
    expect(version.hasContent).toBe(false)
  })

  test("a file over a megabyte, which GitHub sends with no content, records the version with none", async () => {
    const s = await scene({ content: Buffer.alloc(1_200_000, 0x61) })
    expect(await s.record()).toEqual({ ok: true, versionNumber: 1 })
    expect((await s.versions())[0]?.hasContent).toBe(false)
  })

  test.each([
    ["no content at all for a small file (GitHub sent the size only)", { text: "", bytes: 5_000 }],
    ["text shorter than the size GitHub reported", { text: "<svg/>", bytes: 100 }],
    ["text longer than the size GitHub reported", { text: "<svg/>", bytes: 2 }],
  ])("a snapshot is never stored when the text is not the file: %s", async (_name, file) => {
    const s = await scene()
    const real = restDesignGitHub(() => Promise.resolve(FAKE_TOKEN), { fetch: s.gh.fetch })
    const github = { ...real, getFileText: async () => file }
    expect(await s.record({ github })).toEqual({ ok: true, versionNumber: 1 })
    expect(s.hqCalls.find((c) => c.path.endsWith("/versions"))?.body?.content).toBeNull()
    expect((await s.versions())[0]).toMatchObject({ hasContent: false, sizeBytes: 0 })
    expect(await s.content(1)).toBeNull()
  })

  test("an empty file whose size is 0 is stored as the empty string, not dropped", async () => {
    const s = await scene()
    const real = restDesignGitHub(() => Promise.resolve(FAKE_TOKEN), { fetch: s.gh.fetch })
    const github = { ...real, getFileText: async () => ({ text: "", bytes: 0 }) }
    expect(await s.record({ github })).toEqual({ ok: true, versionNumber: 1 })
    expect(s.hqCalls.find((c) => c.path.endsWith("/versions"))?.body?.content).toBe("")
  })

  test("the file is stored exactly as read: no trim, no normalisation", async () => {
    const text = '  \n<svg xmlns="http://www.w3.org/2000/svg">\r\n<title>é</title></svg>\n\n  '
    const { s } = await stored(text)
    expect(await s.content(1)).toBe(text)
  })
})

describe("after the version is recorded the pull request's head is read again", () => {
  test("a head that moved right after recording is recorded as the pull request's head, so the version reads moved and cannot be accepted", async () => {
    const s = await scene()
    s.gh.state.onPullRead = (_n, count, pull) => {
      // 1: the trust check, 2: after the file read, 3: after hq has the version.
      if (count === 3) pull.headSha = SHA_B
    }
    const result = await s.record()
    expect(result.ok).toBe(false)
    expect((result as { reason: string }).reason).toMatch(/moved/i)

    const [version] = await s.versions()
    expect(version).toMatchObject({
      headSha: SHA_A,
      moved: true,
      pullRequest: { number: s.pr, state: "open", headSha: SHA_B },
    })
    const accept = await hq.asFounder("POST", `/v1/designs/${s.designId}/accept`, {
      designId: s.designId,
      versionNumber: 1,
      headSha: SHA_A,
    })
    expect(accept.status).toBe(409)
    // Recorded again at the new head, it is acceptable.
    s.gh.state.onPullRead = undefined
    s.gh.putFile(s.path, SHA_B, SVG)
    expect(await s.record()).toEqual({ ok: true, versionNumber: 1 })
    expect((await s.versions())[0]).toMatchObject({ headSha: SHA_B, moved: false })
  })

  test("the pull request is read three times for a draft that stays put, never fewer", async () => {
    const s = await scene()
    await s.record()
    const reads = s.gh.requests.filter((r) => r.path === `/repos/${FACTORY}/pulls/${s.pr}`)
    expect(reads).toHaveLength(3)
  })

  test("a pull request that is closed by then is not recorded as open", async () => {
    const s = await scene()
    s.gh.state.onPullRead = (_n, count, pull) => {
      if (count === 3) pull.state = "closed"
    }
    const result = await s.record()
    expect(result.ok).toBe(false)
    expect(
      s.hqCalls.some((c) => c.path === "/v1/design-pull-requests" && c.body?.state === "open"),
    ).toBe(false)
  })
})

describe("the agent's key", () => {
  test("can reply and record but not accept", async () => {
    const s = await scene()
    expect(await s.record()).toMatchObject({ ok: true })
    const commented = await hq.asFounder("POST", `/v1/designs/${s.designId}/comments`, {
      designId: s.designId,
      body: "Make the heading larger",
    })
    expect(commented.status, JSON.stringify(commented.body)).toBe(200)
    const commentId = asJson(commented).commentId as string

    const reply = await hq.client.replyDesignComment({
      commentId,
      body: "Done in v1",
      inVersion: 1,
      resolves: true,
    })
    expect(reply.state).toBe("resolved")
    const detail = asJson(await hq.asAgent("GET", `/v1/designs/${s.designId}`))
    const comment = (detail.comments as { replies: { author: string }[] }[])[0]
    // Whoever calls it, the reply is the agent's.
    expect(comment?.replies.map((r) => r.author)).toEqual(["agent"])

    const accept = await hq.asAgent("POST", `/v1/designs/${s.designId}/accept`, {
      designId: s.designId,
      versionNumber: 1,
      headSha: SHA_A,
    })
    expect(accept.status).toBe(403)
    expect((await s.versions())[0]?.pullRequest?.state).toBe("open")
  })
})
