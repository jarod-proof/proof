import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  claimRun,
  type DesignFacts,
  designOf,
  endDesign,
  errorCode,
  fakeDesigner,
  fakeDesignContent,
  founderClient,
  nameOf,
  openAppAsFounder,
  workRepo,
} from "./support"

// Phase 6 acceptance on a deployed org: designs. A founder requests an svg design on the synthetic
// repository `workRepo()`; `fakeDesigner` (the agent's key, no model, no GitHub) records v1 with an
// open pull request. In the browser the founder places a pin on the preview and comments: the page
// reads `0 resolved · 1 open`. The fake then records v2 with its own open pull request and answers
// the comment as resolved in v2: the page reads `1 resolved · 0 open`. The founder accepts v2 in
// the browser: the confirm says what it records, ONE POST is sent, the version shows `Accepted by
// <founder>`, and the pull request is still open and unmerged (nothing in hq merges). The agent's
// key is refused on accept. Then a push is recorded at another head: the acceptance is voided,
// Accept stays disabled as moved ("Preview is of ..."), until the fake records the version again at
// that head, and then Accept returns; the founder presses it once more so the design ends accepted.
//
// The design is REQUESTED through the founder's API with the repository named: the app's Request
// design form has no repository field and sends the work board's first repository (or the one of
// the design on screen), which a journey on a live org cannot control, and a design for a real
// repository would sit in the real agent's work list. The fake designer writes only when the
// design's repository begins with acceptance/. Everything else is the browser.
//
// What it leaves in hq, which has no delete for a design: one design `Acceptance design <tag>`
// (two versions, one comment answered, v2 accepted at its final head, "merge pending"), on a
// repository that exists nowhere. `endDesign` names it if the run died with the design drafting or
// in review. No item, attempt or sign-in of its own: the founder's session is the one
// `founderClient` keeps.
test("a founder requests a design, the agent records v1 and v2 with an open pull request, the founder comments with a pin, the agent replies and resolves, and the founder accepts v2 and nothing merges", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("design-comment-accept")
  assertAppIsHq(app)
  const founder = await founderClient()
  const key = agentClient()
  const designer = fakeDesigner(key)
  const repo = workRepo()
  // The run's tag, the same one the repository carries (workRepo() is acceptance/<tag>).
  const tag = repo.slice(repo.indexOf("/") + 1)
  const slug = tag
  const name = `Acceptance design ${tag}`
  const comment = `Make the heading larger ${tag}`

  // The browser's own POSTs to the accept path, counted.
  const posts: string[] = []
  await browser.route("**/v1/designs/*/accept", async (route) => {
    if (route.request.method === "POST") posts.push(route.request.url)
    await route.continue()
  })

  let designId: string | null = null
  let journeyError: { error: unknown } | null = null
  try {
    // The request, named for the synthetic repository: the design waits for the agent.
    const requested = await founder.post("/v1/designs", {
      name,
      slug,
      extension: "svg",
      repo,
      brief: "A one-screen acceptance design. Nothing is built from it.",
    })
    expect(requested.status).toBe(200)
    designId = requested.json.designId as string
    const waiting = await designOf(founder, designId)
    expect(waiting.repo).toBe(repo)
    expect(waiting.extension).toBe("svg")
    expect(waiting.status.label).toBe("agent drafting v1")
    expect(waiting.versions).toHaveLength(0)

    // The agent's side: v1 on its branch, with the svg and an open pull request.
    const v1 = await designer.draft(designId)
    expect(v1.branch).toBe(`agent/design-${slug}-v1`)
    const first = await designOf(founder, designId)
    expect(first.versions).toHaveLength(1)
    expect(first.versions[0]).toMatchObject({
      number: 1,
      hasContent: true,
      moved: false,
      accepted: null,
    })
    expect(first.versions[0]?.pullRequest).toMatchObject({
      number: 1,
      state: "open",
      mergedAt: null,
    })
    const file = await founder.get(`/v1/designs/${designId}/versions/1`)
    expect(file.json.contentType).toBe("image/svg+xml")
    expect(file.json.content).toBe(fakeDesignContent(name, "svg"))

    // The design page, in the browser: v1, its branch, the preview with a pin to place.
    await openAppAsFounder(app, browser, screen, `/designs/${slug}`)
    await expect(screen.getByRole("heading", name)).toBeVisible()
    await expect(screen.getByText(`design/${slug}.svg · branch ${v1.branch}`)).toBeVisible()
    await expect(screen.getByText(`Preview of v1 at ${v1.headSha.slice(0, 7)}`)).toBeVisible()
    await screen.getByRole("button", "Place a pin").tap()
    await expect(screen.getByText(/Pin placed at \d+%, \d+%/)).toBeVisible()
    await screen.getByLabel("Comment or ask the design agent").fill(comment)
    await screen.getByRole("button", "Send").tap()
    await expect(screen.getByText("0 resolved · 1 open")).toBeVisible()

    // hq holds the founder's comment with its pin, on v1, and the design waits for v2.
    const commented = await designOf(founder, designId)
    expect(commented.comments).toHaveLength(1)
    const pinned = commented.comments[0] as DesignFacts["comments"][number]
    expect(pinned.body).toBe(comment)
    expect(pinned.anchor).not.toBeNull()
    expect(pinned.versionNumber).toBe(1)
    expect(pinned.author).toBe("person")
    expect(commented.status.label).toBe("agent drafting v2")

    // The agent's side: v2 with its own pull request, and the comment answered as resolved in v2.
    const v2 = await designer.draft(designId)
    expect(v2.versionNumber).toBe(2)
    expect(v2.branch).toBe(`agent/design-${slug}-v2`)
    const second = await designOf(founder, designId)
    expect(second.versions).toHaveLength(2)
    expect(second.versions[1]?.pullRequest).toMatchObject({
      number: 2,
      state: "open",
      mergedAt: null,
    })
    expect(second.counts).toEqual({ open: 0, resolved: 1 })
    const answered = second.comments[0] as DesignFacts["comments"][number]
    expect(answered.state).toBe("resolved")
    expect(answered.resolvedInVersion).toBe(2)
    expect(answered.replies.map((reply) => `${reply.author}: ${reply.body}`)).toEqual([
      "agent: Fake reply to comment 1",
    ])

    // The page reads what hq holds: the thread is resolved in v2 and v2 is the version shown.
    await browser.reload()
    await expect(screen.getByText("1 resolved · 0 open")).toBeVisible()
    await expect(screen.getByText("Resolved in v2")).toBeVisible()
    await expect(screen.getByText("Fake reply to comment 1")).toBeVisible()
    const sha7 = v2.headSha.slice(0, 7)
    await expect(screen.getByText(`Preview of v2 at ${sha7}`)).toBeVisible()

    // The agent's key may not accept, and nothing was accepted by the refusal.
    const forbidden = await key.post(`/v1/designs/${designId}/accept`, {
      versionNumber: 2,
      headSha: v2.headSha,
    })
    expect(forbidden.status).toBe(403)
    expect(errorCode(forbidden)).toBe("FORBIDDEN")
    expect((await designOf(founder, designId)).versions[1]?.accepted).toBeNull()

    // Accept v2: asked twice in place, saying what it records and that nothing merges.
    const founderName = await nameOf(founder)
    await screen.getByRole("button", "Accept v2").tap()
    await expect(
      screen.getByText(
        `check on GitHub that the pull request head is ${sha7}, then merge it there`,
        {
          exact: false,
        },
      ),
    ).toBeVisible()
    await screen.getByRole("button", `Accept v2 at ${sha7}`).tap()
    await expect(
      screen.getByText(`Accepted by ${founderName} for ${sha7}; merge it on GitHub`),
    ).toBeVisible()
    expect(posts).toHaveLength(1)

    // hq holds the founder's go-ahead for that head, and the pull request is still open: nothing merged.
    const settled = await designOf(founder, designId)
    const accepted = settled.versions[1] as DesignFacts["versions"][number]
    expect(accepted.accepted?.by).toBe(founder.userId)
    expect(accepted.accepted?.headSha).toBe(v2.headSha)
    expect(accepted.pullRequest).toMatchObject({ state: "open", mergedAt: null })
    for (const version of settled.versions) expect(version.pullRequest?.mergedAt ?? null).toBeNull()
    expect(settled.status.state).toBe("accepted")
    await expect(screen.getByText("Pull request #2")).toBeVisible()

    // A push to the pull request, recorded at another head, voids the acceptance: the version
    // reads moved and Accept stays disabled, with its reason, until the agent records it again.
    const pushed = await designer.push(v2)
    expect(pushed).not.toBe(v2.headSha)
    const moved = (await designOf(founder, designId)).versions[1] as DesignFacts["versions"][number]
    expect(moved.accepted).toBeNull()
    expect(moved.moved).toBe(true)
    await browser.reload()
    await expect(
      screen.getByText(
        "The pull request moved since this version was recorded; ask the agent to record it again",
      ),
    ).toBeVisible()
    await expect(
      screen.getByText(
        `Preview is of ${sha7}; the pull request moved to ${pushed.slice(0, 7)}. The pull request on GitHub is the source of truth.`,
      ),
    ).toBeVisible()
    await expect(screen.getByRole("button", "Accept v2")).toBeDisabled()
    await expect(screen.getByText(/Accepted by/)).toHaveCount(0)

    // The agent re-reads the pull request and records v2 at that head: Accept returns.
    const v2again = await designer.record(v2, pushed)
    const again = (await designOf(founder, designId)).versions[1] as DesignFacts["versions"][number]
    expect(again.headSha).toBe(pushed)
    expect(again.moved).toBe(false)
    expect(again.accepted).toBeNull()
    await browser.reload()
    await expect(screen.getByRole("button", "Accept v2")).toBeEnabled()

    // The founder accepts the head the agent checked, so the design ends accepted (nothing merges).
    const head = v2again.headSha.slice(0, 7)
    await screen.getByRole("button", "Accept v2").tap()
    await screen.getByRole("button", `Accept v2 at ${head}`).tap()
    await expect(
      screen.getByText(`Accepted by ${founderName} for ${head}; merge it on GitHub`),
    ).toBeVisible()
    expect(posts).toHaveLength(2)
    const final = await designOf(founder, designId)
    expect(final.status.state).toBe("accepted")
    expect(final.versions[1]?.accepted?.headSha).toBe(pushed)
    expect(final.versions[1]?.pullRequest).toMatchObject({ state: "open", mergedAt: null })
  } catch (error) {
    journeyError = { error }
  }
  await endDesign(founder, designId, journeyError)
})
