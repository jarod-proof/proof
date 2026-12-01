// hq's `designs.waitingForYou` and the web's two readings of it (the Design reviews section's
// `waitsForFounder` and the fake's `designsWaitingOf`) must agree on the same real designs: each
// state below is built in the REAL hq, then the count hq sends is compared with both.
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { designDetailSchema, designsReplySchema, factoryStatusSchema } from "../web/src/api/schemas"
import { waitsForFounder } from "../web/src/lib/design-waiting"
import { designsWaitingOf } from "../web/src/test/fake-designs"
import { createHqHarness } from "./app.test.helpers"
import {
  acceptVersion,
  addAgentReply,
  addComment,
  recordDesignPullRequest,
  recordVersion,
  requestDesign,
} from "./data/designs"

const BASE = "http://localhost:3100"
const T0 = new Date("2026-11-17T12:00:00Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)
const sha = (c: string) => c.repeat(40)
const branch = (slug: string, n: number) => `agent/design-${slug}-v${n}`
const head = (n: number) => sha("abcdef"[n] ?? "f")

describe("designs.waitingForYou: hq, the section and the fake agree", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founderId: string
  let cookie: string
  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    const founder = await hq.signUp("founder@example.com")
    founderId = founder.userId
    cookie = founder.cookie
  })
  afterAll(async () => {
    await hq.close()
  })

  const get = async (path: string) => {
    const res = await hq.app.request(`${BASE}${path}`, { headers: { cookie, origin: BASE } })
    expect(res.status).toBe(200)
    return res.json()
  }

  async function design(slug: string, versions: number) {
    const { designId } = await requestDesign(hq.db, {
      name: `Design ${slug}`,
      slug,
      extension: "svg",
      repo: "acme/web",
      founderId,
      now: T0,
    })
    for (let n = 1; n <= versions; n++) {
      await recordVersion(hq.db, {
        designRef: designId,
        branch: branch(slug, n),
        headSha: head(n),
        summary: `v${n}`,
        content: null,
        now: at(n),
      })
    }
    return designId
  }
  const pr = (slug: string, n: number, state: "open" | "merged" | "closed", now: Date) =>
    recordDesignPullRequest(hq.db, { branch: branch(slug, n), number: 40 + n, state, now })

  it("counts the same designs three ways, including merged without acceptance and a waiting thread", async () => {
    // open pull request: waits
    await design("open-pr", 1)
    await recordDesignPullRequest(hq.db, {
      branch: branch("open-pr", 1),
      number: 41,
      state: "open",
      headSha: head(1),
      now: at(10),
    })
    // no pull request yet: waits (an accepted limit)
    await design("no-pr", 1)
    // merged and never accepted: does not wait
    await design("merged-unaccepted", 1)
    await pr("merged-unaccepted", 1, "merged", at(11))
    // accepted, merge pending: status accepted, does not wait
    const accepted = await design("accepted", 1)
    await recordDesignPullRequest(hq.db, {
      branch: branch("accepted", 1),
      number: 41,
      state: "open",
      headSha: head(1),
      now: at(12),
    })
    await acceptVersion(hq.db, {
      designId: accepted,
      versionNumber: 1,
      headSha: head(1),
      founderId,
      now: at(13),
    })
    // merged and never accepted, but the agent asked the founder: waits
    const asking = await design("asks", 1)
    const { commentId } = await addComment(hq.db, {
      designId: asking,
      body: "Bigger",
      author: { type: "person", id: founderId },
      now: at(20),
    })
    await recordVersion(hq.db, {
      designRef: asking,
      branch: branch("asks", 2),
      headSha: head(2),
      summary: "v2",
      content: null,
      now: at(21),
    })
    await addAgentReply(hq.db, {
      commentId: commentId as string,
      body: "Which one?",
      resolves: false,
      asksFounder: true,
      agentId: "agent-key",
      now: at(22),
    })
    await pr("asks", 2, "merged", at(23))
    // closed pull request: waits (an accepted limit)
    await design("closed-pr", 1)
    await pr("closed-pr", 1, "closed", at(14))
    // a pull request that moved past the recorded head: waits (an accepted limit)
    await design("moved", 1)
    await recordDesignPullRequest(hq.db, {
      branch: branch("moved", 1),
      number: 43,
      state: "open",
      headSha: sha("9"),
      now: at(15),
    })
    // still drafting: does not wait
    await design("drafting", 0)

    const status = factoryStatusSchema.parse(await get("/v1/factory/status"))
    const list = designsReplySchema.parse(await get("/v1/designs")).designs
    const details = await Promise.all(
      list.map(async (d) => designDetailSchema.parse(await get(`/v1/designs/${d.id}`))),
    )
    const waiting = details
      .filter(waitsForFounder)
      .map((d) => d.slug)
      .sort()
    expect(waiting).toEqual(["asks", "closed-pr", "moved", "no-pr", "open-pr"])
    expect(status.designs).toEqual({ waitingForYou: 5 })
    expect(designsWaitingOf(details)).toBe(5)
  })
})
