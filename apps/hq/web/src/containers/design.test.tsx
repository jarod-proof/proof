// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { QueryClient } from "@tanstack/react-query"
import { fireEvent, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { DesignDetail, DesignVersion } from "../api/schemas"
import { failOnce } from "../test/fail-once"
import { createFakeHq, type FakeHq, urlOf } from "../test/fake-hq"
import {
  checklistSvg,
  DESIGN_IDS,
  DESIGN_SHAS,
  designFilesFixture,
  designsFixture,
  mockDesignFilesFixture,
  mockDesignsFixture,
  NOTES_HTML,
} from "../test/fixtures"
import { renderApp } from "../test/render"

type App = Awaited<ReturnType<typeof renderApp>>

const WORK_REPO = "acme/web"
const mockHq = (designs: DesignDetail[] = mockDesignsFixture()) =>
  createFakeHq({
    designs,
    designFiles: filesFor(designs, { ...mockDesignFilesFixture(), ...designFilesFixture() }),
  })
const SHA3 = DESIGN_SHAS.checklist.v3
const SHA7 = SHA3.slice(0, 7)
const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script> [a](javascript:alert(3))'

const posts = (hq: FakeHq) => hq.sent.filter((s) => s.method !== "GET")
const reads = (hq: FakeHq, re: RegExp) =>
  hq.sent.filter((s) => s.method === "GET" && re.test(s.path))

/** Hold every POST until `release()`, so a test can look at the screen mid-request. */
function holdPosts(hq: FakeHq): { release(): void; reached(): number } {
  let release = () => {}
  let reached = 0
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const real = hq.fetch
  hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      reached += 1
      await gate
    }
    return real(input, init)
  }) as typeof fetch
  return { release, reached: () => reached }
}

/** The page's own content (the sidebar has its own buttons and links). */
async function page(app: App, name?: string | RegExp) {
  await app.findByRole("heading", { level: 1, name: name ?? /./ })
  return within(app.container.querySelector("main") as HTMLElement)
}

async function open(path: string, hq: FakeHq = createFakeHq()) {
  const app = await renderApp({ path, hq })
  const main = await page(app, "Onboarding checklist")
  return { app, hq, main }
}

/** The stored files of exactly the designs given. */
const filesFor = (designs: DesignDetail[], files = mockDesignFilesFixture()) =>
  Object.fromEntries(designs.map((d) => [d.id, files[d.id] ?? {}]))

/** hasContent and sizeBytes follow the files given (the fake refuses a state that disagrees). */
const sized = (
  designs: DesignDetail[],
  files: Record<string, Record<number, string | null>>,
): DesignDetail[] =>
  designs.map((d) => ({
    ...d,
    versions: d.versions.map((v) => {
      const file = files[d.id]?.[v.number] ?? null
      return {
        ...v,
        hasContent: file !== null,
        sizeBytes: file === null ? 0 : new TextEncoder().encode(file).length,
      }
    }),
  }))

/** A fake whose designs are changed by `change` (the state stays one hq could hold). */
function fakeWith(change: (d: DesignDetail[]) => DesignDetail[], files = designFilesFixture()) {
  return createFakeHq({ designs: sized(change(designsFixture()), files), designFiles: files })
}
const mapVersion = (
  design: DesignDetail,
  n: number,
  patch: Partial<DesignVersion>,
): DesignDetail => ({
  ...design,
  versions: design.versions.map((v) => (v.number === n ? { ...v, ...patch } : v)),
})
const placeRect = (el: HTMLElement) =>
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 400,
    height: 440,
    right: 400,
    bottom: 440,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })

