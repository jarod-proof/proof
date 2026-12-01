// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, waitFor, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { DesignDetail, WorkBoard } from "../api/schemas"
import { createFakeHq, type FakeHq, urlOf } from "../test/fake-hq"
import { workCountsOf } from "../test/fake-work"
import {
  designFilesFixture,
  designFixture,
  factoryStatusFixture,
  needsYouFixture,
  proposalFixture,
  workBoardFixture,
  workItemsFixture,
} from "../test/fixtures"
import { renderApp } from "../test/render"

type App = Awaited<ReturnType<typeof renderApp>>

const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script> [a](javascript:alert(3))'
const MERGED = {
  number: 41,
  url: "https://github.com/acme/web/pull/41",
  state: "merged",
  mergedAt: "2026-11-17T10:00:00.000Z",
  headSha: "a".repeat(40),
} as const

const posts = (hq: FakeHq) => hq.sent.filter((s) => s.method !== "GET")
/**
 * A fake hq holding exactly these designs. The fake is as strict as hq (the file store, the
 * numbering, the derived status), so a design built here carries no stored file.
 */
function hqWith(designs: DesignDetail[], rest: Parameters<typeof createFakeHq>[0] = {}) {
  const stored = designFilesFixture()
  const designFiles: Record<string, Record<number, string | null>> = {}
  for (const d of designs) {
    designFiles[d.id] = stored[d.id] ?? Object.fromEntries(d.versions.map((v) => [v.number, null]))
  }
  return createFakeHq({ ...rest, designs, designFiles })
}
const navApprovals = (app: App) =>
  within(app.getByRole("navigation", { name: "Primary" })).getByRole("link", {
    name: /Approvals/,
  })

/** The pipeline's four needs, so a badge test can count 3 + 4 + 1. */
function boardOfFour(): WorkBoard {
  const base = workBoardFixture()
  const needsYou = [...base.needsYou, needsYouFixture("stuck_attempt")]
  return { ...base, needsYou, stats: { ...base.stats, needsYou: needsYou.length } }
}

const reviews = async (app: App) => {
  const region = await app.findByRole("region", { name: /Design reviews/ })
  await waitFor(() => expect(within(region).queryByText(/^Loading /)).toBeNull())
  return region
}

let derived = 0
/** A design of its own (no stored file) in review, its newest version merged and never accepted. */
function mergedUnaccepted(slug: string, comments: DesignDetail["comments"] = []): DesignDetail {
  const base = designFixture()
  const open = comments.filter((c) => c.state !== "resolved").length
  derived += 1
  return {
    ...base,
    id: `7c2b7a86-2d2f-4e75-9fbf-4c3e2f8a${String(derived).padStart(4, "1")}`,
    slug,
    name: `Merged ${slug}`,
    path: `design/${slug}.svg`,
    specSlug: null,
    status: {
      state: "in_review",
      label: open > 0 ? `v3 in review · ${open} open` : "v3 in review",
      tone: "amber",
    },
    comments,
    openComments: open,
    counts: { open, resolved: comments.length - open },
    versions: base.versions.map((v) => ({
      ...v,
      branch: `agent/design-${slug}-v${v.number}`,
      hasContent: false,
      sizeBytes: 0,
      pullRequest: v.number === 3 ? { ...MERGED, headSha: v.headSha } : null,
    })),
  }
}

/** A design of its own in review with its pull request open (no stored file), in `repo`. */
function inReview(slug: string, repo: string): DesignDetail {
  const merged = mergedUnaccepted(slug)
  return {
    ...merged,
    repo,
    name: `Open ${slug} in ${repo}`,
    versions: merged.versions.map((v) => ({
      ...v,
      pullRequest:
        v.number === 3
          ? {
              number: 77,
              url: `https://github.com/${repo}/pull/77`,
              state: "open",
              mergedAt: null,
              headSha: v.headSha,
            }
          : null,
    })),
  }
}

/** A design with no version yet: the agent is drafting v1. */
function drafting(slug: string): DesignDetail {
  derived += 1
  return {
    ...mergedUnaccepted(slug),
    id: `7c2b7a86-2d2f-4e75-9fbf-4c3e2f8b${String(derived).padStart(4, "1")}`,
    name: `Drafting ${slug}`,
    status: { state: "drafting", label: "agent drafting v1", tone: "blue" },
    newestVersion: null,
    versions: [],
  }
}

