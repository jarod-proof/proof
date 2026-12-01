// scripts/seed-intent.mjs against hq's real app on PGlite: the seed writes three goals, two specs and
// two designs through /v1 only (a founder's session cookie, a trusted Origin, no database), the
// agent's operations included (they record an agent whoever calls them), and a second run is a no-op.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  cookieHeaderFrom,
  DESIGNS,
  GOALS,
  isLoopback,
  PULL_REQUEST_NUMBER,
  type SeedResult,
  seedIntent,
  SPECS,
} from "../scripts/seed-intent.mjs"
import {
  designDetailSchema,
  designSummarySchema,
  designVersionDetailSchema,
  goalViewSchema,
  specDetailSchema,
} from "../web/src/api/schemas"
import { urlOf } from "../web/src/test/fake-hq"
import { createHqHarness } from "./app.test.helpers"

const BASE = "http://localhost:3100"
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "seed-intent.mjs")

type Harness = Awaited<ReturnType<typeof createHqHarness>>

const appFetch =
  (hq: Harness): typeof fetch =>
  async (input, init) =>
    hq.app.request(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      init,
    )

describe("seed-intent.mjs", () => {
  let hq: Harness
  let cookie: string
  let first: SeedResult
  let afterFirst: unknown[]

  const getJson = async (path: string): Promise<unknown> => {
    const res = await hq.app.request(`${BASE}${path}`, { headers: { cookie } })
    expect(res.status, path).toBe(200)
    return res.json()
  }
  const snapshot = async () => [
    await getJson("/v1/goals"),
    await getJson("/v1/designs"),
    await getJson("/v1/designs/onboarding-checklist"),
    await getJson("/v1/designs/onboarding-notes"),
    await getJson("/v1/specs/onboarding-checklist"),
    await getJson("/v1/specs/checkout-summary"),
    // hq's clock ticks in this harness: only its counts are the seed's to keep
    ((await getJson("/v1/factory/status")) as { intent: unknown; designs: unknown }).intent,
    ((await getJson("/v1/factory/status")) as { intent: unknown; designs: unknown }).designs,
  ]

  beforeAll(async () => {
    // a clock that ticks: goals and versions are told apart by when they were made
    let tick = 0
    hq = await createHqHarness({
      founderEmails: ["founder@example.com"],
      now: () => new Date(Date.parse("2026-11-17T09:00:00Z") + ++tick * 1000),
    })
    cookie = (await hq.signUp("founder@example.com")).cookie
    first = await seedIntent({ baseUrl: BASE, cookie, fetch: appFetch(hq) })
    afterFirst = await snapshot()
  })
  afterAll(async () => {
    await hq.close()
  })

  it("seeds the mock's three goals with its numbers: activation 38 to 50 now 41, checkout 93.5 to 96 now 94.2, billing 14 to 5 now 12", async () => {
    expect(first.built).toEqual([
      "goal:activation",
      "goal:checkout",
      "goal:billing",
      "spec:onboarding-checklist",
      "spec:checkout-summary",
      "design:onboarding-checklist",
      "design:onboarding-notes",
    ])
    expect(first.found).toEqual([])
    const { goals } = (await getJson("/v1/goals")) as { goals: unknown[] }
    const parsed = goals.map((g) => goalViewSchema.parse(g))
    expect(
      parsed.map((g) => [
        g.name,
        g.metric.baseline,
        g.metric.target,
        g.metric.current,
        g.progressPct,
      ]),
    ).toEqual([
      ["Onboarding activation", 38, 50, 41, 25],
      ["Fewer checkout drop-offs", 93.5, 96, 94.2, 28],
      ["Self-serve billing", 14, 5, 12, 22],
    ])
    expect(parsed.every((g) => g.state === "active" && g.metric.source === "founder")).toBe(true)
    expect(parsed.map((g) => g.specs.map((s) => s.slug))).toEqual([
      ["onboarding-checklist"],
      ["checkout-summary"],
      [],
    ])
    expect(GOALS).toHaveLength(3)
  })

  it("seeds the mock's two specs on the first two goals, readable, with their steps, none made into items, and the PostHog step reads 'Add an activation event'", async () => {
    const checklist = specDetailSchema.parse(await getJson("/v1/specs/onboarding-checklist"))
    expect(checklist).toMatchObject({
      readable: true,
      repo: "acme/web",
      version: 1,
      refinedByAgent: false,
      itemsCreated: 0,
      itemsPlanned: 5,
      refinement: null,
      removedLinks: [],
    })
    expect(checklist.goal.name).toBe("Onboarding activation")
    expect(checklist.steps.map((s) => [s.text, s.role])).toEqual([
      ["Finish the checklist design (v4)", "design agent"],
      ["Build the checklist component", "builder"],
      ["Add e2e tests for the three acceptance checks", "builder"],
      ["Add an activation event", "builder"],
      ["Check activation after 14 days", "verifier"],
    ])
    expect(checklist.steps.every((s) => s.item === null)).toBe(true)
    expect(checklist.fields?.checks.map((c) => c.method)).toEqual(["e2e", "e2e", "e2e", "metric"])
    expect(checklist.fields?.riskTier).toBe(2)
    // the fixture note, not the mock's sample note: auto-merge is not built
    expect(checklist.fields?.riskNote).toBe("Core journey. Merge stays a founder approval.")
    const checkout = specDetailSchema.parse(await getJson("/v1/specs/checkout-summary"))
    expect(checkout.goal.name).toBe("Fewer checkout drop-offs")
    expect(checkout.readable).toBe(true)
    expect(SPECS).toHaveLength(2)
  })

  it("seeds TWO designs: onboarding-checklist (svg, v1 to v3, five comments, four resolved and one waiting for the founder, the recorded open pull request on v3) and onboarding-notes (html, v1 with a file and v2 with content null)", async () => {
    const { designs } = (await getJson("/v1/designs")) as { designs: unknown[] }
    const summaries = designs.map((d) => designSummarySchema.parse(d))
    expect(summaries.map((d) => [d.slug, d.path, d.newestVersion, d.status.state])).toEqual([
      ["onboarding-checklist", "design/onboarding-checklist.svg", 3, "in_review"],
      ["onboarding-notes", "design/onboarding-notes.html", 2, "in_review"],
    ])
    expect(summaries[0]?.status.label).toBe("v3 in review · 1 open")
    expect(summaries[0]?.openComments).toBe(1)

    const checklist = designDetailSchema.parse(await getJson("/v1/designs/onboarding-checklist"))
    // a design's extension belongs to the design: the named departure from the mock's .html
    expect(checklist.extension).toBe("svg")
    expect(checklist.specSlug).toBe("onboarding-checklist")
    expect(checklist.versions.map((v) => v.number)).toEqual([1, 2, 3])
    expect(checklist.versions.map((v) => v.branch)).toEqual([
      "agent/design-onboarding-checklist-v1",
      "agent/design-onboarding-checklist-v2",
      "agent/design-onboarding-checklist-v3",
    ])
    expect(checklist.versions.every((v) => v.hasContent && v.sizeBytes > 0 && !v.moved)).toBe(true)
    expect(checklist.versions.map((v) => v.pullRequest)).toEqual([
      null,
      null,
      {
        number: PULL_REQUEST_NUMBER,
        url: `https://github.com/acme/web/pull/${PULL_REQUEST_NUMBER}`,
        state: "open",
        mergedAt: null,
        headSha: checklist.versions[2]?.headSha,
      },
    ])
    expect(checklist.versions.every((v) => v.accepted === null)).toBe(true)
    expect(checklist.comments).toHaveLength(5)
    expect(checklist.comments.map((c) => c.state)).toEqual([
      "resolved",
      "resolved",
      "waiting_for_you",
      "resolved",
      "resolved",
    ])
    // the mock's five anchors, snapped to the 5 percent grid, and its "Resolved in v3"
    expect(checklist.comments.map((c) => [c.anchor?.x, c.anchor?.y])).toEqual([
      [90, 10],
      [95, 20],
      [95, 70],
      [5, 95],
      [5, 45],
    ])
    expect(checklist.comments.map((c) => c.resolvedInVersion)).toEqual([3, 3, null, 3, 3])
    expect(checklist.comments.map((c) => c.body)).toEqual([
      "The title is too long. Can it fit on one line at this width?",
      "Progress should be a bar, not only text.",
      'Why do "Set autonomy level" and "Run your first fix" look like every other row?',
      "The button should say what happens next.",
      "Checkbox contrast is too low.",
    ])
    expect(checklist.counts).toEqual({ open: 1, resolved: 4 })
    expect(checklist.comments.every((c) => c.author === "person")).toBe(true)
    expect(checklist.comments.every((c) => c.anchor !== null)).toBe(true)
    expect(checklist.comments[2]?.replies.at(-1)).toMatchObject({
      author: "agent",
      asksFounder: true,
    })
    // every pin sits on the 5 percent grid the screen snaps to
    for (const c of checklist.comments) {
      expect((c.anchor?.x ?? 0) % 5).toBe(0)
      expect((c.anchor?.y ?? 0) % 5).toBe(0)
    }

    const notes = designDetailSchema.parse(await getJson("/v1/designs/onboarding-notes"))
    expect(notes.extension).toBe("html")
    expect(notes.specSlug).toBeNull()
    expect(notes.versions.map((v) => [v.number, v.hasContent, v.sizeBytes > 0])).toEqual([
      [1, true, true],
      [2, false, false],
    ])
    expect(notes.comments).toEqual([])
    expect(DESIGNS).toHaveLength(2)

    // the files: svg markup for the svg design, an html document for the html one, none for v2
    const svg = designVersionDetailSchema.parse(
      await getJson("/v1/designs/onboarding-checklist/versions/3"),
    )
    expect(svg.contentType).toBe("image/svg+xml")
    expect(svg.content).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
    expect(svg.content).toContain("<title>Onboarding checklist</title>")
    const html = designVersionDetailSchema.parse(
      await getJson("/v1/designs/onboarding-notes/versions/1"),
    )
    expect(html.contentType).toBe("text/html")
    expect(html.content).toContain("<html>")
    const bare = designVersionDetailSchema.parse(
      await getJson("/v1/designs/onboarding-notes/versions/2"),
    )
    expect(bare).toMatchObject({ content: null, hasContent: false, sizeBytes: 0 })
    // the baseline rules scan design files as text: none may hold what its no-eval, no-innerhtml and
    // no-document-write rules forbid
    for (const content of [svg.content, html.content]) {
      expect(content).not.toMatch(/eval\(|innerHTML\s*=|document\.write\(/)
    }
  })

  it("writes through /v1 only, and the agent's replies and versions are recorded as the agent although a founder session sent them", async () => {
    const calls = first.touched
    expect(calls.length).toBeGreaterThan(20)
    expect(calls.every((c) => /^(GET|POST) \/v1\//.test(c))).toBe(true)
    expect(calls).toContain("POST /v1/goals")
    expect(calls.some((c) => /^POST \/v1\/designs\/[^/]+\/versions$/.test(c))).toBe(true)
    expect(calls.some((c) => /^POST \/v1\/design-comments\/[^/]+\/replies$/.test(c))).toBe(true)
    expect(calls).toContain("POST /v1/design-pull-requests")
    // never accepts, never creates items, never asks for a refinement: those are the founder's to do on screen
    expect(calls.some((c) => c.endsWith("/accept"))).toBe(false)
    expect(calls.some((c) => c.endsWith("/items"))).toBe(false)
    expect(calls.some((c) => c.endsWith("/refinements"))).toBe(false)
    expect(calls.some((c) => c.includes("/resolution"))).toBe(false)
    const checklist = designDetailSchema.parse(await getJson("/v1/designs/onboarding-checklist"))
    const replies = checklist.comments.flatMap((c) => c.replies)
    expect(replies.length).toBeGreaterThanOrEqual(5)
    expect(replies.every((r) => r.author === "agent")).toBe(true)
    // nothing was made into a work item, and nothing was started
    const status = (await getJson("/v1/factory/status")) as {
      intent: { activeGoals: number; specsAwaitingItems: number }
      designs: { waitingForYou: number }
    }
    expect(status.intent).toMatchObject({ activeGoals: 3, specsAwaitingItems: 2 })
    expect(status.designs).toEqual({ waitingForYou: 2 })
    const board = (await getJson("/v1/work/board")) as { columns: { count: number }[] }
    expect(board.columns.every((c) => c.count === 0)).toBe(true)
  })

  it("a second run finds all seven parts, sends only reads and changes nothing", async () => {
    const second = await seedIntent({ baseUrl: BASE, cookie, fetch: appFetch(hq) })
    expect(second.built).toEqual([])
    expect(second.found).toEqual(first.built)
    expect(second.touched.every((call) => call.startsWith("GET "))).toBe(true)
    expect(await snapshot()).toEqual(afterFirst)
  })

  it("a refusal stops the seed with the status and hq's message", async () => {
    await expect(seedIntent({ baseUrl: BASE, cookie: "", fetch: appFetch(hq) })).rejects.toThrow(
      /GET \/v1\/goals answered 401/,
    )
  })

  it("refuses a base url that is not this machine unless --allow-remote is passed, and writes nothing", async () => {
    const calls: string[] = []
    const spy: typeof fetch = async (input) => {
      calls.push(urlOf(input))
      return new Response(JSON.stringify({ goals: [], designs: [] }))
    }
    for (const remote of [
      "https://hq.example.com",
      "https://hq.acme.dev/app",
      "http://192.168.1.20:3100",
      "https://notlocalhost.com",
      "http://localhost.evil.com",
    ]) {
      await expect(
        seedIntent({ baseUrl: remote, cookie: "a=b", fetch: spy }),
        remote,
      ).rejects.toThrow(/--allow-remote/)
    }
    expect(calls).toEqual([])
    for (const local of [
      "http://localhost:3100",
      "https://v13-web-client.app.proof.localhost",
      "http://127.0.0.1:3100",
      "http://[::1]:3100",
    ]) {
      expect(isLoopback(local), local).toBe(true)
    }
    expect(isLoopback("https://hq.example.com")).toBe(false)
    expect(cookieHeaderFrom("Cookie: a=b\n")).toBe("a=b")
  })

  it("the command line passes --allow-remote through and the usage line names it", () => {
    const text = readFileSync(SCRIPT, "utf8")
    expect(text).toContain('args.includes("--allow-remote")')
    expect(text).toContain("node scripts/seed-intent.mjs <baseUrl> <cookieFile>")
    expect(text).toContain("[--allow-remote]")
  })
})
