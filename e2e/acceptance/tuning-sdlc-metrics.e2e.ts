import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  claimRun,
  endWork,
  expectPageToAgreeWithHq,
  fakeAgent,
  founderClient,
  openAppAsFounder,
  type SdlcTileFacts,
  sdlcOf,
  tileOf,
  workRepo,
} from "./support"

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** A ratio tile's numerator: its value times the sample, a whole number (the value has 2 decimals). */
const sumOf = (tile: SdlcTileFacts) =>
  tile.state === "value" && tile.value !== null && tile.n !== null
    ? Math.round(tile.value * tile.n)
    : 0
/** A percent tile's part: its value (1 decimal) of the sample, a whole number. */
const partOf = (tile: SdlcTileFacts) =>
  tile.state === "value" && tile.value !== null && tile.n !== null
    ? Math.round((tile.value * tile.n) / 100)
    : 0
const sampleOf = (tile: SdlcTileFacts) => (tile.state === "value" ? (tile.n ?? 0) : 0)

// Phase 7 acceptance on a deployed org: the SDLC screen over a seeded fixture. `fakeAgent` (the
// agent's key, no model) makes two items on a synthetic repository, each taken to a pull request
// that waits for a founder: one with one fix attempt, one with two (a second fix pushes a new
// head). hq's numbers for them are exact and checked as what they must be after the two items:
//   attempts per fix   (1 + 2) over 2 items: 1.5 with n 2 on an empty range. The org's range holds
//                      earlier runs' items too, so the journey reads hq before and derives the
//                      expected value from the numerator (value times n) and the sample: it is
//                      (earlier sum + 3) over (earlier n + 2), and exactly 1.5 with n 2 when nothing
//                      else is in the range.
//   triage precision   both items are decided and got a fix attempt: (earlier part + 2) over
//                      (earlier n + 2) as a percent, 100 with n 2 on an empty range.
//   deploy frequency, and the Sentry and PostHog rows of the sources: Not connected, with no
//                      number (the screen's own words), and 24 hourly buckets in the 24 h chart.
// What it reads on the screen is checked against hq's own read of the same range, retried until
// the page and hq agree (a run or a signal on the org can move hq between the two reads).
//
// What this journey cannot show on a real org: the time medians (signal to merged, lead time, the
// time per stage) and the 24 hour cohort of "Still resolved after 24 h" need `done` items, which
// an org that cannot wait out the 15 minute grace and the 6 hour verification window never has.
// They are proven with a moved clock in hq's own tests (Tasks 3 and 4 of the plan).
//
// The journey ends by stopping its items through the founder, so the board stays clean. It makes no
// sign-in of its own: the founder's session is the one `founderClient` keeps.
test("the SDLC screen over a seeded fixture shows exact counts and ratios and Not connected where nothing is connected", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("tuning-sdlc-metrics")
  assertAppIsHq(app)
  const founder = await founderClient()
  const agent = fakeAgent(agentClient())
  const repo = workRepo()
  const name = repo.slice(repo.indexOf("/") + 1)

  let journeyError: { error: unknown } | null = null
  try {
    const before = await sdlcOf(founder, "7d")
    const fixesBefore = tileOf(before, "attemptsPerFix")
    const triageBefore = tileOf(before, "triagePrecision")
    const githubBefore = before.sources.find((s) => s.source === "github_issue")

    // Two items: one fix attempt on the first, two on the second.
    await agent.toReview({ repo, issue: 1, title: `Acceptance sdlc ${name} one` })
    const second = await agent.toReview({ repo, issue: 2, title: `Acceptance sdlc ${name} two` })
    await agent.reReview(second)

    // hq's numbers, exactly: n is the earlier sample plus the two items, and the value follows.
    const view = await sdlcOf(founder, "7d")
    const fixes = tileOf(view, "attemptsPerFix")
    expect(fixes.state).toBe("value")
    expect(fixes.n).toBe(sampleOf(fixesBefore) + 2)
    // hq rounds to two decimals, so the earlier numerator read back from it is within 0.005 per
    // earlier item: the value is within that spread of the expected one, and exact on an empty range.
    const fixSpread = (0.005 * sampleOf(fixesBefore)) / (sampleOf(fixesBefore) + 2) + 0.005 + 1e-9
    expect(
      Math.abs(
        (fixes.value ?? Number.NaN) - (sumOf(fixesBefore) + 3) / (sampleOf(fixesBefore) + 2),
      ),
    ).toBeLessThanOrEqual(fixSpread)
    const triage = tileOf(view, "triagePrecision")
    expect(triage.state).toBe("value")
    expect(triage.n).toBe(sampleOf(triageBefore) + 2)
    const triageSpread =
      (0.05 * sampleOf(triageBefore)) / (sampleOf(triageBefore) + 2) + 0.05 + 1e-9
    expect(
      Math.abs(
        (triage.value ?? Number.NaN) -
          ((partOf(triageBefore) + 2) / (sampleOf(triageBefore) + 2)) * 100,
      ),
    ).toBeLessThanOrEqual(triageSpread)
    const github = view.sources.find((s) => s.source === "github_issue")
    expect(github?.connected).toBe(true)
    expect(github?.items).toBe((githubBefore?.items ?? 0) + 2)
    // Where nothing is connected hq has no number at all, never 0.
    const deploy = tileOf(view, "deployFrequency")
    expect(deploy).toMatchObject({ state: "not_connected", value: null, n: null })
    for (const source of ["sentry", "posthog"]) {
      const row = view.sources.find((s) => s.source === source)
      expect(row, source).toMatchObject({ connected: false, items: null })
    }

    // The screen, 7 days: the same numbers in their groups, and Not connected in words.
    await openAppAsFounder(app, browser, screen, "/sdlc?range=7d")
    await expect(screen.getByRole("heading", "SDLC")).toBeVisible()
    const efficiency = screen.getByRole("region", "Efficiency")
    await expect(efficiency).toBeVisible()
    await expectPageToAgreeWithHq(browser, efficiency, async () => {
      const held = await sdlcOf(founder, "7d")
      const text = (await efficiency.textContent()) ?? ""
      const tiles = [tileOf(held, "attemptsPerFix"), tileOf(held, "triagePrecision")]
      for (const tile of tiles) {
        if (tile.state !== "value" || tile.value === null) return `${tile.id} has no value in hq`
        const shown = tile.unit === "percent" ? `${tile.value}%` : String(tile.value)
        // The tile's label, then its value, then (below five items) the Low sample line with n.
        if (!new RegExp(`${escape(tile.label)}\\s*${escape(shown)}(?![\\d.])`).test(text)) {
          return `${tile.label} does not read ${shown} on the screen`
        }
        if (tile.lowSample && !text.includes(`Low sample, n=${tile.n}`)) {
          return `${tile.label} does not say Low sample, n=${tile.n}`
        }
      }
      return ""
    })
    const throughput = screen.getByRole("region", "Throughput")
    await expect(throughput).toContainText("Deploy frequency")
    await expect(throughput).toContainText("Not connected")
    await expect(throughput).toContainText("The deploy source is not connected to hq yet.")
    const sources = screen.getByRole("region", "By signal source")
    await expect(sources.getByText("Sentry is not connected to hq yet.")).toBeVisible()
    await expect(sources.getByText("PostHog is not connected to hq yet.")).toBeVisible()
    await expect(sources.getByRole("row", "GitHub issues", { exact: false })).not.toContainText(
      "Not connected",
    )

    // The 24 h range: one bucket per hour, 24 of them, in the chart's table and in hq's series.
    const day = await sdlcOf(founder, "24h")
    expect(day.series).toHaveLength(24)
    await screen.getByRole("navigation", "Range").getByRole("link", "24 h").tap()
    await expect(screen.getByText("Last 24 hours")).toBeVisible()
    const chart = screen.getByRole("region", "Items resolved per hour")
    await expect(chart).toBeVisible()
    // The header row and the 24 hours.
    await expect(chart.getByRole("row")).toHaveCount(25)
    expect(tileOf(day, "deployFrequency").state).toBe("not_connected")
  } catch (error) {
    journeyError = { error }
  }
  await endWork(founder, agent.touched, journeyError)
})
