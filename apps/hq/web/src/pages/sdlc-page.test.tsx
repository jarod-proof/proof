// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { statusTextOf } from "../../../src/metrics/definitions"
import type { SdlcView } from "../api/schemas"
import { emptySdlcFixture, sdlcFixture, sdlcTileFixture, sdlcWithTiles } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { SdlcPage } from "./sdlc-page"

const here = dirname(fileURLToPath(import.meta.url))

async function page(view: SdlcView = sdlcFixture("7d"), onRange = vi.fn()) {
  const rendered = await renderInRouter(
    <SdlcPage view={view} range={view.range} onRange={onRange} />,
  )
  return { ...rendered, onRange }
}

const LABELS = [
  "Change failure rate",
  "Rework rate",
  "Failed change recovery",
  "Items resolved",
  "Lead time to merge",
  "Signal to merged",
  "Deploy frequency",
  "Fixed without a human",
  "Human touches per item",
  "Attempts per fix",
  "Triage precision",
  "Cost per resolved item",
  "Still resolved after 24 h",
  "Signal to first action",
]

describe("SdlcPage", () => {
  it("renders the four groups and fourteen tiles by their labels", async () => {
    const view = sdlcFixture("7d")
    const { getByRole, getByText, container } = await page(view)
    expect(getByRole("heading", { level: 1, name: "SDLC" })).toBeTruthy()
    for (const group of view.groups) {
      expect(getByRole("heading", { level: 2, name: group.title })).toBeTruthy()
      expect(getByText(group.sub)).toBeTruthy()
    }
    const labels = view.groups.flatMap((g) => g.tiles.map((t) => t.label))
    expect(labels).toHaveLength(14)
    expect(new Set(labels)).toEqual(new Set(LABELS))
    for (const label of labels) expect(getByText(label), label).toBeTruthy()
    expect(container.querySelectorAll("[data-metric]")).toHaveLength(14)
  })

  it("the subtitle, the Throughput sub and every tile's status line are the pinned ones", async () => {
    for (const [range, text] of [
      ["24h", "Last 24 hours"],
      ["7d", "Last 7 days"],
      ["30d", "Last 30 days"],
    ] as const) {
      const view = sdlcFixture(range)
      const { getByText, unmount } = await page(view)
      expect(getByText(text)).toBeTruthy()
      unmount()
    }
    const view = sdlcFixture("7d")
    const { getByText, container } = await page(view)
    expect(
      getByText(
        "The speed measures. Lead time counts from the first fix attempt, signal to merged from the signal.",
      ),
    ).toBeTruthy()
    for (const tile of view.groups.flatMap((g) => g.tiles)) {
      const card = container.querySelector(`[data-metric="${tile.id}"]`) as HTMLElement
      expect(card.textContent, tile.id).toContain(statusTextOf(tile))
    }
  })

  it("the stage heading shows the signal to merged value, never the sum of the bars", async () => {
    const view = sdlcWithTiles(sdlcFixture("7d"), {
      signalToMerged: { state: "value", value: 64, n: 6, lowSample: false },
    })
    const stages = view.stages.map((s, i) => ({
      ...s,
      medianMinutes: [10, 12.5, 20, 26][i] ?? null,
    }))
    const { getByRole } = await page({ ...view, stages })
    expect(
      getByRole("heading", { name: "Median minutes per stage, signal to merged: 64" }),
    ).toBeTruthy()
    // 10 + 12.5 + 20 + 26 = 68.5: that sum appears nowhere
    expect(document.body.textContent).not.toContain("68.5")
  })

  it("the stage bars are progress elements, one per stage, and Deploy is Not connected", async () => {
    const { container, getAllByText } = await page(sdlcFixture("7d"))
    const stages = container.querySelector("#stages")?.closest("section") as HTMLElement
    const bars = stages.querySelectorAll("progress")
    expect(bars).toHaveLength(4)
    for (const bar of bars)
      expect(bar.getAttribute("aria-label")).toMatch(/Triage|Plan|Attempt|Review/)
    expect(getAllByText("Not connected").length).toBeGreaterThan(0)
    const deploy = container.querySelector("[data-stage='deploy']") as HTMLElement
    expect(deploy.textContent).toContain("Not connected")
    expect(deploy.querySelector("progress")).toBeNull()
  })

  it("the chart has one bar per bucket and a table with the same counts", async () => {
    const view = sdlcFixture("7d")
    const { container, getByRole } = await page(view)
    const columns = [...container.querySelectorAll("[data-bucket]")] as HTMLElement[]
    expect(columns).toHaveLength(view.series.length)
    // A bar is drawn only where something was resolved, and its height follows the count.
    const drawn = [...container.querySelectorAll("svg rect.fill-primary")]
    expect(drawn).toHaveLength(view.series.filter((b) => b.count > 0).length)
    const tallest = Math.max(...view.series.map((b) => b.count))
    view.series.forEach((bucket, i) => {
      const column = columns[i] as HTMLElement
      const rect = column.querySelector("rect.fill-primary")
      if (bucket.count === 0) expect(rect).toBeNull()
      else
        expect(Number(rect?.getAttribute("height"))).toBeCloseTo((bucket.count / tallest) * 100, 5)
      // The value above the bar and the label below it are visible text (the svg is decoration).
      const [count, label] = [...column.querySelectorAll("span")]
      expect(count?.textContent).toBe(String(bucket.count))
      expect(label?.textContent).toBe(bucket.label)
    })
    expect(container.querySelector("svg[aria-label]")).toBeNull()
    expect(columns[0]?.parentElement?.getAttribute("aria-hidden")).toBe("true")
    const table = getByRole("table", { name: /Items resolved per day/ })
    const rows = within(table).getAllByRole("row").slice(1)
    expect(rows.map((r) => r.textContent)).toEqual(view.series.map((b) => `${b.label}${b.count}`))
  })

  it("the 24 h chart labels every 6th bucket on a phone and every 3rd from sm, counts only where there are some", async () => {
    const view = sdlcFixture("24h")
    const { container } = await page(view)
    const columns = [...container.querySelectorAll("[data-bucket]")] as HTMLElement[]
    expect(columns).toHaveLength(24)
    columns.forEach((column, i) => {
      const [count, label] = [...column.querySelectorAll("span")] as HTMLElement[]
      const bucket = view.series[i]
      expect(count?.textContent).toBe(bucket && bucket.count > 0 ? String(bucket.count) : "")
      expect(label?.textContent).toBe(i % 3 === 0 ? bucket?.label : "")
      if (i % 3 === 0) {
        expect(label?.className.includes("invisible")).toBe(i % 6 !== 0)
      }
    })
  })

  it("the 24 h chart is per hour", async () => {
    const { getByRole } = await page(sdlcFixture("24h"))
    expect(getByRole("table", { name: /Items resolved per hour/ })).toBeTruthy()
  })

  it("sentry and posthog rows say Not connected, and a connected row shows its numbers", async () => {
    const view = sdlcFixture("7d")
    const { getByRole } = await page(view)
    const table = getByRole("table", { name: "By signal source" })
    const rows = within(table).getAllByRole("row").slice(1)
    expect(rows).toHaveLength(5)
    const by = (name: RegExp) => rows.find((r) => name.test(r.textContent ?? "")) as HTMLElement
    expect(by(/Sentry/).textContent).toContain("Not connected")
    expect(by(/PostHog/).textContent).toContain("Not connected")
    const connected = view.sources.filter((s) => s.connected)
    expect(connected.length).toBeGreaterThan(0)
    for (const s of view.sources) {
      if (!s.connected) continue
      const row = rows.find((r) => r.textContent?.includes(String(s.items ?? "")))
      expect(row).toBeTruthy()
    }
  })

  it("lists the four agent roles with their counts and details", async () => {
    const view = sdlcFixture("7d")
    const { getByRole } = await page(view)
    const roles = getByRole("heading", { name: "Agent roles" }).closest("section") as HTMLElement
    for (const role of view.roles) {
      expect(roles.textContent).toContain(String(role.count))
      for (const d of role.detail) expect(roles.textContent).toContain(d.label)
    }
    expect(within(roles).getAllByRole("listitem").length).toBeGreaterThanOrEqual(4)
  })

  it("goal tiles show the goal and 'Not reported' when current is null", async () => {
    const view: SdlcView = {
      ...sdlcFixture("7d"),
      goals: [
        {
          id: "g1",
          name: "Onboarding activation",
          label: "Activation",
          unit: "%",
          current: 41,
          target: 50,
          progressPct: 25,
        },
        {
          id: "g2",
          name: "Self-serve billing",
          label: "Tickets",
          unit: "tickets",
          current: null,
          target: 5,
          progressPct: null,
        },
      ],
    }
    const { getByText, getAllByText } = await page(view)
    expect(getByText("Onboarding activation")).toBeTruthy()
    expect(getByText("Self-serve billing")).toBeTruthy()
    expect(getAllByText("Not reported")).toHaveLength(1)
    expect(getByText("41%")).toBeTruthy()
  })

  it("an empty range says No data in range on every tile that has none, never 0%", async () => {
    const view = emptySdlcFixture("7d")
    const { container } = await page(view)
    const cards = [...container.querySelectorAll("[data-metric]")] as HTMLElement[]
    expect(cards).toHaveLength(14)
    for (const card of cards) {
      const id = card.getAttribute("data-metric")
      // A count of nothing is a real 0 (hq says state value); every other tile has no data.
      if (id === "itemsResolved") {
        expect(card.textContent).toContain("0")
        continue
      }
      expect(card.textContent, id ?? "").toMatch(
        id === "deployFrequency" ? /Not connected/ : /No data in range/,
      )
      expect(card.textContent).not.toMatch(/0%|\b0 min/)
    }
  })

  it("'sample data' and 'Weekend dips follow traffic' appear nowhere; the tuning link is live", async () => {
    const { container, getByRole } = await page(sdlcFixture("7d"))
    expect(container.textContent).not.toMatch(/sample data/i)
    expect(container.textContent).not.toMatch(/Weekend dips follow traffic/i)
    expect(getByRole("link", { name: "See how these feed tuning" }).getAttribute("href")).toBe(
      "/app/tuning",
    )
  })

  it("the range picker is a link set: 24 h, 7 d, 30 d, with the range in view current", async () => {
    const { getByRole, onRange } = await page(sdlcFixture("7d"))
    const nav = getByRole("navigation", { name: "Range" })
    const links = within(nav).getAllByRole("link")
    expect(links.map((l) => l.textContent)).toEqual(["24 h", "7 d", "30 d"])
    expect(links.map((l) => l.getAttribute("aria-current"))).toEqual([null, "page", null])
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "/app/sdlc?range=24h",
      "/app/sdlc?range=7d",
      "/app/sdlc?range=30d",
    ])
    for (const l of links) expect(l.className).toContain("min-h-touch")
    expect(onRange).not.toHaveBeenCalled()
  })

  it("no inline style attribute and no colour literal in the markup or the sources", async () => {
    const { container } = await page(sdlcFixture("7d"))
    expect(container.innerHTML).not.toMatch(/\sstyle=/)
    const files = [
      "../pages/sdlc-page.tsx",
      "../containers/sdlc.tsx",
      "../routes/sdlc.tsx",
      "../components/range-picker.tsx",
      "../components/metric-group.tsx",
      "../components/metric-tile.tsx",
      "../components/stage-bars.tsx",
      "../components/resolved-chart.tsx",
      "../components/source-table.tsx",
      "../components/role-list.tsx",
      "../components/goal-tiles.tsx",
    ]
    for (const file of files) {
      const text = readFileSync(resolve(here, file), "utf8")
      expect(text, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\bstyle=/)
    }
  })

  it("390 px: the page does not scroll sideways and every control is touch sized", async () => {
    const { container } = await page(sdlcFixture("7d"))
    expect(container.innerHTML).not.toMatch(/overflow-x-(scroll|auto)|min-w-\[\d{4}/)
    for (const control of container.querySelectorAll("a, button")) {
      expect(control.className, control.textContent ?? "").toContain("min-h-touch")
    }
  })

  it("has no a11y violations", async () => {
    const { container } = await page(sdlcFixture("7d"))
    await expectNoA11yViolations(container.innerHTML)
    const empty = await page(emptySdlcFixture("30d"))
    await expectNoA11yViolations(empty.container.innerHTML)
  })

  it("never shows a number for a tile whose state is not value", async () => {
    const view = sdlcWithTiles(sdlcFixture("7d"), {
      itemsResolved: {
        state: "no_data",
        value: null,
        n: 0,
        guardrail: null,
        trend: null,
        note: "",
      },
    })
    const { container } = await page(view)
    const card = container.querySelector("[data-metric='itemsResolved']") as HTMLElement
    expect(card.textContent).not.toMatch(/\d/)
    expect(sdlcTileFixture("itemsResolved").label).toBe("Items resolved")
  })
})