describe("Approvals: design reviews", () => {
  it("Approvals shows proposals, the pipeline section and, below them, Design reviews with Open design", async () => {
    const hq = hqWith([designFixture()], {
      proposals: [proposalFixture({ id: "p-1", title: "Tone of voice" })],
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    await app.findByRole("article", { name: "Tone of voice" })
    const pipeline = await app.findByRole("region", { name: /From the pipeline/ })
    const region = await reviews(app)
    // Needs you, the pipeline, Design reviews, then Recently decided: one fragment, in this order.
    const order = [
      app.getByRole("region", { name: /Needs you/ }),
      pipeline,
      region,
      app.getByRole("region", { name: /Recently decided/ }),
    ]
    for (let i = 0; i < order.length - 1; i++) {
      expect(
        (order[i] as HTMLElement).compareDocumentPosition(order[i + 1] as HTMLElement) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }
    const card = within(region).getByRole("article", { name: "Onboarding checklist, v3 is ready" })
    expect(card.textContent).toContain("4 comments addressed, 1 waiting for you.")
    expect(within(card).getByRole("link", { name: "Open design" }).getAttribute("href")).toBe(
      "/app/designs/onboarding-checklist?v=3",
    )
    expect(within(region).queryByRole("button", { name: /accept/i })).toBeNull()
  })

  it("lists only the designs that wait for the founder, newest version in each link", async () => {
    const hq = hqWith([designFixture(), mergedUnaccepted("gone-by"), drafting("not-yet")])
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await reviews(app)
    expect(
      within(region)
        .getAllByRole("article")
        .map((a) => a.querySelector("h3")?.textContent),
    ).toEqual(["Onboarding checklist, v3 is ready"])
    expect(region.querySelector("h2")?.textContent).toBe("Design reviews1")
  })

  it("reads the detail of the designs in review only: a drafting design costs one list read and no more", async () => {
    const hq = hqWith([designFixture(), drafting("not-yet")])
    const app = await renderApp({ path: "/app/approvals", hq })
    await reviews(app)
    const paths = hq.sent.map((s) => s.path).filter((p) => p.startsWith("/v1/designs"))
    expect(paths.sort()).toEqual(["/v1/designs", `/v1/designs/${designFixture().id}`])
  })

  it("two designs sharing a slug in two repos both show: each detail is read by id, not by slug", async () => {
    const mine = inReview("shared", "acme/web")
    const theirs = inReview("shared", "acme/other")
    const hq = hqWith([mine, theirs])
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await reviews(app)
    await waitFor(() => expect(within(region).getAllByRole("article")).toHaveLength(2))
    expect(within(region).queryByRole("alert")).toBeNull()
    const paths = hq.sent.map((s) => s.path).filter((p) => p.startsWith("/v1/designs/"))
    expect(paths.sort()).toEqual([`/v1/designs/${mine.id}`, `/v1/designs/${theirs.id}`].sort())
  })

  it("a design merged without acceptance is not listed and not counted in the badge", async () => {
    const hq = hqWith([mergedUnaccepted("merged-one")], {
      factoryStatus: factoryStatusFixture({ pendingProposals: 0, work: null }),
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await reviews(app)
    expect(within(region).getByText("No design waits for you")).toBeTruthy()
    await waitFor(() => expect(navApprovals(app).textContent).toBe("Approvals"))
  })

  it("with no design waiting the section says so and shows no count", async () => {
    const app = await renderApp({ path: "/app/approvals", hq: hqWith([]) })
    const region = await reviews(app)
    expect(within(region).getByText("No design waits for you")).toBeTruthy()
    expect(region.querySelector("h2 span")).toBeNull()
  })

  it("the Approvals badge is 3 + 4 + 1 = 8 and 99+ above 99", async () => {
    const hq = hqWith([designFixture()], {
      workBoard: boardOfFour(),
      factoryStatus: factoryStatusFixture({
        pendingProposals: 3,
        work: workCountsOf(boardOfFour(), workItemsFixture()),
        designs: { waitingForYou: 1 },
      }),
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    await waitFor(() => expect(navApprovals(app).textContent).toBe("Approvals8"))
    // One app at a time: a second render would add a second Primary navigation to the document.
    app.unmount()

    const many = hqWith([designFixture()], {
      factoryStatus: factoryStatusFixture({
        pendingProposals: 98,
        work: null,
        designs: { waitingForYou: 1 },
      }),
    })
    const big = await renderApp({ path: "/app/digest", hq: many })
    // 98 + 1 = 99: no cap yet; one more crosses it.
    await waitFor(() => expect(navApprovals(big).textContent).toBe("Approvals99"))
    many.state.factoryStatus = factoryStatusFixture({
      pendingProposals: 99,
      work: null,
      designs: { waitingForYou: 1 },
    })
    await big.queryClient.invalidateQueries({ queryKey: ["factory-status"] })
    await waitFor(() => expect(navApprovals(big).textContent).toBe("Approvals99+"))
  })

  it("the designs count joins no other nav item: only Approvals carries a count", async () => {
    const hq = hqWith([designFixture()], {
      factoryStatus: factoryStatusFixture({
        pendingProposals: 2,
        work: null,
        designs: { waitingForYou: 1 },
      }),
    })
    const app = await renderApp({ path: "/app/digest", hq })
    await waitFor(() => expect(navApprovals(app).textContent).toBe("Approvals3"))
    const nav = app.getByRole("navigation", { name: "Primary" })
    for (const link of within(nav).getAllByRole("link")) {
      if (/Approvals/.test(link.textContent ?? "")) continue
      expect(link.textContent, link.getAttribute("href") ?? "").toMatch(/^[A-Za-z& ]+$/)
    }
    expect(within(nav).getByRole("link", { name: "Designs" }).textContent).toBe("Designs")
  })

  it("an hq that sends no designs block counts it as 0", async () => {
    const hq = hqWith([designFixture()], {
      factoryStatus: factoryStatusFixture({
        pendingProposals: 2,
        work: null,
        designs: { waitingForYou: 1 },
      }),
    })
    const real = hq.fetch
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reply = await real(input, init)
      if (!urlOf(input).startsWith("/v1/factory/status")) return reply
      const { designs: _dropped, ...body } = (await reply.json()) as Record<string, unknown>
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const app = await renderApp({ path: "/app/digest", hq })
    await waitFor(() => expect(navApprovals(app).textContent).toBe("Approvals2"))
  })

  it("a failing design read shows an error block only in its section and leaves proposals usable", async () => {
    const hq = createFakeHq({ proposals: [proposalFixture({ id: "p-1", title: "Tone of voice" })] })
    const real = hq.fetch
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (urlOf(input).startsWith("/v1/designs")) {
        return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      }
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/approvals", hq })
    const proposal = await app.findByRole("article", { name: "Tone of voice" })
    const region = await reviews(app)
    expect((await within(region).findByRole("alert")).textContent).toContain("hq had a problem")
    expect(within(app.getByRole("region", { name: /Needs you/ })).queryByRole("alert")).toBeNull()
    await app.user.click(within(proposal).getByRole("button", { name: "Approve" }))
    await waitFor(() =>
      expect(posts(hq).map((p) => p.path)).toEqual(["/v1/proposals/p-1/decision"]),
    )
  })

  it("a failing detail read of one design fails the section, not the page", async () => {
    const hq = hqWith([designFixture()])
    const real = hq.fetch
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/^\/v1\/designs\/[^/?]+(\?|$)/.test(urlOf(input))) {
        return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      }
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await reviews(app)
    expect(await within(region).findByRole("alert")).toBeTruthy()
    expect(await app.findByRole("region", { name: /From the pipeline/ })).toBeTruthy()
  })

  it("a spec refinement proposal appears among the proposals with kind spec and its full text and is approved with the Phase 3 buttons", async () => {
    const text = [
      "Outcome: A new workspace sees a short checklist on first load.",
      "",
      "Planned steps:",
      ...Array.from({ length: 12 }, (_, i) => `${i + 1}. Step ${i + 1} of the spec, read whole`),
    ].join("\n")
    const hq = createFakeHq({
      proposals: [
        proposalFixture({
          id: "spec-1",
          kind: "spec",
          slug: "checklist",
          title: "Refine checklist",
          body: { text },
        }),
      ],
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    const card = await app.findByRole("article", { name: "Refine checklist" })
    expect(card.textContent).toContain("proposal · spec")
    expect(card.textContent).toContain("12. Step 12 of the spec, read whole")
    await app.user.click(within(card).getByRole("button", { name: "Approve" }))
    await waitFor(() =>
      expect(posts(hq).map((p) => [p.method, p.path])).toEqual([
        ["POST", "/v1/proposals/spec-1/decision"],
      ]),
    )
  })

  it("a design name of <img onerror> renders as text", async () => {
    const hq = hqWith([designFixture({ name: HOSTILE })])
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await reviews(app)
    const card = await within(region).findByRole("article")
    expect(within(card).getByRole("heading").textContent).toBe(`${HOSTILE}, v3 is ready`)
    expect(region.querySelector("img, script")).toBeNull()
    expect(region.querySelector("a[href^='javascript']")).toBeNull()
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("sends no write on load, focus, visibility or retry, and has no inline style or a11y violation", async () => {
    const hq = hqWith([designFixture()], {
      proposals: [proposalFixture({ id: "p-1", title: "Tone of voice" })],
      workBoard: boardOfFour(),
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    await reviews(app)
    fireEvent.focus(window)
    fireEvent(document, new Event("visibilitychange"))
    fireEvent(window, new Event("online"))
    await app.queryClient.invalidateQueries({ queryKey: ["designs"] })
    await app.queryClient.invalidateQueries({ queryKey: ["work"] })
    expect(posts(hq)).toEqual([])
    expect(app.container.querySelector("[style]")).toBeNull()
    for (const control of within(await reviews(app)).getAllByRole("link")) {
      expect(control.className).toContain("min-h-touch")
    }
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("a design whose newest version is merged unaccepted but asks the founder still waits", async () => {
    const asking = mergedUnaccepted("asks-founder", [
      { ...(designFixture().comments[2] as DesignDetail["comments"][number]), number: 1 },
    ])
    const app = await renderApp({ path: "/app/approvals", hq: hqWith([asking]) })
    const region = await reviews(app)
    expect(within(region).getAllByRole("article")).toHaveLength(1)
  })
})
