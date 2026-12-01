import type { Database } from "@proof/db"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { DESIGN_CONTENT_MAX_BYTES } from "../design/constants"
import { designVersions, entries, goals, specs } from "../db/schema"
import { createHqTestDb } from "../testing"
import {
  acceptVersion,
  addAgentReply,
  addComment,
  designWaitingCount,
  getDesign,
  getDesignVersion,
  listDesignRequests,
  listDesigns,
  recordDesignPullRequest,
  recordVersion,
  requestDesign,
  setCommentResolved,
} from "./designs"

const T0 = new Date("2026-11-30T10:00:00Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)
const FOUNDER = "founder-1"
const PERSON = { type: "person", id: FOUNDER } as const
const AGENT = { type: "agent", id: "agent-key" } as const
const REPO = "acme/web"
const SLUG = "onboarding-checklist"
const sha = (c: string) => c.repeat(40)
const SHA_A = sha("a")
const SHA_B = sha("b")
const SHA_C = sha("c")
const branch = (n: number, slug = SLUG, prefix = "agent/") => `${prefix}design-${slug}-v${n}`
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><title>x</title></svg>'

describe("design data layer (in-process Postgres)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  let db: Database
  beforeAll(async () => {
    test = await createHqTestDb()
    db = test.db
  })
  afterAll(async () => {
    await test.close()
  })
  beforeEach(async () => {
    await db.execute(
      sql`truncate table "hq"."designs", "hq"."specs", "hq"."goals", "hq"."entries" restart identity cascade`,
    )
  })

  const request = (o: Partial<Parameters<typeof requestDesign>[1]> = {}) =>
    requestDesign(db, {
      name: "Onboarding checklist",
      slug: SLUG,
      extension: "svg",
      repo: REPO,
      founderId: FOUNDER,
      now: T0,
      ...o,
    })
  const record = (
    designRef: string,
    n: number,
    o: Partial<Parameters<typeof recordVersion>[1]> = {},
  ) =>
    recordVersion(db, {
      designRef,
      branch: branch(n),
      headSha: SHA_A,
      summary: `Version ${n}`,
      content: SVG,
      now: at(n),
      ...o,
    })
  /** A design with `count` versions, each at its own head (the letter of the version). */
  async function seedDesign(count: number, slug = SLUG, repo = REPO) {
    const { designId } = await request({ slug, repo })
    for (let n = 1; n <= count; n++) {
      await record(designId, n, {
        branch: branch(n, slug),
        headSha: sha("0123456789abcdef"[n] ?? "f"),
      })
    }
    return designId
  }
  const sha1 = (n: number) => sha("0123456789abcdef"[n] ?? "f")
  const openPr = (n: number, number_ = 40 + n, now = at(20)) =>
    recordDesignPullRequest(db, {
      branch: branch(n),
      number: number_,
      state: "open",
      headSha: sha1(n),
      now,
    })
  const accept = (designId: string, n: number, headSha = sha1(n), now = at(30)) =>
    acceptVersion(db, { designId, versionNumber: n, headSha, founderId: FOUNDER, now })
  const comment = (designId: string, o: Partial<Parameters<typeof addComment>[1]> = {}) =>
    addComment(db, { designId, body: "Make it bigger", author: PERSON, now: at(40), ...o })
  const statusOf = async (designId: string) => (await getDesign(db, designId, at(60))).status

  it("requestDesign creates a drafting design and the status reads agent drafting v1", async () => {
    const { designId } = await request({ brief: "A checklist for the first run" })
    const design = await getDesign(db, designId, T0)
    expect(design).toMatchObject({
      id: designId,
      slug: SLUG,
      repo: REPO,
      extension: "svg",
      path: `design/${SLUG}.svg`,
      brief: "A checklist for the first run",
      status: { state: "drafting", label: "agent drafting v1" },
      versions: [],
      comments: [],
    })
    expect((await getDesign(db, SLUG, T0)).id).toBe(designId)
    const list = await listDesigns(db, T0)
    expect(list.map((d) => [d.slug, d.status.label, d.versions])).toEqual([
      [SLUG, "agent drafting v1", 0],
    ])
    await expect(getDesign(db, "no-such-design", T0)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("requestDesign refuses a bad slug, extension, repo or text and a duplicate", async () => {
    for (const slug of ["../x", "Bad", "", "a--b", "a/b"]) {
      await expect(request({ slug })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    await expect(request({ extension: "exe" as unknown as "svg" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(request({ repo: "not a repo" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(request({ name: "   " })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(request({ brief: "a\u0000b" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(request({ founderId: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await listDesigns(db, T0)).toEqual([])
    await request()
    await expect(request()).rejects.toMatchObject({ code: "CONFLICT" })
    // The repo compares lower-cased, so the same slug in the same repo is the same design.
    await expect(request({ repo: "ACME/Web" })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await listDesigns(db, T0)).toHaveLength(1)
  })

  it("requestDesign links a spec by its entry slug and refuses an unknown one", async () => {
    await expect(request({ specSlug: "no-such-spec" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await db
      .insert(goals)
      .values({
        id: "g1",
        name: "Activation",
        metricLabel: "Activated",
        unit: "%",
        baseline: 0,
        target: 50,
        source: "founder",
        state: "active",
        createdBy: FOUNDER,
        createdAt: T0,
        updatedAt: T0,
      })
      .returning()
    await db
      .insert(entries)
      .values({ id: "e1", kind: "fact", slug: "activation-spec", createdAt: T0 })
    await db.insert(specs).values({
      id: "s1",
      goalId: "g1",
      entryId: "e1",
      repo: REPO,
      createdBy: FOUNDER,
      createdAt: T0,
    })
    const { designId } = await request({ specSlug: "activation-spec" })
    expect((await getDesign(db, designId, T0)).specSlug).toBe("activation-spec")
    expect((await listDesigns(db, T0))[0]?.specSlug).toBe("activation-spec")
  })

  it("recordVersion numbers 1, 2, 3, refuses a branch for the wrong number or slug, returns the stored number for the same branch and refuses 200 001 bytes", async () => {
    const { designId } = await request()
    expect(await record(designId, 1)).toEqual({ versionNumber: 1 })
    expect(await record(designId, 2, { headSha: SHA_B })).toEqual({ versionNumber: 2 })
    expect(await record(designId, 3, { headSha: SHA_C })).toEqual({ versionNumber: 3 })
    // Wrong number (skipping ahead, repeating an old one under a new name) and wrong slug.
    for (const wrong of [
      branch(5),
      branch(0),
      branch(4, "another-design"),
      `agent/design-${SLUG}-v04`,
      `agent/${SLUG}-v4`,
      `agent/design-${SLUG}-v4-extra`,
      "main",
    ]) {
      await expect(record(designId, 4, { branch: wrong })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      })
    }
    const stored = await getDesign(db, SLUG, T0)
    expect(stored.versions.map((v) => v.number)).toEqual([1, 2, 3])
    // The same branch (and head) is the same version: the stored number comes back.
    expect(await record(designId, 2, { headSha: SHA_B })).toEqual({ versionNumber: 2 })
    expect((await getDesign(db, SLUG, T0)).versions).toHaveLength(3)

    // The cap counts UTF-8 bytes: 66 667 three-byte characters are 200 001 bytes.
    await expect(
      record(designId, 4, { content: "€".repeat(66_667), headSha: sha("d") }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      record(designId, 4, { content: "x".repeat(DESIGN_CONTENT_MAX_BYTES + 1), headSha: sha("d") }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await getDesign(db, SLUG, T0)).versions).toHaveLength(3)
    // 66 666 of them are 199 998 bytes and fit; exactly the cap fits too.
    expect(await record(designId, 4, { content: "€".repeat(66_666), headSha: sha("d") })).toEqual({
      versionNumber: 4,
    })
    expect(
      await record(designId, 5, {
        content: "x".repeat(DESIGN_CONTENT_MAX_BYTES),
        headSha: sha("e"),
      }),
    ).toEqual({ versionNumber: 5 })
    const big = await getDesignVersion(db, designId, 4)
    expect(big.content).toBe("€".repeat(66_666))
    expect(big.sizeBytes).toBe(199_998)
  })

  it("recordVersion validates before it writes: NUL, lone surrogates, head, summary and number", async () => {
    const { designId } = await request()
    const bad = (o: Partial<Parameters<typeof recordVersion>[1]>) =>
      expect(record(designId, 1, o)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await bad({ content: "<svg>\u0000</svg>" })
    await bad({ content: "\ud800" })
    await bad({ headSha: "not-a-sha" })
    await bad({ headSha: "" })
    await bad({ summary: "  " })
    await bad({ summary: "a\u0000" })
    await bad({ summary: "x".repeat(2_001) })
    await bad({ branch: "agent/design-onboarding-checklist-v1\u0000" })
    await expect(record("", 1)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(record("no-such-design", 1)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await getDesign(db, designId, T0)).versions).toEqual([])
    // A null snapshot is a version too (no bytes, size 0); the empty file is stored as it is.
    expect(await record(designId, 1, { content: null })).toEqual({ versionNumber: 1 })
    const v = await getDesignVersion(db, designId, 1)
    expect(v.content).toBeNull()
    expect(v.sizeBytes).toBe(0)
  })

  it("recordVersion refuses a branch prefix of only dots or containing '..' and takes only the configured prefix", async () => {
    const { designId } = await request({ slug: "x" })
    for (const prefix of ["../", ".../", "./", "a..b/", "..a/", "-x/", ".hidden/", "a/b/", "/"]) {
      await expect(record(designId, 1, { branch: `${prefix}design-x-v1` })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      })
    }
    expect((await getDesign(db, designId, T0)).versions).toEqual([])
    // Any single-segment prefix is shaped right when none is configured.
    expect(await record(designId, 1, { branch: "factory/design-x-v1" })).toEqual({
      versionNumber: 1,
    })
    // With a configured prefix, the branch is exactly designBranch(prefix, slug, next).
    await expect(
      record(designId, 2, { branch: "factory/design-x-v2", branchPrefix: "agent/" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(
      await record(designId, 2, { branch: "agent/design-x-v2", branchPrefix: "agent/" }),
    ).toEqual({ versionNumber: 2 })
    await expect(
      record(designId, 3, { branch: "agent/design-x-v3", branchPrefix: "../" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("a branch used by a design in another repo is CONFLICT, not a 500", async () => {
    const first = await seedDesign(1, "shared-slug", "acme/web")
    expect(first).toBeTruthy()
    const { designId: other } = await request({ slug: "shared-slug", repo: "acme/other" })
    await expect(
      record(other, 1, { branch: branch(1, "shared-slug"), headSha: SHA_B }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await getDesign(db, other, T0)).versions).toEqual([])
    // The slug is ambiguous across repos: a ref by slug says so; the id still works.
    await expect(getDesign(db, "shared-slug", T0)).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await getDesign(db, other, T0)).repo).toBe("acme/other")
  })

  it("a founder comment sets revision_requested_at and the status reads agent drafting v<n+1> until the next version", async () => {
    const designId = await seedDesign(2)
    expect((await statusOf(designId)).label).toBe("v2 in review")
    const made = await comment(designId, { now: at(50) })
    expect(made).toMatchObject({ number: 1, replyId: null })
    const design = await getDesign(db, designId, at(60))
    expect(design.revisionRequestedAt).toEqual(at(50))
    expect(design.status).toMatchObject({ state: "drafting", label: "agent drafting v3" })
    // The next version is the agent's answer: the status is back to review, with the open comment.
    await record(designId, 3, { headSha: SHA_C, now: at(55) })
    expect((await statusOf(designId)).label).toBe("v3 in review · 1 open")
    // An agent's comment asks nobody for more work.
    await comment(designId, { author: AGENT, body: "Note", now: at(70) })
    expect((await getDesign(db, designId, at(80))).revisionRequestedAt).toEqual(at(50))
  })

  it("comments are numbered per design 1 to 5 and reply and resolve move the counts (4 resolved, 1 open)", async () => {
    const designId = await seedDesign(3)
    const other = await seedDesign(1, "second-design")
    const made = []
    for (let i = 1; i <= 5; i++) {
      made.push(
        await comment(designId, {
          body: `Comment ${i}`,
          anchor: { x: i * 10, y: 100 - i * 10 },
          now: at(40 + i),
        }),
      )
    }
    expect(made.map((m) => m.number)).toEqual([1, 2, 3, 4, 5])
    expect((await comment(other)).number).toBe(1)
    const ids = made.map((m) => m.commentId as string)
    await addAgentReply(db, {
      commentId: ids[0] as string,
      body: "Done",
      inVersion: 3,
      resolves: true,
      asksFounder: false,
      agentId: "agent-key",
      now: at(50),
    })
    await addAgentReply(db, {
      commentId: ids[1] as string,
      body: "Done",
      inVersion: 2,
      resolves: true,
      asksFounder: false,
      agentId: "agent-key",
      now: at(51),
    })
    await setCommentResolved(db, {
      commentId: ids[2] as string,
      resolved: true,
      founderId: FOUNDER,
      now: at(52),
    })
    await setCommentResolved(db, {
      commentId: ids[3] as string,
      resolved: true,
      founderId: FOUNDER,
      now: at(53),
    })
    const design = await getDesign(db, designId, at(60))
    expect(design.comments.map((c) => c.state)).toEqual([
      "resolved",
      "resolved",
      "resolved",
      "resolved",
      "open",
    ])
    expect(design.comments[4]).toMatchObject({
      number: 5,
      versionNumber: 3,
      anchor: { x: 50, y: 50 },
      author: { type: "person", id: FOUNDER },
    })
    // The agent answered the five comments with a v4: back in review, one comment still open.
    expect(design.status.label).toBe("agent drafting v4")
    await record(designId, 4, { headSha: sha1(4), now: at(48) })
    expect((await statusOf(designId)).label).toBe("v4 in review · 1 open")
    const [summary] = (await listDesigns(db, at(60))).filter((d) => d.id === designId)
    expect(summary?.openComments).toBe(1)
    // Reopening gives the count back.
    expect(
      await setCommentResolved(db, {
        commentId: ids[3] as string,
        resolved: false,
        founderId: FOUNDER,
        now: at(61),
      }),
    ).toEqual({ state: "open" })
    expect((await statusOf(designId)).label).toBe("v4 in review · 2 open")
    // A comment goes on the newest version unless one is named.
    const named = await comment(designId, { versionNumber: 1, now: at(62) })
    const design2 = await getDesign(db, designId, at(70))
    expect(design2.comments.find((c) => c.number === named.number)?.versionNumber).toBe(1)
    expect(design2.comments[4]?.versionNumber).toBe(3)
    const last = await comment(designId, { now: at(63) })
    expect(
      (await getDesign(db, designId, at(70))).comments.find((c) => c.number === last.number)
        ?.versionNumber,
    ).toBe(4)
  })

  it("an agent reply with asksFounder makes the comment waiting_for_you and a founder reply makes it open", async () => {
    const designId = await seedDesign(1)
    const { commentId } = await comment(designId)
    const reply = await addAgentReply(db, {
      commentId: commentId as string,
      body: "Which of the two do you mean?",
      resolves: false,
      asksFounder: true,
      agentId: "agent-key",
      now: at(45),
    })
    expect(reply.state).toBe("waiting_for_you")
    expect((await getDesign(db, designId, at(46))).comments[0]).toMatchObject({
      state: "waiting_for_you",
      replies: [
        { body: "Which of the two do you mean?", author: { type: "agent" }, asksFounder: true },
      ],
    })
    // A waiting comment counts as open.
    expect((await listDesigns(db, at(46)))[0]?.openComments).toBe(1)
    const founderReply = await comment(designId, {
      replyToCommentId: commentId as string,
      body: "The left one",
      now: at(50),
    })
    expect(founderReply).toMatchObject({ commentId: null, number: null })
    expect(founderReply.replyId).toBeTruthy()
    const after = await getDesign(db, designId, at(51))
    expect(after.comments[0]?.state).toBe("open")
    expect(after.comments[0]?.replies.map((r) => r.author.type)).toEqual(["agent", "person"])
    // A person's reply asks for more work, as a comment does.
    expect(after.revisionRequestedAt).toEqual(at(50))
  })

  it("replies keep their order when two are written in the same instant", async () => {
    const designId = await seedDesign(1)
    const { commentId } = await comment(designId)
    const same = at(45)
    for (const body of ["one", "two", "three"]) {
      await addAgentReply(db, {
        commentId: commentId as string,
        body,
        resolves: false,
        asksFounder: body === "three",
        agentId: "agent-key",
        now: same,
      })
    }
    const c = (await getDesign(db, designId, at(46))).comments[0]
    expect(c?.replies.map((r) => r.body)).toEqual(["one", "two", "three"])
    expect(c?.state).toBe("waiting_for_you")
  })

  it("an agent reply with resolves and inVersion 3 reads Resolved in v3", async () => {
    const designId = await seedDesign(3)
    const { commentId } = await comment(designId, { versionNumber: 1 })
    const out = await addAgentReply(db, {
      commentId: commentId as string,
      body: "Fixed in v3",
      inVersion: 3,
      resolves: true,
      asksFounder: false,
      agentId: "agent-key",
      now: at(50),
    })
    expect(out.state).toBe("resolved")
    const c = (await getDesign(db, designId, at(51))).comments[0]
    expect(c).toMatchObject({ status: "resolved", resolvedInVersion: 3, resolvedAt: at(50) })
    expect(c?.replies[0]).toMatchObject({ inVersion: 3 })
    // Reopening clears what the resolution said.
    await setCommentResolved(db, {
      commentId: commentId as string,
      resolved: false,
      founderId: FOUNDER,
      now: at(52),
    })
    expect((await getDesign(db, designId, at(53))).comments[0]).toMatchObject({
      status: "open",
      resolvedInVersion: null,
      resolvedAt: null,
    })
  })

  it("an agent reply refuses resolves with asksFounder, an unknown version and an unknown comment", async () => {
    const designId = await seedDesign(1)
    const { commentId } = await comment(designId)
    const reply = (o: Partial<Parameters<typeof addAgentReply>[1]>) =>
      addAgentReply(db, {
        commentId: commentId as string,
        body: "x",
        resolves: false,
        asksFounder: false,
        agentId: "agent-key",
        now: at(50),
        ...o,
      })
    await expect(reply({ resolves: true, asksFounder: true })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(reply({ inVersion: 9 })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(reply({ inVersion: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(reply({ body: " " })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(reply({ commentId: crypto.randomUUID() })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await expect(reply({ commentId: "nope" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect((await getDesign(db, designId, at(51))).comments[0]?.replies).toEqual([])
  })

  it("anchors outside 0 to 100 are BAD_REQUEST", async () => {
    const designId = await seedDesign(1)
    const anchors: unknown[] = [
      { x: 101, y: 5 },
      { x: 5, y: 101 },
      { x: -1, y: 5 },
      { x: 5, y: -1 },
      { x: 5.5, y: 5 },
      { x: Number.NaN, y: 5 },
      { x: Number.POSITIVE_INFINITY, y: 5 },
      { x: 5 },
      { y: 5 },
      { x: "5", y: 5 },
    ]
    for (const anchor of anchors) {
      await expect(
        comment(designId, { anchor: anchor as { x: number; y: number } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    expect((await getDesign(db, designId, at(50))).comments).toEqual([])
    // The edges are inside the grid.
    await comment(designId, { anchor: { x: 0, y: 100 } })
    await comment(designId, { anchor: { x: 100, y: 0 } })
    expect((await getDesign(db, designId, at(50))).comments.map((c) => c.number)).toEqual([1, 2])
  })

  it("a comment is refused on a design with no version, on an unknown version and with an empty body or a reply that carries a pin", async () => {
    const empty = await request({ slug: "empty-one" })
    await expect(comment(empty.designId)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    const designId = await seedDesign(1)
    await expect(comment(designId, { versionNumber: 2 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    await expect(comment(designId, { body: " " })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(comment(designId, { body: "x".repeat(100_001) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(comment(crypto.randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" })
    const { commentId } = await comment(designId)
    await expect(
      comment(designId, { replyToCommentId: commentId as string, anchor: { x: 1, y: 1 } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    // A reply to a comment of another design is not found there.
    const other = await seedDesign(1, "other-design")
    await expect(comment(other, { replyToCommentId: commentId as string })).rejects.toMatchObject({
      code: "NOT_FOUND",
    })
    // A comment of exactly 100 000 characters is stored whole.
    const long = await comment(designId, { body: "y".repeat(100_000) })
    expect(long.number).toBe(2)
    expect((await getDesign(db, designId, at(60))).comments[1]?.body).toHaveLength(100_000)
  })

  it("acceptVersion: stale head sha, no open pull request, second accept and a second unmerged accept are each CONFLICT and the first succeeds with the pull request url built from the repo", async () => {
    const designId = await seedDesign(2)
    // No pull request recorded yet.
    await expect(accept(designId, 1)).rejects.toThrow("No open pull request is recorded")
    // A stale head sha is refused before anything else.
    await expect(accept(designId, 1, sha("9"))).rejects.toThrow(
      "The version changed since you looked",
    )
    await expect(accept(designId, 7)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await openPr(1, 41)
    await openPr(2, 42)
    expect(await accept(designId, 1)).toEqual({
      versionNumber: 1,
      headSha: sha1(1),
      pullRequestUrl: "https://github.com/acme/web/pull/41",
    })
    expect((await getDesign(db, designId, at(60))).status).toMatchObject({
      state: "accepted",
      label: "v1 accepted · merge pending",
    })
    // The same version again, and another version while v1 is not merged.
    await expect(accept(designId, 1)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(accept(designId, 2)).rejects.toThrow("Merge or close the pull request of v1 first")
    // Once v1 is merged, v2 can be accepted.
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "merged",
      now: at(35),
    })
    expect((await accept(designId, 2, sha1(2), at(36))).pullRequestUrl).toBe(
      "https://github.com/acme/web/pull/42",
    )
  })

  it("acceptVersion is lower-cased, validated, and writes nothing when refused", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await expect(accept(designId, 1, "xyz")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(accept(designId, 0)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(accept("not-a-uuid", 1)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      acceptVersion(db, {
        designId,
        versionNumber: 1,
        headSha: sha1(1),
        note: "x".repeat(10_000),
        founderId: FOUNDER,
        now: at(30),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(accept(crypto.randomUUID(), 1)).rejects.toMatchObject({ code: "NOT_FOUND" })
    const [row] = await db.select().from(designVersions).where(eq(designVersions.number, 1))
    expect(row?.acceptedAt).toBeNull()
    const ok = await acceptVersion(db, {
      designId,
      versionNumber: 1,
      headSha: sha1(1).toUpperCase(),
      note: "Ship it",
      founderId: FOUNDER,
      now: at(30),
    })
    expect(ok.headSha).toBe(sha1(1))
    const [done] = await db.select().from(designVersions).where(eq(designVersions.number, 1))
    expect(done).toMatchObject({
      acceptedBy: FOUNDER,
      acceptedAt: at(30),
      acceptedHeadSha: sha1(1),
    })
  })

  it("a closed version and a merged version cannot be accepted", async () => {
    const designId = await seedDesign(2)
    await openPr(1, 41)
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "closed",
      now: at(25),
    })
    await expect(accept(designId, 1)).rejects.toThrow("No open pull request is recorded")
    await openPr(2, 42)
    await recordDesignPullRequest(db, {
      branch: branch(2),
      number: 42,
      state: "merged",
      now: at(26),
    })
    await expect(accept(designId, 2)).rejects.toThrow("No open pull request is recorded")
  })

  it("a recorded push with another head sha voids the acceptance and a close voids it, and until recordVersion is called again at that head accept is CONFLICT (moved) and the version reads moved", async () => {
    const designId = await seedDesign(2)
    await openPr(1, 41)
    await openPr(2, 42)
    await accept(designId, 1)
    // A push to v1's branch: the pull request now reports another head.
    expect(
      await recordDesignPullRequest(db, {
        branch: branch(1),
        number: 41,
        state: "open",
        headSha: SHA_C,
        now: at(31),
      }),
    ).toEqual({ matched: true })
    let v1 = await getDesignVersion(db, designId, 1)
    expect(v1).toMatchObject({
      headSha: sha1(1),
      prHeadSha: SHA_C,
      moved: true,
      accepted: null,
    })
    expect((await getDesign(db, designId, at(32))).status.label).toBe("v2 in review")
    // The files at the new head were never checked: accepting the head hq knows is CONFLICT, and
    // so is the new one (it is not the version's recorded head).
    await expect(accept(designId, 1)).rejects.toThrow("The pull request moved since")
    await expect(accept(designId, 1, SHA_C)).rejects.toThrow("The version changed since you looked")
    // The agent re-reads GitHub and records the version at the new head: it can be accepted again.
    await record(designId, 1, { branch: branch(1), headSha: SHA_C, now: at(33) })
    v1 = await getDesignVersion(db, designId, 1)
    expect(v1).toMatchObject({ headSha: SHA_C, prHeadSha: SHA_C, moved: false })
    await accept(designId, 1, SHA_C, at(34))
    // A close voids it as well.
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "closed",
      now: at(35),
    })
    expect((await getDesignVersion(db, designId, 1)).accepted).toBeNull()
    await expect(accept(designId, 1, SHA_C)).rejects.toThrow("No open pull request is recorded")
    // v2 can go now that v1 holds no acceptance.
    await accept(designId, 2, sha1(2), at(36))
  })

  it("a recorded push with the same head sha does not void the acceptance", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await accept(designId, 1)
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "open",
      headSha: sha1(1),
      now: at(31),
    })
    expect((await getDesignVersion(db, designId, 1)).accepted).toMatchObject({ by: FOUNDER })
    // A pull request event with no head sha moves nothing either.
    await recordDesignPullRequest(db, { branch: branch(1), number: 41, state: "open", now: at(32) })
    expect((await getDesignVersion(db, designId, 1)).accepted).toMatchObject({ by: FOUNDER })
  })

  it("an event for another pull request number on an accepted branch voids the acceptance", async () => {
    const designId = await seedDesign(1)
    await openPr(1, 41)
    await accept(designId, 1)
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 55,
      state: "open",
      headSha: sha1(1),
      now: at(31),
    })
    expect(await getDesignVersion(db, designId, 1)).toMatchObject({ prNumber: 55, accepted: null })
  })

  it("recordVersion for the same branch at a new head replaces head, content and summary, sets pr_head_sha to it, and the same head again changes nothing", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await accept(designId, 1)
    expect(
      await record(designId, 1, {
        headSha: SHA_B,
        summary: "Re-checked at the new head",
        content: "<svg>new</svg>",
        now: at(35),
      }),
    ).toEqual({ versionNumber: 1 })
    const replaced = await getDesignVersion(db, designId, 1)
    expect(replaced).toMatchObject({
      headSha: SHA_B,
      prHeadSha: SHA_B,
      summary: "Re-checked at the new head",
      content: "<svg>new</svg>",
      sizeBytes: 14,
      accepted: null,
      moved: false,
      createdAt: at(1),
    })
    expect((await getDesign(db, designId, at(36))).versions).toHaveLength(1)
    // The same head once more, with other words: nothing changes.
    await record(designId, 1, {
      headSha: SHA_B,
      summary: "Different",
      content: "<svg>other</svg>",
      now: at(40),
    })
    expect(await getDesignVersion(db, designId, 1)).toEqual(replaced)
    // A snapshot over the cap at a new head is refused and the version stays as it was.
    await expect(
      record(designId, 1, { headSha: SHA_C, content: "x".repeat(DESIGN_CONTENT_MAX_BYTES + 1) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await getDesignVersion(db, designId, 1)).toEqual(replaced)
  })

  it("a merged version is not re-recorded at another head", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await accept(designId, 1)
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "merged",
      now: at(35),
    })
    await expect(record(designId, 1, { headSha: SHA_B })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    // Nor does a late event of another state, or a push, undo a merge or its acceptance.
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "closed",
      headSha: SHA_C,
      now: at(36),
    })
    const v = await getDesignVersion(db, designId, 1)
    expect(v).toMatchObject({ prState: "merged", mergedAt: at(35) })
    expect(v.accepted).toMatchObject({ by: FOUNDER })
  })

  it("a second merged event at another head does not clear an already-merged version's acceptance", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await accept(designId, 1)
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "merged",
      headSha: sha1(1),
      now: at(35),
    })
    // A late merged event at another head and another pull request number (the v.mergedAt === null
    // condition of the void rule): the version is merged already, so nothing is voided.
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 99,
      state: "merged",
      headSha: SHA_B,
      now: at(50),
    })
    const v = await getDesignVersion(db, designId, 1)
    expect(v.accepted).toMatchObject({ by: FOUNDER })
    expect(v).toMatchObject({ prState: "merged", mergedAt: at(35) })
    expect((await getDesign(db, designId, at(51))).status.label).toBe("accepted")
  })

  it("a merged event at a head the founder never accepted voids the acceptance and still records the merge", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await accept(designId, 1)
    await recordDesignPullRequest(db, {
      branch: branch(1),
      number: 41,
      state: "merged",
      headSha: SHA_B,
      now: at(50),
    })
    expect(await getDesignVersion(db, designId, 1)).toMatchObject({
      prState: "merged",
      mergedAt: at(50),
      prHeadSha: SHA_B,
      moved: true,
      accepted: null,
    })
    expect((await getDesign(db, designId, at(51))).status.label).toBe("v1 in review")
    // A merged event at the accepted head keeps it.
    const other = await seedDesign(1, "second-design")
    await recordDesignPullRequest(db, {
      branch: branch(1, "second-design"),
      number: 9,
      state: "open",
      headSha: sha1(1),
      now: at(20),
    })
    await accept(other, 1)
    await recordDesignPullRequest(db, {
      branch: branch(1, "second-design"),
      number: 9,
      state: "merged",
      headSha: sha1(1),
      now: at(52),
    })
    expect((await getDesignVersion(db, other, 1)).accepted).toMatchObject({ by: FOUNDER })
  })

  it("a summary of 2000 characters is recorded and 2001 is BAD_REQUEST", async () => {
    const { designId } = await request()
    await expect(record(designId, 1, { summary: "s".repeat(2_001) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    expect(await record(designId, 1, { summary: "s".repeat(2_000) })).toEqual({ versionNumber: 1 })
    expect((await getDesignVersion(db, designId, 1)).summary).toHaveLength(2_000)
  })

  it("merged sets mergedAt and the status reads accepted", async () => {
    const designId = await seedDesign(1)
    await openPr(1)
    await accept(designId, 1)
    expect(
      await recordDesignPullRequest(db, {
        branch: branch(1),
        number: 41,
        state: "merged",
        now: at(50),
      }),
    ).toEqual({ matched: true })
    expect(await getDesignVersion(db, designId, 1)).toMatchObject({
      prState: "merged",
      mergedAt: at(50),
    })
    expect((await getDesign(db, designId, at(51))).status).toMatchObject({
      state: "accepted",
      label: "accepted",
    })
    // A founder comment after the acceptance reopens the design.
    await comment(designId, { now: at(60) })
    expect((await getDesign(db, designId, at(61))).status.label).toBe("agent drafting v2")
  })

  it("recordDesignPullRequest for an unknown branch is matched false", async () => {
    await seedDesign(1)
    expect(
      await recordDesignPullRequest(db, {
        branch: "agent/design-ghost-v1",
        number: 5,
        state: "open",
        now: at(5),
      }),
    ).toEqual({ matched: false })
    await expect(
      recordDesignPullRequest(db, { branch: branch(1), number: 0, state: "open", now: at(5) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      recordDesignPullRequest(db, {
        branch: branch(1),
        number: 4,
        state: "draft" as unknown as "open",
        now: at(5),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(
      recordDesignPullRequest(db, {
        branch: branch(1),
        number: 4,
        state: "open",
        headSha: "zz",
        now: at(5),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("listDesignRequests lists a design with no version and a design with a newer founder comment, with its open comments", async () => {
    const fresh = await request({ slug: "needs-first-draft", name: "Needs a first draft" })
    const revised = await seedDesign(2, "needs-revision")
    const quiet = await seedDesign(1, "in-review")
    const pinOne = await comment(revised, {
      body: "Pin one",
      anchor: { x: 10, y: 20 },
      now: at(50),
    })
    const pinTwo = await comment(revised, { body: "Pin two", now: at(51) })
    await addAgentReply(db, {
      commentId: pinTwo.commentId as string,
      body: "Which one do you mean?",
      resolves: false,
      asksFounder: true,
      agentId: "agent-key",
      now: at(52),
    })
    const resolved = await comment(revised, { body: "Pin three", now: at(52) })
    await setCommentResolved(db, {
      commentId: resolved.commentId as string,
      resolved: true,
      founderId: FOUNDER,
      now: at(53),
    })
    const requests = await listDesignRequests(db, at(60))
    expect(requests.map((r) => r.slug).sort()).toEqual(["needs-first-draft", "needs-revision"])
    expect(requests.map((r) => r.id)).not.toContain(quiet)
    const first = requests.find((r) => r.id === fresh.designId)
    expect(first).toMatchObject({
      name: "Needs a first draft",
      extension: "svg",
      repo: REPO,
      path: "design/needs-first-draft.svg",
      latestVersion: null,
      nextVersion: 1,
      openComments: [],
    })
    const second = requests.find((r) => r.id === revised)
    expect(second).toMatchObject({ latestVersion: 2, nextVersion: 3 })
    expect(second?.openComments.map((c) => [c.number, c.body, c.anchor])).toEqual([
      [1, "Pin one", { x: 10, y: 20 }],
      [2, "Pin two", null],
    ])
    // The agent answers by comment id, and sees the thread's last reply.
    expect(second?.openComments.map((c) => c.commentId)).toEqual([
      pinOne.commentId,
      pinTwo.commentId,
    ])
    expect(second?.openComments[0]?.lastReply).toBeNull()
    expect(second?.openComments[1]).toMatchObject({
      state: "waiting_for_you",
      lastReply: {
        body: "Which one do you mean?",
        author: { type: "agent", id: "agent-key" },
        asksFounder: true,
        createdAt: at(52),
      },
    })
    // A design the agent answered is no longer a request.
    await record(revised, 3, {
      branch: branch(3, "needs-revision"),
      headSha: SHA_C,
      now: at(70),
    })
    expect((await listDesignRequests(db, at(71))).map((r) => r.slug)).toEqual(["needs-first-draft"])
  })

  it("designWaitingCount counts in_review designs only", async () => {
    await request({ slug: "drafting-one" })
    await seedDesign(1, "review-one")
    const reviewTwo = await seedDesign(2, "review-two")
    const accepted = await seedDesign(1, "accepted-one")
    expect(await designWaitingCount(db, at(60))).toBe(3)
    await comment(reviewTwo, { now: at(50) })
    expect(await designWaitingCount(db, at(60))).toBe(2)
    await recordDesignPullRequest(db, {
      branch: branch(1, "accepted-one"),
      number: 7,
      state: "open",
      headSha: sha1(1),
      now: at(20),
    })
    await accept(accepted, 1)
    expect(await designWaitingCount(db, at(60))).toBe(1)
  })

  it("designWaitingCount still counts a design whose pull request was closed", async () => {
    await seedDesign(1, "closed-pr")
    await seedDesign(1, "open-pr")
    expect(await designWaitingCount(db, at(60))).toBe(2)
    await recordDesignPullRequest(db, {
      branch: branch(1, "closed-pr"),
      number: 61,
      state: "closed",
      now: at(30),
    })
    expect(await designWaitingCount(db, at(60))).toBe(2)
  })

  const merge = (n: number, number_ = 40 + n, now = at(35)) =>
    recordDesignPullRequest(db, { branch: branch(n), number: number_, state: "merged", now })

  it("designWaitingCount does not count a design whose newest version was merged without acceptance", async () => {
    const merged = await seedDesign(1, "merged-unaccepted")
    await recordDesignPullRequest(db, {
      branch: branch(1, "merged-unaccepted"),
      number: 51,
      state: "open",
      headSha: sha1(1),
      now: at(20),
    })
    await seedDesign(1, "still-waiting")
    expect(await designWaitingCount(db, at(60))).toBe(2)
    await recordDesignPullRequest(db, {
      branch: branch(1, "merged-unaccepted"),
      number: 51,
      state: "merged",
      now: at(35),
    })
    // The status still reads in review (the founder cannot accept a merged version) ...
    expect((await statusOf(merged)).state).toBe("in_review")
    // ... but nothing there waits for the founder.
    expect(await designWaitingCount(db, at(60))).toBe(1)
  })

  it("designWaitingCount judges the newest version: an older one merged unaccepted does not hide a newer draft", async () => {
    const designId = await seedDesign(2)
    await openPr(1, 41)
    await merge(1, 41)
    expect((await statusOf(designId)).label).toBe("v2 in review")
    expect(await designWaitingCount(db, at(60))).toBe(1)
    await openPr(2, 42, at(36))
    await merge(2, 42, at(37))
    expect(await designWaitingCount(db, at(60))).toBe(0)
  })

  it("designWaitingCount still counts a merged-unaccepted design while the agent's question waits for the founder", async () => {
    const designId = await seedDesign(2)
    const { commentId } = await comment(designId, { now: at(5) })
    await record(designId, 3, { headSha: SHA_C, now: at(6) })
    expect((await statusOf(designId)).label).toBe("v3 in review · 1 open")
    await merge(3, 43)
    expect(await designWaitingCount(db, at(60))).toBe(0)
    await addAgentReply(db, {
      commentId: commentId as string,
      body: "Which of the two do you mean?",
      resolves: false,
      asksFounder: true,
      agentId: "agent-key",
      now: at(45),
    })
    expect(await designWaitingCount(db, at(60))).toBe(1)
    // The founder answers: it is the agent's turn again, so the design is no longer in review.
    await comment(designId, { replyToCommentId: commentId as string, now: at(50) })
    expect(await designWaitingCount(db, at(60))).toBe(0)
  })

  it("getDesign never returns file bytes and getDesignVersion does", async () => {
    const designId = await seedDesign(1)
    const design = await getDesign(db, designId, at(5))
    expect(JSON.stringify(design)).not.toContain("<svg")
    expect(design.versions[0]).toMatchObject({ number: 1, hasContent: true, sizeBytes: 62 })
    expect(Object.keys(design.versions[0] ?? {})).not.toContain("content")
    expect(await getDesignVersion(db, SLUG, 1)).toMatchObject({
      content: SVG,
      slug: SLUG,
      extension: "svg",
      repo: REPO,
      path: `design/${SLUG}.svg`,
    })
    await expect(getDesignVersion(db, SLUG, 2)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(getDesignVersion(db, "nope", 1)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(getDesignVersion(db, SLUG, 0)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("resolving a comment never changes whether a version can be accepted", async () => {
    const designId = await seedDesign(1)
    const { commentId } = await comment(designId)
    await openPr(1)
    await setCommentResolved(db, {
      commentId: commentId as string,
      resolved: true,
      founderId: FOUNDER,
      now: at(41),
    })
    await expect(accept(designId, 1)).resolves.toMatchObject({ versionNumber: 1 })
  })
})
