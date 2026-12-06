// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { PolicyChangeView } from "../api/schemas"
import { renderInRouter } from "../test/render"
import { PolicyChangeLog } from "./policy-change-log"

const NOW = "2026-11-29T12:00:00.000Z"
const entry = (over: Partial<PolicyChangeView> = {}): PolicyChangeView => ({
  version: 4,
  at: "2026-11-29T09:00:00.000Z",
  by: "founder-id-1",
  note: "narrow the day",
  changes: [{ path: "attempts.perDay", before: 40, after: 30 }],
  ...over,
})

describe("PolicyChangeLog", () => {
  it("shows version, who, when, the note and each change as 'path: before -> after'", () => {
    const view = render(<PolicyChangeLog changes={[entry()]} now={NOW} />)
    const item = view.getAllByRole("listitem")[0] as HTMLElement
    expect(item.textContent).toContain("Version 4")
    expect(item.textContent).toContain("founder-id-1")
    expect(item.textContent).toContain("3h ago")
    expect(item.textContent).toContain("narrow the day")
    expect(item.textContent).toContain("attempts.perDay: 40 -> 30")
  })

  it("is newest first as given, and shows at most the 20 newest", () => {
    const many = Array.from({ length: 25 }, (_, i) => entry({ version: 25 - i }))
    const view = render(<PolicyChangeLog changes={many} now={NOW} />)
    const versions = view.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)
    expect(versions).toHaveLength(20)
    expect(versions[0]).toContain("Version 25")
    expect(versions[19]).toContain("Version 6")
  })

  it("renders a before and an after of any type as text: strings, lists, objects, none", () => {
    const view = render(
      <PolicyChangeLog
        now={NOW}
        changes={[
          entry({
            changes: [
              { path: "autonomy.sentry", before: "observe", after: "open_pr" },
              { path: "sandboxTools", before: ["Read", "Grep"], after: ["Read"] },
              {
                path: "tiers.tier2.journeys",
                before: [],
                after: [{ id: "a", name: "A", paths: [] }],
              },
              { path: "x", before: null, after: undefined },
            ],
          }),
        ]}
      />,
    )
    const text = view.container.textContent ?? ""
    expect(text).toContain("autonomy.sentry: observe -> open_pr")
    expect(text).toContain('sandboxTools: ["Read","Grep"] -> ["Read"]')
    expect(text).toContain('tiers.tier2.journeys: [] -> [{"id":"a","name":"A","paths":[]}]')
    expect(text).toContain("x: none -> none")
  })

  it("a note or a value with markup is text, never HTML, a link or an image", () => {
    const view = render(
      <PolicyChangeLog
        now={NOW}
        changes={[
          entry({
            note: '<b>x</b> [l](http://x) <img src=x onerror="alert(1)">',
            changes: [
              { path: "tiers.tier1.checks", before: "<i>a</i>", after: "<script>1</script>" },
            ],
          }),
        ]}
      />,
    )
    expect(view.container.querySelector("b, i, img, a, script")).toBeNull()
    expect(view.container.textContent).toContain("<b>x</b> [l](http://x)")
    expect(view.container.textContent).toContain("<i>a</i> -> <script>1</script>")
  })

  it("an entry with no note says nothing about one; a system save names its author", () => {
    const view = render(
      <PolicyChangeLog changes={[entry({ note: null, by: "system:tuning" })]} now={NOW} />,
    )
    expect(view.container.textContent).toContain("system:tuning")
    expect(view.container.textContent).not.toMatch(/null|undefined/)
  })

  it("empty says hq runs on the defaults, loading and error say so, and none of them invent a row", () => {
    const empty = render(<PolicyChangeLog changes={[]} now={NOW} />)
    expect(empty.getByText(/No saved versions yet/)).toBeTruthy()
    expect(empty.queryAllByRole("listitem")).toHaveLength(0)
    const loading = render(<PolicyChangeLog changes={null} now={NOW} />)
    expect(loading.getByText("Loading the change log")).toBeTruthy()
    const failed = render(<PolicyChangeLog changes={null} failed now={NOW} />)
    expect(failed.getByText(/Could not read the change log/)).toBeTruthy()
  })

  it("long text wraps and the markup passes the a11y check", async () => {
    const view = render(<PolicyChangeLog changes={[entry({ note: "x".repeat(400) })]} now={NOW} />)
    expect(within(view.container).getAllByRole("listitem")[0]?.className).toContain("wrap-anywhere")
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})

describe("PolicyChangeLog with experimentByVersion", () => {
  const experiments = { 4: { number: 7, title: "Fewer attempts a day", status: "running" } }

  it("PolicyChangeLog renders an experiment link when experimentByVersion has the version, and its Phase 5 tests pass unchanged", async () => {
    const view = await renderInRouter(
      <PolicyChangeLog
        now={NOW}
        changes={[entry({ version: 4 }), entry({ version: 3 })]}
        experimentByVersion={experiments}
      />,
    )
    const items = view.getAllByRole("listitem").filter((li) => li.querySelector("h3"))
    const link = within(items[0] as HTMLElement).getByRole("link", {
      name: "Experiment #7: Fewer attempts a day",
    })
    expect(link.getAttribute("href")).toBe("/app/tuning")
    expect(items[0]?.textContent).toContain("(running)")
    // A version the map lacks has no link, and the rest of the entry is the Phase 5 one.
    expect(within(items[1] as HTMLElement).queryByRole("link")).toBeNull()
    expect(items[0]?.textContent).toContain("attempts.perDay: 40 -> 30")
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("an experiment title is text, never markup", async () => {
    const hostile = '<img src=x onerror="alert(1)">'
    const view = await renderInRouter(
      <PolicyChangeLog
        now={NOW}
        changes={[entry()]}
        experimentByVersion={{ 4: { number: 1, title: hostile, status: "kept" } }}
      />,
    )
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.container.textContent).toContain(hostile)
  })

  it("without the prop the log is exactly Phase 5's: no link at all", () => {
    const view = render(<PolicyChangeLog changes={[entry()]} now={NOW} />)
    expect(view.queryByRole("link")).toBeNull()
  })
})