describe("the Design workspace", () => {
  it("shows the header with the path and branch of v3, the version group with v3 pressed, Compare with v2 and Accept v3", async () => {
    const { main } = await open("/app/designs/onboarding-checklist")
    expect(
      main.getByText(
        "design/onboarding-checklist.svg · branch agent/design-onboarding-checklist-v3",
      ),
    ).toBeTruthy()
    const group = main.getByRole("group", { name: "Versions" })
    expect(within(group).getByRole("button", { name: "v3" }).getAttribute("aria-pressed")).toBe(
      "true",
    )
    expect(
      within(group)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["v1", "v2", "v3"])
    expect(main.getByRole("button", { name: "Compare with v2" })).toBeTruthy()
    expect(main.getByRole("button", { name: "Accept v3" })).toBeTruthy()
  })

  it("the file nav lists four files with statuses 'v3 in review · 1 open', 'accepted', 'agent drafting v1', 'accepted' in their tones", async () => {
    const hq = createFakeHq({
      designs: mockDesignsFixture(),
      designFiles: mockDesignFilesFixture(),
    })
    const { main } = await open("/app/designs/onboarding-checklist", hq)
    const nav = main.getByRole("navigation", { name: "Design files" })
    const rows = within(nav)
      .getAllByRole("link")
      .map((a) => [
        a.querySelector(".font-mono")?.textContent,
        a.querySelector("[data-status]")?.textContent,
        /text-(solar|success|primary)/.exec(a.querySelector("[data-status]")?.className ?? "")?.[0],
      ])
    expect(rows).toEqual([
      ["onboarding-checklist.svg", "v3 in review · 1 open", "text-solar"],
      ["checkout-summary.svg", "accepted", "text-success"],
      ["settings-billing.html", "agent drafting v1", "text-primary"],
      ["empty-states.md", "accepted", "text-success"],
    ])
  })

  it("lists the seed's two designs by default", async () => {
    const { main } = await open("/app/designs/onboarding-checklist")
    const nav = main.getByRole("navigation", { name: "Design files" })
    expect(
      within(nav)
        .getAllByRole("link")
        .map((a) => a.querySelector(".font-mono")?.textContent),
    ).toEqual(["onboarding-checklist.svg", "onboarding-notes.html"])
  })

  it("the comments panel reads '4 resolved · 1 open' and shows five threads with the mock's texts, the agent reply, Resolved in v3 and Waiting for you", async () => {
    const { main } = await open("/app/designs/onboarding-checklist")
    const aside = main.getByRole("complementary", { name: "Comments" })
    expect(within(aside).getByText("4 resolved · 1 open")).toBeTruthy()
    const threads = within(aside).getAllByRole("listitem", { name: /^Comment \d$/ })
    expect(threads).toHaveLength(5)
    expect(threads.map((t) => within(t).getByTestId("comment-body").textContent)).toEqual([
      "The title is too long. Can it fit on one line at this width?",
      "Progress should be a bar, not only text.",
      'Why do "Set autonomy level" and "Run your first fix" look like every other row?',
      "The button should say what happens next.",
      "Checkbox contrast is too low.",
    ])
    expect(threads.map((t) => within(t).getByTestId("comment-status").textContent)).toEqual([
      "Resolved in v3",
      "Resolved in v3",
      "Waiting for you",
      "Resolved in v3",
      "Resolved in v3",
    ])
    expect(within(threads[0] as HTMLElement).getByTestId("reply-body").textContent).toBe(
      'Shortened to "Finish setup". Fixed in v3.',
    )
    expect(within(threads[0] as HTMLElement).getByText("agent")).toBeTruthy()
  })

  it("pins sit on the 5 percent grid at the mock's anchors and are labelled 'Comment 3, open'", async () => {
    const { main } = await open("/app/designs/onboarding-checklist")
    const preview = within(main.getByRole("region", { name: "Preview" }))
    const at = (name: string) => {
      const cls = preview.getByRole("button", { name }).className
      return [/left-\[(\d+)%\]/.exec(cls)?.[1], /top-\[(\d+)%\]/.exec(cls)?.[1]]
    }
    expect(at("Comment 1, resolved")).toEqual(["90", "10"])
    expect(at("Comment 2, resolved")).toEqual(["95", "20"])
    expect(at("Comment 3, open")).toEqual(["95", "70"])
    expect(at("Comment 4, resolved")).toEqual(["5", "95"])
    expect(at("Comment 5, resolved")).toEqual(["5", "45"])
  })

  it("loads the file of the newest version as an image, and names the sha it shows", async () => {
    const { main, hq } = await open("/app/designs/onboarding-checklist")
    const img = await main.findByRole("img", { name: "Onboarding checklist v3" })
    expect(img.getAttribute("src")).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(checklistSvg(3))}`,
    )
    expect(main.getByText(`Preview of v3 at ${SHA7}`)).toBeTruthy()
    expect(reads(hq, /\/versions\/3$/)).toHaveLength(1)
  })

  it("clicking a version loads it and its branch", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "v2" }))
    await waitFor(() =>
      expect(
        main.getByText(
          "design/onboarding-checklist.svg · branch agent/design-onboarding-checklist-v2",
        ),
      ).toBeTruthy(),
    )
    expect(main.getByRole("button", { name: "v2" }).getAttribute("aria-pressed")).toBe("true")
    const img = await main.findByRole("img", { name: "Onboarding checklist v2" })
    expect(img.getAttribute("src")).toContain(encodeURIComponent(checklistSvg(2).slice(0, 60)))
    expect(reads(hq, /\/versions\/2$/)).toHaveLength(1)
    expect(app.router.state.location.search).toEqual({ v: 2 })
    // v2 has no recorded pull request: Accept reads why
    expect((main.getByRole("button", { name: "Accept v2" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it("opens at the version in ?v=", async () => {
    const app = await renderApp({ path: "/app/designs/onboarding-checklist?v=1" })
    const main = await page(app, "Onboarding checklist")
    expect(main.getByRole("button", { name: "v1" }).getAttribute("aria-pressed")).toBe("true")
    expect(main.queryByRole("button", { name: /Compare with/ })).toBeNull()
  })

  it("falls back to the newest version for a ?v= that does not exist", async () => {
    const app = await renderApp({ path: "/app/designs/onboarding-checklist?v=9" })
    const main = await page(app, "Onboarding checklist")
    expect(main.getByRole("button", { name: "v3" }).getAttribute("aria-pressed")).toBe("true")
  })
})

describe("comments", () => {
  it("Send with a placed pin sends one POST with body and anchor (and the version looked at); without a pin no anchor; an empty body sends nothing", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await main.findByRole("img", { name: "Onboarding checklist v3" })
    const box = main.getByRole("textbox", { name: "Comment or ask the design agent" })
    // an empty body sends nothing
    await app.user.click(main.getByRole("button", { name: "Send" }))
    expect(posts(hq)).toHaveLength(0)
    // a placed pin travels with the comment
    const place = main.getByRole("button", { name: "Place a pin" })
    placeRect(place)
    fireEvent.click(place, { clientX: 100, clientY: 110, detail: 1 })
    expect(main.getByText("Pin placed at 25%, 25%")).toBeTruthy()
    await app.user.type(box, "  The bar looks off  ")
    await app.user.click(main.getByRole("button", { name: "Send" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]).toMatchObject({
      method: "POST",
      path: `/v1/designs/${DESIGN_IDS.checklist}/comments`,
      body: { body: "The bar looks off", anchor: { x: 25, y: 25 }, versionNumber: 3 },
    })
    // the new comment is in the list and the box and pin are clear
    await within(main.getByRole("complementary", { name: "Comments" })).findByRole("listitem", {
      name: "Comment 6",
    })
    expect((box as HTMLInputElement).value).toBe("")
    expect(main.queryByText(/Pin placed at/)).toBeNull()
    // without a pin: no anchor
    await app.user.type(box, "One more")
    await app.user.click(main.getByRole("button", { name: "Send" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(2))
    expect(posts(hq)[1]?.body).toEqual({ body: "One more", versionNumber: 3 })
  })

  it("a pin placed on one version is not carried to another", async () => {
    const { app, main } = await open("/app/designs/onboarding-checklist")
    await main.findByRole("img", { name: "Onboarding checklist v3" })
    const place = main.getByRole("button", { name: "Place a pin" })
    placeRect(place)
    fireEvent.click(place, { clientX: 100, clientY: 110, detail: 1 })
    expect(main.getByText("Pin placed at 25%, 25%")).toBeTruthy()
    await app.user.click(main.getByRole("button", { name: "v2" }))
    await main.findByRole("img", { name: "Onboarding checklist v2" })
    expect(main.queryByText(/Pin placed at/)).toBeNull()
    expect(main.queryByTestId("draft-pin")).toBeNull()
  })

  it("a founder's reply is a comment with replyToCommentId, with no anchor and no version, and never the agent's reply", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    const thread = main.getByRole("listitem", { name: "Comment 3" })
    await app.user.type(
      within(thread).getByRole("textbox", { name: "Reply to comment 3" }),
      " Yes please ",
    )
    await app.user.click(within(thread).getByRole("button", { name: "Send reply" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]).toMatchObject({
      method: "POST",
      path: `/v1/designs/${DESIGN_IDS.checklist}/comments`,
      body: { body: "Yes please", replyToCommentId: DESIGN_IDS.comments[2] },
    })
    expect(Object.keys(posts(hq)[0]?.body as object).sort()).toEqual(["body", "replyToCommentId"])
    expect(hq.sent.some((s) => s.path.endsWith("/replies"))).toBe(false)
    // once the founder answered, the thread is open again and the reply box is gone
    await waitFor(() =>
      expect(
        within(main.getByRole("listitem", { name: "Comment 3" })).getByTestId("comment-status")
          .textContent,
      ).toBe("Open"),
    )
    expect(
      within(main.getByRole("listitem", { name: "Comment 3" })).queryByRole("textbox"),
    ).toBeNull()
  })

  it("Resolve and Reopen send one POST each", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Resolve comment 3" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]).toMatchObject({
      path: `/v1/design-comments/${DESIGN_IDS.comments[2]}/resolution`,
      body: { resolved: true },
    })
    await app.user.click(await main.findByRole("button", { name: "Reopen comment 3" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(2))
    expect(posts(hq)[1]?.body).toEqual({ resolved: false })
    await main.findByRole("button", { name: "Resolve comment 3" })
  })

  it("resolving never changes whether Accept is offered", async () => {
    const { app, main } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Resolve comment 3" }))
    await main.findByRole("button", { name: "Reopen comment 3" })
    expect((main.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it("keeps a 100 000 character comment inside its card with Send in reach", async () => {
    const long = "word ".repeat(20_000)
    const hq = fakeWith((d) => [
      {
        ...(d[0] as DesignDetail),
        comments: (d[0] as DesignDetail).comments.map((c, i) =>
          i === 0 ? { ...c, body: long } : c,
        ),
      },
      ...d.slice(1),
    ])
    const { main } = await open("/app/designs/onboarding-checklist", hq)
    const body = within(main.getByRole("listitem", { name: "Comment 1" })).getByTestId(
      "comment-body",
    )
    expect(body.textContent).toHaveLength(long.length)
    expect(body.className).toContain("wrap-anywhere")
    expect(main.getByRole("textbox", { name: "Comment or ask the design agent" })).toBeTruthy()
    expect(main.getByRole("button", { name: "Send" })).toBeTruthy()
  })

  it("shows a hostile comment and reply as text", async () => {
    const hq = fakeWith((d) => [
      {
        ...(d[0] as DesignDetail),
        comments: (d[0] as DesignDetail).comments.map((c, i) =>
          i === 0
            ? { ...c, body: HOSTILE, replies: c.replies.map((r) => ({ ...r, body: HOSTILE })) }
            : c,
        ),
      },
      ...d.slice(1),
    ])
    const { main, app } = await open("/app/designs/onboarding-checklist", hq)
    const thread = main.getByRole("listitem", { name: "Comment 1" })
    expect(within(thread).getByTestId("comment-body").textContent).toBe(HOSTILE)
    expect(within(thread).getByTestId("reply-body").textContent).toBe(HOSTILE)
    expect(
      app.container.querySelector("main [onerror], main script, main a[href^='javascript']"),
    ).toBeNull()
  })

  it("shows a hostile design name as text in the heading", async () => {
    const hq = fakeWith((d) => [{ ...(d[0] as DesignDetail), name: HOSTILE }, ...d.slice(1)])
    const app = await renderApp({ path: "/app/designs/onboarding-checklist", hq })
    const main = await page(app, HOSTILE)
    expect(main.getByRole("heading", { level: 1 }).textContent).toBe(HOSTILE)
    expect(app.container.querySelector("[onerror], script, a[href^='javascript']")).toBeNull()
  })
})

describe("Accept", () => {
  it("asks for confirmation naming the first 7 characters of the head sha and sends exactly one POST with versionNumber and headSha", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Accept v3" }))
    expect(posts(hq)).toHaveLength(0)
    expect(
      main.getByText(
        `This records your decision. Nothing is merged; check on GitHub that the pull request head is ${SHA7}, then merge it there.`,
      ),
    ).toBeTruthy()
    expect(
      main.queryByRole("group", { name: "Accept v3" })?.querySelector("input, textarea"),
    ).toBeNull()
    const confirm = main.getByRole("button", { name: `Accept v3 at ${SHA7}` })
    await app.user.click(confirm)
    await app.user.click(confirm).catch(() => {})
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]).toMatchObject({
      method: "POST",
      path: `/v1/designs/${DESIGN_IDS.checklist}/accept`,
      body: { versionNumber: 3, headSha: SHA3 },
    })
    expect(Object.keys(posts(hq)[0]?.body as object).sort()).toEqual(["headSha", "versionNumber"])
    // the screen reads the acceptance, and nothing else was written
    await main.findByText(`Accepted by Founder for ${SHA7}; merge it on GitHub`)
    expect(main.queryByRole("button", { name: /^Accept v3/ })).toBeNull()
    expect(main.getByRole("link", { name: "Pull request #214" }).getAttribute("href")).toBe(
      "https://github.com/acme/web/pull/214",
    )
    expect(posts(hq)).toHaveLength(1)
  })

  it("sends one request for two quick clicks", async () => {
    const hq = createFakeHq()
    const held = holdPosts(hq)
    const { app, main } = await open("/app/designs/onboarding-checklist", hq)
    await app.user.click(main.getByRole("button", { name: "Accept v3" }))
    const confirm = main.getByRole("button", { name: `Accept v3 at ${SHA7}` })
    await Promise.all([app.user.click(confirm), app.user.click(confirm)])
    await waitFor(() => expect(held.reached()).toBe(1))
    held.release()
    await main.findByText(/^Accepted by Founder/)
    expect(held.reached()).toBe(1)
  })

  it("answers a 409 with 'The version changed since you looked. Look again.' and reads the design again", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Accept v3" }))
    // the agent records v3 again at a new head while the founder looks at the old one
    const fresh = "5d".repeat(20)
    hq.state.designs = hq.state.designs.map((d) =>
      d.slug === "onboarding-checklist"
        ? mapVersion(d, 3, {
            headSha: fresh,
            pullRequest: d.versions[2]?.pullRequest && {
              ...d.versions[2].pullRequest,
              headSha: fresh,
            },
          })
        : d,
    )
    const before = reads(hq, /^\/v1\/designs\/onboarding-checklist$/).length
    await app.user.click(main.getByRole("button", { name: `Accept v3 at ${SHA7}` }))
    await main.findByText("The version changed since you looked. Look again.")
    expect(posts(hq)).toHaveLength(1)
    await waitFor(() =>
      expect(reads(hq, /^\/v1\/designs\/onboarding-checklist$/).length).toBeGreaterThan(before),
    )
    // looking again shows the new head
    await waitFor(() =>
      expect(main.getByText(`Preview of v3 at ${fresh.slice(0, 7)}`)).toBeTruthy(),
    )
  })

  it("is disabled with its reason without an open pull request", async () => {
    const hq = fakeWith((d) => [
      mapVersion(d[0] as DesignDetail, 3, { pullRequest: null }),
      ...d.slice(1),
    ])
    const { main, app } = await open("/app/designs/onboarding-checklist", hq)
    const accept = main.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement
    expect(accept.disabled).toBe(true)
    expect(main.getByText("No open pull request is recorded for this version.")).toBeTruthy()
    await app.user.click(accept)
    expect(posts(hq)).toHaveLength(0)
  })

  it("is disabled when the pull request moved, and the preview says which head it shows", async () => {
    const moved = "9f".repeat(20)
    const hq = fakeWith((d) => {
      const base = d[0] as DesignDetail
      const pr = base.versions[2]?.pullRequest
      return [
        mapVersion(base, 3, { moved: true, pullRequest: pr && { ...pr, headSha: moved } }),
        ...d.slice(1),
      ]
    })
    const { main } = await open("/app/designs/onboarding-checklist", hq)
    expect((main.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(
      main.getByText(
        "The pull request moved since this version was recorded; ask the agent to record it again",
      ),
    ).toBeTruthy()
    expect(
      main.getByText(
        `Preview is of ${SHA7}; the pull request moved to ${moved.slice(0, 7)}. The pull request on GitHub is the source of truth.`,
      ),
    ).toBeTruthy()
  })

  it("shows a version merged at a head nobody accepted as merged without acceptance: no Accept, and the design still reads in review", async () => {
    const hq = fakeWith((d) => {
      const base = d[0] as DesignDetail
      const pr = base.versions[2]?.pullRequest
      return [
        mapVersion(base, 3, {
          moved: true,
          pullRequest: pr && {
            ...pr,
            state: "merged",
            mergedAt: "2026-11-17T11:00:00.000Z",
            headSha: "8e".repeat(20),
          },
        }),
        ...d.slice(1),
      ]
    })
    const { main } = await open("/app/designs/onboarding-checklist", hq)
    expect(main.queryByRole("button", { name: /Accept v3/ })).toBeNull()
    expect(
      main.getByText(
        "The pull request was merged on GitHub at a head you never accepted. It was merged without your acceptance.",
      ),
    ).toBeTruthy()
    expect(main.getByText("v3 in review · 1 open")).toBeTruthy()
  })

  it("reads 'Merged' for an accepted version whose pull request merged", async () => {
    const hq = mockHq()
    const app = await renderApp({ path: "/app/designs/checkout-summary", hq })
    const main = await page(app, "Checkout summary")
    expect(main.getByText(/^Accepted by Founder for f6f6f6f/)).toBeTruthy()
    expect(main.getByText("Merged")).toBeTruthy()
    expect(main.queryByRole("button", { name: /^Accept/ })).toBeNull()
  })
})

describe("Request design", () => {
  it("is there with designs present and sends one POST, with the repo, and opens the new design", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Request design" }))
    await app.user.type(main.getByLabelText("Name"), "Settings billing")
    await app.user.selectOptions(main.getByLabelText("File type"), "html")
    await app.user.type(main.getByLabelText("Brief"), "The billing page.")
    await app.user.click(main.getByRole("button", { name: "Send request" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]).toMatchObject({
      method: "POST",
      path: "/v1/designs",
      body: {
        name: "Settings billing",
        slug: "settings-billing",
        extension: "html",
        repo: WORK_REPO,
        brief: "The billing page.",
      },
    })
    await waitFor(() =>
      expect(app.router.state.location.pathname).toBe("/designs/settings-billing"),
    )
    const next = await page(app, "Settings billing")
    expect(next.getAllByText("agent drafting v1").length).toBeGreaterThan(0)
    expect(
      next.getByText("Waiting for the agent. Ask it in Slack to pick up open requests."),
    ).toBeTruthy()
    expect(posts(hq)).toHaveLength(1)
  })

  it("shows a refusal and stays where it is", async () => {
    const { app, main, hq } = await open("/app/designs/onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Request design" }))
    await app.user.type(main.getByLabelText("Name"), "Dup")
    await app.user.clear(main.getByLabelText("Slug"))
    await app.user.type(main.getByLabelText("Slug"), "onboarding-checklist")
    await app.user.click(main.getByRole("button", { name: "Send request" }))
    await main.findByText(/A design with this slug already exists in this repo/)
    expect(posts(hq)).toHaveLength(1)
    expect(app.router.state.location.pathname).toBe("/designs/onboarding-checklist")
  })
})

describe("/designs", () => {
  it("replaces itself with the first design in review", async () => {
    const hq = fakeWith((d) => [{ ...(d[1] as DesignDetail) }, { ...(d[0] as DesignDetail) }])
    // notes is first and in review: it wins
    const app = await renderApp({ path: "/app/designs", hq })
    await page(app, "Onboarding notes")
    expect(app.router.state.location.pathname).toBe("/designs/onboarding-notes")
    expect(app.router.history.length).toBe(1)
  })

  it("replaces itself with the first design when none is in review", async () => {
    const hq = mockHq(mockDesignsFixture().slice(1))
    const app = await renderApp({ path: "/app/designs", hq })
    await page(app, "Checkout summary")
    expect(app.router.state.location.pathname).toBe("/designs/checkout-summary")
  })

  it("picks the in-review design past an accepted first one", async () => {
    const hq = mockHq(
      mockDesignsFixture()
        .slice(1)
        .concat(designsFixture()[1] as DesignDetail),
    )
    const app = await renderApp({ path: "/app/designs", hq })
    await page(app, "Onboarding notes")
  })

  it("says 'No designs yet' with Request design, and sends one request with the board's repo", async () => {
    const hq = createFakeHq({ designs: [], designFiles: {} })
    const app = await renderApp({ path: "/app/designs", hq })
    const main = await page(app, "Designs")
    await main.findByText("No designs yet")
    await app.user.click(main.getByRole("button", { name: "Request design" }))
    await app.user.type(main.getByLabelText("Name"), "Pricing page")
    await app.user.click(main.getByRole("button", { name: "Send request" }))
    await waitFor(() => expect(posts(hq)).toHaveLength(1))
    expect(posts(hq)[0]?.body).toMatchObject({
      name: "Pricing page",
      slug: "pricing-page",
      extension: "svg",
      repo: WORK_REPO,
    })
    await page(app, "Pricing page")
    expect(app.router.state.location.pathname).toBe("/designs/pricing-page")
  })

  it("has no repository to request with when hq reports none, and says so", async () => {
    const hq = createFakeHq({ designs: [], designFiles: {} })
    hq.state.workBoard = { ...hq.state.workBoard, repos: [] }
    const app = await renderApp({ path: "/app/designs", hq })
    const main = await page(app, "Designs")
    await main.findByText("No designs yet")
    await waitFor(() =>
      expect(
        (main.getByRole("button", { name: "Request design" }) as HTMLButtonElement).disabled,
      ).toBe(true),
    )
    expect(main.getByText("No repository is set up yet.")).toBeTruthy()
  })
})

describe("Compare", () => {
  it("shows added and removed lines as plain text", async () => {
    const svg2 = checklistSvg(2)
    const hq = fakeWith((d) => d, {
      ...designFilesFixture(),
      [DESIGN_IDS.checklist]: {
        1: svg2,
        2: "alpha\nbeta\ngamma",
        3: "alpha\nBETA\ngamma\n<img src=x onerror=alert(1)>",
      },
    })
    const { app, main } = await open("/app/designs/onboarding-checklist", hq)
    await app.user.click(main.getByRole("button", { name: "Compare with v2" }))
    const region = await main.findByRole("region", { name: "Comparison v2 to v3" })
    const lines = [...region.querySelectorAll("li[data-kind]")].map((li) => [
      li.getAttribute("data-kind"),
      li.querySelector("[data-line]")?.textContent,
    ])
    expect(lines).toEqual([
      ["same", "alpha"],
      ["del", "beta"],
      ["add", "BETA"],
      ["same", "gamma"],
      ["add", "<img src=x onerror=alert(1)>"],
    ])
    expect(region.querySelector("img")).toBeNull()
    // and closes again
    await app.user.click(main.getByRole("button", { name: "Compare with v2" }))
    await main.findByRole("region", { name: "Preview" })
    expect(main.queryByRole("region", { name: "Comparison v2 to v3" })).toBeNull()
  })

  it("is a GitHub compare link when a file is not stored here", async () => {
    const app = await renderApp({ path: "/app/designs/onboarding-notes" })
    const main = await page(app, "Onboarding notes")
    await app.user.click(main.getByRole("button", { name: "Compare with v1" }))
    const link = await main.findByRole("link", { name: "Compare v1 and v2 on GitHub" })
    expect(link.getAttribute("href")).toBe(
      "https://github.com/acme/web/compare/agent/design-onboarding-notes-v1...agent/design-onboarding-notes-v2",
    )
  })
})

describe("preview modes", () => {
  it("renders svg as an img with a data url and no script, and the page has no iframe", async () => {
    const evil =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><title>x</title></svg>'
    const hq = fakeWith((d) => d, {
      ...designFilesFixture(),
      [DESIGN_IDS.checklist]: { 1: evil, 2: evil, 3: evil },
    })
    const { app, main } = await open("/app/designs/onboarding-checklist", hq)
    const img = await main.findByRole("img", { name: "Onboarding checklist v3" })
    expect(img.getAttribute("src")?.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true)
    const region = main.getByRole("region", { name: "Preview" })
    expect(region.querySelector("svg, script")).toBeNull()
    expect(app.container.querySelector("iframe, frame, object, embed")).toBeNull()
  })

  it("shows md and html as text with the file's <img onerror> literal, no pins and no way to place one", async () => {
    const md = "# Notes\n\n<img src=x onerror=alert(1)>"
    const base = designsFixture()
    const files = {
      ...designFilesFixture(),
      [DESIGN_IDS.notes]: { 1: `${NOTES_HTML}<img src=x onerror=alert(1)>`, 2: md },
    }
    const notes: DesignDetail = {
      ...(base[1] as DesignDetail),
      comments: [
        {
          ...(base[0] as DesignDetail).comments[0],
          id: DESIGN_IDS.comments[0] as string,
          anchor: { x: 5, y: 45 },
          versionNumber: 1,
          resolvedInVersion: null,
          state: "open",
          replies: [],
        } as DesignDetail["comments"][number],
      ],
      openComments: 1,
      counts: { open: 1, resolved: 0 },
      status: { state: "in_review", label: "v2 in review · 1 open", tone: "amber" },
    }
    const hq = createFakeHq({
      designs: sized([base[0] as DesignDetail, notes], files),
      designFiles: files,
    })
    const app = await renderApp({ path: "/app/designs/onboarding-notes?v=1", hq })
    const main = await page(app, "Onboarding notes")
    const pre = (await waitFor(() => {
      const el = main.getByRole("region", { name: "Preview" }).querySelector("pre")
      if (!el) throw new Error("no pre yet")
      return el
    })) as HTMLElement
    expect(pre.textContent).toBe(`${NOTES_HTML}<img src=x onerror=alert(1)>`)
    expect(main.getByText("Shown as source. Pins are available on svg designs.")).toBeTruthy()
    expect(app.container.querySelector("main img, main [onerror], iframe")).toBeNull()
    expect(main.queryByRole("button", { name: /^Comment \d, / })).toBeNull()
    expect(main.queryByRole("button", { name: "Place a pin" })).toBeNull()
    expect(main.getByText("Pinned at 5%, 45%")).toBeTruthy()
  })

  it("shows the fallback text and links for a version with no content", async () => {
    const app = await renderApp({ path: "/app/designs/onboarding-notes?v=2" })
    const main = await page(app, "Onboarding notes")
    expect(
      await main.findByText("Preview not available here. Open the file on GitHub."),
    ).toBeTruthy()
    expect(main.getByRole("link", { name: "Open the file on GitHub" }).getAttribute("href")).toBe(
      "https://github.com/acme/web/blob/agent/design-onboarding-notes-v2/design/onboarding-notes.html",
    )
    expect(app.container.querySelector("main img, main pre, iframe")).toBeNull()
    // a version with no stored file is never fetched
    expect(reads(app.hq, /\/versions\/2$/)).toHaveLength(0)
  })

  it("shows the pull request link in the fallback when one is recorded", async () => {
    const hq = fakeWith(
      (d) => [
        mapVersion(d[0] as DesignDetail, 3, { hasContent: false, sizeBytes: 0 }),
        ...d.slice(1),
      ],
      {
        ...designFilesFixture(),
        [DESIGN_IDS.checklist]: { 1: checklistSvg(1), 2: checklistSvg(2), 3: null },
      },
    )
    const { main } = await open("/app/designs/onboarding-checklist", hq)
    await main.findByText("Preview not available here. Open the file on GitHub.")
    expect(
      main.getByRole("link", { name: "Open the pull request on GitHub" }).getAttribute("href"),
    ).toBe("https://github.com/acme/web/pull/214")
  })

  it("shows a design with no version yet as 'agent drafting v1' and an empty preview", async () => {
    const hq = mockHq()
    const app = await renderApp({ path: "/app/designs/settings-billing", hq })
    const main = await page(app, "Settings billing")
    expect(main.getAllByText("agent drafting v1").length).toBeGreaterThan(0)
    expect(
      within(main.getByRole("region", { name: "Preview" })).getByText("Nothing to preview yet."),
    ).toBeTruthy()
    expect(main.queryByRole("group", { name: "Versions" })).toBeNull()
    expect(reads(hq, /\/versions\//)).toHaveLength(0)
  })

  it("says what a waiting request needs by how hq picks requests up: ask mode names Slack, dispatch mode says nothing", async () => {
    const asked = mockHq()
    const askedApp = await renderApp({ path: "/app/designs/settings-billing", hq: asked })
    const askedMain = await page(askedApp, "Settings billing")
    expect(
      askedMain.getByText("Waiting for the agent. Ask it in Slack to pick up open requests."),
    ).toBeTruthy()
    askedApp.unmount()

    const dispatched = mockHq()
    dispatched.state.factoryStatus = {
      ...dispatched.state.factoryStatus,
      intent: { ...dispatched.state.factoryStatus.intent, pickup: "dispatch" },
    } as typeof dispatched.state.factoryStatus
    const app = await renderApp({ path: "/app/designs/settings-billing", hq: dispatched })
    const main = await page(app, "Settings billing")
    expect(main.getAllByText("agent drafting v1").length).toBeGreaterThan(0)
    expect(main.queryByText(/Ask it in Slack/)).toBeNull()
    expect(main.queryByText(/Waiting for the agent/)).toBeNull()
  })

  it("says the file could not be read when its read fails, and reads it again on Retry", async () => {
    const hq = createFakeHq()
    failOnce(hq, "/v1/designs/onboarding-checklist/versions/2")
    const app = await renderApp({
      path: "/app/designs/onboarding-checklist",
      hq,
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })
    const main = await page(app, "Onboarding checklist")
    await main.findByRole("img", { name: "Onboarding checklist v3" })
    await app.user.click(main.getByRole("button", { name: "v2" }))
    const alert = await within(main.getByRole("region", { name: "Preview" })).findByRole("alert")
    expect(alert.textContent).toContain("hq had a problem")
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }))
    await main.findByRole("img", { name: "Onboarding checklist v2" })
    expect(posts(hq)).toHaveLength(0)
  })
})

describe("edges", () => {
  it("shows a loading state while hq is read", async () => {
    const hq = createFakeHq()
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const real = hq.fetch
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (urlOf(input).includes("/v1/designs")) await gate
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/designs/onboarding-checklist", hq })
    await waitFor(() => expect(app.getByText("Loading the design")).toBeTruthy())
    release()
    await page(app, "Onboarding checklist")
  })

  it("shows an error with Retry, and Retry only reads", async () => {
    const hq = createFakeHq()
    failOnce(hq, "/v1/designs/onboarding-checklist")
    const app = await renderApp({
      path: "/app/designs/onboarding-checklist",
      hq,
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toContain("hq had a problem")
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }))
    await page(app, "Onboarding checklist")
    expect(posts(hq)).toHaveLength(0)
  })

  it("says hq refused to start, from the gate, with no screen", async () => {
    const hq = createFakeHq()
    hq.state.caller = "refused"
    const app = await renderApp({ path: "/app/designs/onboarding-checklist", hq })
    expect(await app.findByText("hq refused to start")).toBeTruthy()
    expect(reads(hq, /^\/v1\/designs/)).toHaveLength(0)
  })

  it("shows a signed-in non-founder the gate's explanation and reads no design", async () => {
    const hq = createFakeHq()
    hq.state.caller = "non-founder"
    const app = await renderApp({ path: "/app/designs/onboarding-checklist", hq })
    expect(await app.findByText("Founders only")).toBeTruthy()
    expect(reads(hq, /^\/v1\/designs/)).toHaveLength(0)
  })

  it("shows a not-found state for a slug hq does not have, with a link back", async () => {
    const app = await renderApp({ path: "/app/designs/no-such-design" })
    expect(await app.findByText("Design not found")).toBeTruthy()
    expect(app.getByRole("link", { name: "Back to Designs" }).getAttribute("href")).toBe(
      "/app/designs",
    )
  })

  it("writes nothing on load, on focus or on retry", async () => {
    const { app, hq } = await open("/app/designs/onboarding-checklist")
    window.dispatchEvent(new Event("focus"))
    document.dispatchEvent(new Event("visibilitychange"))
    await app.queryClient.invalidateQueries()
    expect(posts(hq)).toHaveLength(0)
  })

  it("has no inline style, no iframe, every control min-h-touch and no accessibility violation", async () => {
    const { app, main } = await open("/app/designs/onboarding-checklist")
    await main.findByRole("img", { name: "Onboarding checklist v3" })
    await app.user.click(main.getByRole("button", { name: "Accept v3" }))
    await app.user.click(main.getByRole("button", { name: "Request design" }))
    expect(app.container.querySelector("[style]")).toBeNull()
    expect(app.container.querySelector("iframe")).toBeNull()
    const controls = (app.container.querySelector("main") as HTMLElement).querySelectorAll(
      "a, button, input, select, textarea",
    )
    expect(controls.length).toBeGreaterThan(20)
    for (const c of controls) expect(c.className, c.outerHTML).toContain("min-h-touch")
    await expectNoA11yViolations(app.container.innerHTML)
  })
})
