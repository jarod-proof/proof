// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"

import { createFakeHq, fakeViolations } from "../test/fake-hq"
import {
  commentFixture,
  DESIGN_IDS,
  DESIGN_SHAS,
  designFixture,
  designsFixture,
  designVersionFixture,
  goalFixture,
  INTENT_IDS,
  specFixture,
  specsFixture,
} from "../test/fixtures"
import { createHqClient } from "./client"
import { HqError } from "./errors"
import { hqKeys } from "./query-keys"
import {
  type DesignDetail,
  designDetailSchema,
  designSummarySchema,
  designVersionDetailSchema,
  goalViewSchema,
  specDetailSchema,
  type SpecDetail,
} from "./schemas"

const failure = async (promise: Promise<unknown>): Promise<HqError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(HqError)
  return error as HqError
}

const jsonReply =
  (body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })

describe("the intent and design methods of the hq client", () => {
  it("the reads send one GET each and parse hq's shapes: goals (with a state), a spec by slug, the designs, a design by slug and a version with its file", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    const goals = await client.listGoals()
    const active = await client.listGoals({ state: "active" })
    const spec = await client.getSpec("onboarding-checklist")
    const designs = await client.listDesigns()
    const design = await client.getDesign("onboarding-checklist")
    const version = await client.getDesignVersion("onboarding-checklist", 3)
    expect(hq.sent.map((s) => [s.method, s.path, s.search])).toEqual([
      ["GET", "/v1/goals", ""],
      ["GET", "/v1/goals", "?state=active"],
      ["GET", "/v1/specs/onboarding-checklist", ""],
      ["GET", "/v1/designs", ""],
      ["GET", "/v1/designs/onboarding-checklist", ""],
      ["GET", "/v1/designs/onboarding-checklist/versions/3", ""],
    ])
    expect(hq.sent.every((s) => s.body === undefined && s.credentials === "same-origin")).toBe(true)
    expect(goals.goals).toHaveLength(3)
    expect(active.goals).toHaveLength(3)
    for (const goal of goals.goals) expect(goalViewSchema.safeParse(goal).success).toBe(true)
    expect(goals.goals[0]).toEqual(goalFixture())
    expect(specDetailSchema.safeParse(spec).success).toBe(true)
    expect(spec).toEqual(specFixture())
    expect(designs.designs.map((d) => d.slug)).toEqual(["onboarding-checklist", "onboarding-notes"])
    for (const summary of designs.designs) {
      expect(designSummarySchema.safeParse(summary).success).toBe(true)
    }
    expect(designDetailSchema.safeParse(design).success).toBe(true)
    expect(design).toEqual(designFixture())
    expect(designVersionDetailSchema.safeParse(version).success).toBe(true)
    expect(version).toEqual(designVersionFixture())
  })

  it("getSpec sends GET /v1/specs/<slug> and parses readable false and true", async () => {
    const [checklist, checkout] = specsFixture()
    const unreadable = {
      ...(checkout as SpecDetail),
      readable: false,
      fields: null,
      steps: [],
      removedLinks: [],
      itemsCreated: 0,
      itemsPlanned: 0,
    }
    const hq = createFakeHq({ specs: [checklist as SpecDetail, unreadable] })
    const client = createHqClient({ fetch: hq.fetch })
    const readable = await client.getSpec("onboarding-checklist")
    expect(readable.readable).toBe(true)
    expect(readable.fields?.steps).toHaveLength(5)
    const legacy = await client.getSpec("checkout-summary")
    expect(legacy).toMatchObject({ readable: false, fields: null, steps: [] })
    expect(hq.sent.map((s) => s.path)).toEqual([
      "/v1/specs/onboarding-checklist",
      "/v1/specs/checkout-summary",
    ])
    // a spec reference is one path segment, whatever it holds
    const odd = await failure(client.getSpec("a/b"))
    expect(odd.kind).toBe("not-found")
    expect(hq.sent.at(-1)?.path).toBe("/v1/specs/a%2Fb")
  })

  it("the client has no getGoal, updateGoal or editSpec, and none for the agent's operations", () => {
    const client = createHqClient({ fetch: createFakeHq().fetch }) as unknown as Record<
      string,
      unknown
    >
    for (const name of [
      "getGoal",
      "updateGoal",
      "editSpec",
      "listSpecRefinements",
      "proposeSpecRefinement",
      "listDesignRequests",
      "recordDesignVersion",
      "replyDesignComment",
      "recordDesignPullRequest",
    ]) {
      expect(client[name], name).toBeUndefined()
    }
    for (const name of [
      "listGoals",
      "getSpec",
      "createGoal",
      "setGoalValue",
      "createSpec",
      "requestSpecRefinement",
      "createItemsFromSpec",
      "listDesigns",
      "getDesign",
      "getDesignVersion",
      "requestDesign",
      "commentOnDesign",
      "resolveDesignComment",
      "acceptDesignVersion",
    ]) {
      expect(typeof client[name], name).toBe("function")
    }
  })

  it("each founder method sends exactly one POST with a JSON body and the pinned path (createItemsFromSpec to /v1/specs/<id>/items, acceptDesignVersion to /v1/designs/<id>/accept with headSha)", async () => {
    const hq = createFakeHq()
    const fetchSpy = vi.fn(hq.fetch)
    const client = createHqClient({ fetch: fetchSpy as typeof fetch })

    const goal = await client.createGoal({
      name: "Fewer support tickets",
      metric: {
        source: "founder",
        label: "Tickets a week",
        unit: "tickets",
        baseline: 20,
        target: 8,
      },
      currentValue: 18,
    })
    await client.setGoalValue({ goalId: goal.goalId, value: 16, note: "after the fix" })
    const spec = await client.createSpec({
      goalId: goal.goalId,
      slug: "ticket-triage",
      title: "Ticket triage",
      repo: "acme/web",
      fields: specFixture().fields as NonNullable<ReturnType<typeof specFixture>["fields"]>,
    })
    await client.requestSpecRefinement({ specId: spec.specId, instructions: "Tighten the checks." })
    await client.createItemsFromSpec(spec.specId)
    const design = await client.requestDesign({
      name: "Ticket list",
      slug: "ticket-list",
      extension: "svg",
      repo: "acme/web",
      brief: "A list.",
    })
    await client.commentOnDesign({
      designId: DESIGN_IDS.checklist,
      body: "Wider.",
      anchor: { x: 10, y: 20 },
      versionNumber: 3,
    })
    await client.resolveDesignComment({ commentId: DESIGN_IDS.comments[2], resolved: true })
    await client.acceptDesignVersion({
      designId: DESIGN_IDS.checklist,
      versionNumber: 3,
      headSha: DESIGN_SHAS.checklist.v3,
    })

    const posts = hq.sent.filter((s) => s.method === "POST")
    expect(posts.map((s) => [s.path, s.body])).toEqual([
      [
        "/v1/goals",
        {
          name: "Fewer support tickets",
          metric: {
            source: "founder",
            label: "Tickets a week",
            unit: "tickets",
            baseline: 20,
            target: 8,
          },
          currentValue: 18,
        },
      ],
      [`/v1/goals/${goal.goalId}/values`, { value: 16, note: "after the fix" }],
      [
        "/v1/specs",
        {
          goalId: goal.goalId,
          slug: "ticket-triage",
          title: "Ticket triage",
          repo: "acme/web",
          fields: specFixture().fields,
        },
      ],
      [`/v1/specs/${spec.specId}/refinements`, { instructions: "Tighten the checks." }],
      [`/v1/specs/${spec.specId}/items`, {}],
      [
        "/v1/designs",
        {
          name: "Ticket list",
          slug: "ticket-list",
          extension: "svg",
          repo: "acme/web",
          brief: "A list.",
        },
      ],
      [
        `/v1/designs/${DESIGN_IDS.checklist}/comments`,
        { body: "Wider.", anchor: { x: 10, y: 20 }, versionNumber: 3 },
      ],
      [`/v1/design-comments/${DESIGN_IDS.comments[2]}/resolution`, { resolved: true }],
      [
        `/v1/designs/${DESIGN_IDS.checklist}/accept`,
        { versionNumber: 3, headSha: DESIGN_SHAS.checklist.v3 },
      ],
    ])
    expect(design.designId).toMatch(/^[0-9a-f-]{36}$/)
    // one call to fetch per method, JSON, same-origin, and the client never sets an Origin
    expect(fetchSpy).toHaveBeenCalledTimes(9)
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init?.method).toBe("POST")
      expect(init?.credentials).toBe("same-origin")
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json")
      expect(new Headers(init?.headers).has("origin")).toBe(false)
    }
  })

  it("a founder's reply in a thread is comment_on_design with replyToCommentId, never reply_design_comment (that one records an agent)", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    const reply = await client.commentOnDesign({
      designId: DESIGN_IDS.checklist,
      body: "Yes, bring it back after a week.",
      replyToCommentId: DESIGN_IDS.comments[2],
    })
    expect(reply).toMatchObject({ commentId: null, number: null })
    expect(reply.replyId).toMatch(/^[0-9a-f-]{36}$/)
    const post = hq.sent.find((s) => s.method === "POST")
    expect(post?.path).toBe(`/v1/designs/${DESIGN_IDS.checklist}/comments`)
    expect(post?.body).toEqual({
      body: "Yes, bring it back after a week.",
      replyToCommentId: DESIGN_IDS.comments[2],
    })
    expect(hq.sent.some((s) => s.path.includes("/replies"))).toBe(false)
    // the reply is the founder's own words, in the thread, and it reopens the design for the agent
    const design = hq.state.designs.find((d) => d.id === DESIGN_IDS.checklist)
    const thread = design?.comments.find((c) => c.id === DESIGN_IDS.comments[2])
    expect(thread?.replies.at(-1)).toMatchObject({
      body: "Yes, bring it back after a week.",
      author: "person",
      inVersion: null,
      asksFounder: false,
    })
    expect(thread?.state).toBe("open")
    expect(design?.status).toMatchObject({ state: "drafting", label: "agent drafting v4" })
  })

  it("accept reads hq's answer, sends the note and the fake neither stores nor echoes it", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    const answer = await client.acceptDesignVersion({
      designId: DESIGN_IDS.checklist,
      versionNumber: 3,
      headSha: DESIGN_SHAS.checklist.v3,
      note: "Ship this one.",
    })
    expect(answer).toEqual({
      status: "accepted",
      versionNumber: 3,
      headSha: DESIGN_SHAS.checklist.v3,
      pullRequestUrl: "https://github.com/acme/web/pull/214",
    })
    expect(Object.keys(answer).sort()).toEqual([
      "headSha",
      "pullRequestUrl",
      "status",
      "versionNumber",
    ])
    expect(hq.sent[0]?.body).toMatchObject({ note: "Ship this one." })
    expect(JSON.stringify(hq.state)).not.toContain("Ship this one.")
    const after = await client.getDesign(DESIGN_IDS.checklist)
    expect(JSON.stringify(after)).not.toContain("Ship this one.")
    expect(after.versions[2]?.accepted).toMatchObject({ headSha: DESIGN_SHAS.checklist.v3 })
    expect(after.status).toMatchObject({ state: "accepted", label: "v3 accepted · merge pending" })
    // the note is validated, as hq does: over 300 characters is a 400 and nothing is accepted
    const hq2 = createFakeHq()
    const tooLong = await failure(
      createHqClient({ fetch: hq2.fetch }).acceptDesignVersion({
        designId: DESIGN_IDS.checklist,
        versionNumber: 3,
        headSha: DESIGN_SHAS.checklist.v3,
        note: "x".repeat(301),
      }),
    )
    expect(tooLong.kind).toBe("bad-request")
    expect(hq2.state.designs[0]?.versions[2]?.accepted).toBeNull()
  })

  it("accept needs the version's head, an open recorded pull request and no other accepted version: a version merged at a never-accepted head is a 409", async () => {
    const merged = designFixture()
    merged.versions = merged.versions.map((v) =>
      v.number === 3
        ? {
            ...v,
            pullRequest: v.pullRequest && {
              ...v.pullRequest,
              state: "merged",
              mergedAt: "2026-11-17T12:30:00.000Z",
            },
          }
        : v,
    )
    const hq = createFakeHq({ designs: [merged, designsFixture()[1] as DesignDetail] })
    const client = createHqClient({ fetch: hq.fetch })
    const never = await failure(
      client.acceptDesignVersion({
        designId: DESIGN_IDS.checklist,
        versionNumber: 3,
        headSha: DESIGN_SHAS.checklist.v3,
      }),
    )
    expect(never).toMatchObject({ kind: "conflict", status: 409, code: "CONFLICT" })
    const stale = createFakeHq()
    const wrongHead = await failure(
      createHqClient({ fetch: stale.fetch }).acceptDesignVersion({
        designId: DESIGN_IDS.checklist,
        versionNumber: 3,
        headSha: DESIGN_SHAS.checklist.v2,
      }),
    )
    expect(wrongHead.kind).toBe("conflict")
    const noPr = await failure(
      createHqClient({ fetch: stale.fetch }).acceptDesignVersion({
        designId: DESIGN_IDS.checklist,
        versionNumber: 2,
        headSha: DESIGN_SHAS.checklist.v2,
      }),
    )
    expect(noPr.kind).toBe("conflict")
    // a short sha is a 400 (the operation pins 40 hex characters), not a 409
    const short = await failure(
      createHqClient({ fetch: stale.fetch }).acceptDesignVersion({
        designId: DESIGN_IDS.checklist,
        versionNumber: 3,
        headSha: "abc1234",
      }),
    )
    expect(short.kind).toBe("bad-request")
  })

  it("a 409 is conflict and a 403 forbidden", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    await client.acceptDesignVersion({
      designId: DESIGN_IDS.checklist,
      versionNumber: 3,
      headSha: DESIGN_SHAS.checklist.v3,
    })
    const again = await failure(
      client.acceptDesignVersion({
        designId: DESIGN_IDS.checklist,
        versionNumber: 3,
        headSha: DESIGN_SHAS.checklist.v3,
      }),
    )
    expect(again).toMatchObject({ kind: "conflict", status: 409, code: "CONFLICT" })
    await client.requestSpecRefinement({ specId: INTENT_IDS.specChecklist })
    const request = await failure(
      client.requestSpecRefinement({ specId: INTENT_IDS.specChecklist }),
    )
    expect(request).toMatchObject({ kind: "conflict", status: 409, code: "CONFLICT" })

    const stranger = createFakeHq({ caller: "non-founder" })
    const forbidden = await failure(
      createHqClient({ fetch: stranger.fetch }).createItemsFromSpec(INTENT_IDS.specChecklist),
    )
    expect(forbidden).toMatchObject({ kind: "forbidden", status: 403, code: "FORBIDDEN" })
    const out = createFakeHq({ caller: "signed-out" })
    expect((await failure(createHqClient({ fetch: out.fetch }).listGoals())).kind).toBe(
      "unauthorized",
    )
    const foreign: typeof fetch = (input, init) =>
      createFakeHq().fetch(input, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init?.headers)),
          origin: "https://evil.example",
        },
      })
    const bad = await failure(
      createHqClient({ fetch: foreign }).createItemsFromSpec(INTENT_IDS.specChecklist),
    )
    expect(bad.kind).toBe("untrusted-origin")
  })

  it("a reply with an unknown comment state is a server error", async () => {
    const odd = designFixture({
      comments: [commentFixture({ state: "stuck" as unknown as "open" })],
    })
    const error = await failure(
      createHqClient({ fetch: jsonReply(odd) }).getDesign("onboarding-checklist"),
    )
    expect(error).toMatchObject({ kind: "server", status: 200 })
    const noExtension = { ...designFixture(), extension: undefined }
    expect(
      (await failure(createHqClient({ fetch: jsonReply(noExtension) }).getDesign("x"))).kind,
    ).toBe("server")
    const spec = { ...specFixture(), readable: "yes" }
    expect((await failure(createHqClient({ fetch: jsonReply(spec) }).getSpec("x"))).kind).toBe(
      "server",
    )
  })

  it("a creation is coherent in the fake: create items twice leaves one item per step, the goal's counts and the status follow", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    const before = await client.getFactoryStatus()
    const first = await client.createItemsFromSpec(INTENT_IDS.specChecklist)
    expect(first.created.map((s) => s.stepKey)).toEqual([
      "design",
      "build",
      "e2e",
      "event",
      "verify",
    ])
    expect(first.existing).toEqual([])
    const second = await client.createItemsFromSpec(INTENT_IDS.specChecklist)
    expect(second.created).toEqual([])
    expect(second.existing).toEqual(first.created)
    const spec = await client.getSpec("onboarding-checklist")
    expect(spec.itemsCreated).toBe(5)
    expect(spec.steps.every((s) => s.item?.state === "triage")).toBe(true)
    expect(spec.steps.map((s) => s.item?.displayId)).toEqual(first.created.map((s) => s.displayId))
    const goals = await client.listGoals()
    expect(goals.goals[0]?.items).toEqual({ linked: 5, done: 0, inFlight: 5 })
    // the items are on the board, in triage, as ordinary manual items
    const board = await client.getWorkBoard()
    const triage = board.columns.find((c) => c.key === "triage")
    for (const made of first.created) {
      expect(triage?.items.map((i) => i.displayId)).toContain(made.displayId)
    }
    const status = await client.getFactoryStatus()
    expect(status.intent?.specsAwaitingItems).toBe((before.intent?.specsAwaitingItems ?? 0) - 1)
  })

  it("a comment sends the design back to the agent and takes it out of the waiting count; a goal and a value change the goals and the status", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    const before = await client.getFactoryStatus()
    expect(before.designs?.waitingForYou).toBe(2)
    const made = await client.commentOnDesign({
      designId: DESIGN_IDS.checklist,
      body: "Rounder corners.",
      anchor: { x: 5, y: 95 },
    })
    expect(made.number).toBe(6)
    const design = await client.getDesign("onboarding-checklist")
    expect(design.comments.at(-1)).toMatchObject({
      number: 6,
      versionNumber: 3,
      anchor: { x: 5, y: 95 },
      author: "person",
      state: "open",
    })
    expect(design.counts).toEqual({ open: 2, resolved: 4 })
    expect(design.status).toMatchObject({ state: "drafting", tone: "blue" })
    expect((await client.getFactoryStatus()).designs?.waitingForYou).toBe(1)
    await client.resolveDesignComment({ commentId: DESIGN_IDS.comments[2], resolved: true })
    expect((await client.getDesign("onboarding-checklist")).counts).toEqual({
      open: 1,
      resolved: 5,
    })

    const goal = await client.createGoal({
      name: "Self-serve exports",
      metric: { source: "items_done", label: "Export work done" },
    })
    expect((await client.getFactoryStatus()).intent?.activeGoals).toBe(
      (before.intent?.activeGoals ?? 0) + 1,
    )
    const listed = (await client.listGoals()).goals.find((g) => g.id === goal.goalId)
    expect(listed?.metric).toMatchObject({
      source: "items_done",
      unit: "%",
      baseline: 0,
      target: 100,
      current: null,
    })
    await client.setGoalValue({ goalId: INTENT_IDS.goalBilling, value: 8 })
    const billing = (await client.listGoals()).goals.find((g) => g.id === INTENT_IDS.goalBilling)
    expect(billing?.metric.current).toBe(8)
    expect(billing?.progressPct).toBe(67)
  })

  it("the fake answers a path hq serves but the app never calls, and one hq does not serve, with 404 (the first kind is a recorded violation)", async () => {
    const hq = createFakeHq()
    const send = async (method: string, path: string) => {
      const res = await hq.fetch(`http://localhost:3100${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      })
      expect(res.status, `${method} ${path}`).toBe(404)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND")
    }
    const notCalled: [string, string][] = [
      ["GET", `/v1/goals/${INTENT_IDS.goalActivation}`],
      ["POST", `/v1/goals/${INTENT_IDS.goalActivation}`],
      ["POST", `/v1/specs/${INTENT_IDS.specChecklist}/versions`],
      ["GET", "/v1/spec-refinements"],
      ["POST", "/v1/spec-refinements/x/proposal"],
      ["GET", "/v1/design-requests"],
      ["POST", `/v1/designs/${DESIGN_IDS.checklist}/versions`],
      ["POST", `/v1/design-comments/${DESIGN_IDS.comments[0]}/replies`],
      ["POST", "/v1/design-pull-requests"],
    ]
    for (const [method, path] of notCalled) await send(method, path)
    expect(fakeViolations.length).toBe(notCalled.length)
    fakeViolations.length = 0
    // a path nobody serves is a plain 404
    await send("GET", `/v1/designs/${DESIGN_IDS.checklist}/nothing`)
    await send("POST", "/v1/goals/x/y/z")
    expect(fakeViolations.length).toBe(0)
  })

  it("hqKeys.spec('x') starts with ['intent'] and hqKeys.design('x') with ['designs'], and no two keys collide", () => {
    expect(hqKeys.spec("x").slice(0, 1)).toEqual(["intent"])
    expect(hqKeys.goals().slice(0, 1)).toEqual(["intent"])
    expect(hqKeys.design("x").slice(0, 1)).toEqual(["designs"])
    expect(hqKeys.designs().slice(0, 1)).toEqual(["designs"])
    expect(hqKeys.designVersion("x", 2).slice(0, 1)).toEqual(["designs"])
    const keys = [
      hqKeys.session(),
      hqKeys.status(),
      hqKeys.proposals(),
      hqKeys.factoryStatus(),
      hqKeys.digest(),
      hqKeys.policy(),
      hqKeys.work(),
      hqKeys.workBoard(),
      hqKeys.workItem("x"),
      hqKeys.autonomy(),
      hqKeys.readiness(),
      hqKeys.intent(),
      hqKeys.goals(),
      hqKeys.spec("x"),
      hqKeys.designsAll(),
      hqKeys.designs(),
      hqKeys.design("x"),
      hqKeys.designVersion("x", 1),
    ].map((k) => JSON.stringify(k))
    expect(new Set(keys).size).toBe(keys.length)
    // a design and a spec of the same name, and two versions, are three keys
    expect(JSON.stringify(hqKeys.spec("x"))).not.toBe(JSON.stringify(hqKeys.design("x")))
    expect(JSON.stringify(hqKeys.designVersion("x", 1))).not.toBe(
      JSON.stringify(hqKeys.designVersion("x", 2)),
    )
    // one invalidation by prefix reaches every key under it
    expect(hqKeys.goals().slice(0, 1)).toEqual(hqKeys.intent())
    expect(hqKeys.designs().slice(0, 1)).toEqual(hqKeys.designsAll())
  })
})
