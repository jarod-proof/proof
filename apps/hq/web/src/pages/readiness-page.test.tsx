// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { RepoReadinessView, SetupReply } from "../api/schemas"
import { repoReadinessFixture, unlockFixture } from "../test/fixtures"
import { daysAgo, hoursAgo, NOW, readinessWith } from "../test/readiness-fixtures"
import { renderInRouter } from "../test/render"
import { ReadinessPage } from "./readiness-page"

const PLANTED = "<b>x</b> [l](http://x) <script>alert(1)</script>"

/** The mock's acme/web: 8 of 10 passing, two journeys short, probed an hour ago. */
function mockRepo(over: Partial<RepoReadinessView> = {}): RepoReadinessView {
  const pass = { status: "pass" as const, source: "probe" as const, probedAt: hoursAgo(1) }
  return readinessWith(
    {
      preview_deploys: { ...pass, source: "attested", expiresAt: "2026-12-10T12:00:00.000Z" },
      seeded_data: pass,
      one_command: pass,
      source_maps: pass,
      release_tracking: pass,
      session_replay: pass,
      e2e_core_journeys: { ...pass, status: "partial", finding: "3 of 5 journeys have a test" },
      e2e_on_production: { ...pass, status: "missing", finding: "No scheduled workflow" },
      feature_flags: { ...pass, source: "attested", expiresAt: "2026-12-10T12:00:00.000Z" },
      revert_rollback: pass,
    },
    {
      unlocks: [
        unlockFixture({ level: "observe" }),
        unlockFixture({ level: "open_pr", needs: "No readiness check." }),
        unlockFixture({
          level: "auto_merge_tier3",
          state: "reached",
          needs: "Flags and revert.",
          blockedByDecision: true,
        }),
        unlockFixture({
          level: "auto_merge_tier2",
          state: "partial",
          needs: "Tier 3 plus journeys.",
          missing: ["e2e_core_journeys"],
          journeys: { covered: 3, total: 5 },
          blockedByDecision: true,
        }),
      ],
      setups: [
        {
          checkId: "e2e_on_production",
          journeyId: null,
          title: "Run the e2e suite against production on a schedule",
          open: null,
        },
      ],
      ...over,
    },
  )
}

async function show(
  props: Partial<{
    repos: RepoReadinessView[]
    activeRepo: string
    pending: string | null
    errors: Record<string, string>
    briefs: Record<string, SetupReply>
    now: string
  }> = {},
) {
  const handlers = { onRepo: vi.fn(), onAttest: vi.fn(), onProbe: vi.fn(), onSetup: vi.fn() }
  const repos = props.repos ?? [mockRepo()]
  const view = await renderInRouter(
    <ReadinessPage
      repos={repos}
      activeRepo={props.activeRepo ?? repos[0]?.repo ?? ""}
      now={props.now ?? NOW}
      pending={props.pending ?? null}
      errors={props.errors ?? {}}
      briefs={props.briefs ?? {}}
      {...handlers}
    />,
  )
  return { ...view, ...handlers, user: userEvent.setup() }
}

describe("ReadinessPage", () => {
  it("shows the header, the four groups with their why lines, ten checks, three tiles and the unlock rows", async () => {
    const view = await show()
    expect(view.getByRole("heading", { level: 1, name: "Readiness" })).toBeTruthy()
    expect(view.getByText("can the factory safely work in this repo?")).toBeTruthy()
    for (const name of ["Can reproduce", "Can detect", "Can verify", "Can undo"]) {
      expect(view.getByRole("heading", { name })).toBeTruthy()
    }
    expect(view.getByText("An agent that cannot reproduce a bug can only guess")).toBeTruthy()
    expect(view.container.querySelectorAll("[data-check]")).toHaveLength(10)
    expect(view.getByText("Checks passing")).toBeTruthy()
    expect(view.getByText("8 of 10")).toBeTruthy()
    expect(view.getByText("Autonomy unlocked")).toBeTruthy()
    expect(view.getByText("Biggest gap")).toBeTruthy()
    expect(view.getByRole("heading", { name: "What readiness unlocks" })).toBeTruthy()
    expect(view.getByRole("heading", { name: "Setup agent" })).toBeTruthy()
  })

  it("Biggest gap names the first missing check", async () => {
    const view = await show()
    const tile = view.getByText("Biggest gap").closest("div") as HTMLElement
    expect(tile.textContent).toContain("e2e suite run against production on a schedule")
  })

  it("Autonomy unlocked names Open PR while Tier 3 is reached but blocked by a decision, never Auto-merge", async () => {
    const view = await show()
    const tile = view.getByText("Autonomy unlocked").closest("div") as HTMLElement
    expect(tile.textContent).toContain("Open PR")
    expect(tile.textContent).not.toMatch(/Auto-merge/)
    expect(tile.textContent).toMatch(/a founder's policy decides/i)
  })

  it("every auto-merge unlock row says Blocked by founder decision and nothing says Auto-merged", async () => {
    const view = await show()
    expect(view.getAllByText("Blocked by founder decision")).toHaveLength(2)
    expect(view.container.textContent).not.toMatch(/Auto-merged/)
  })

  it("renders the probe's finding that names the readiness.json shape as plain text", async () => {
    const finding =
      'No factory/readiness.json: add {"journeys":[{"id":"checkout","covered":true}]} so the journeys can be read'
    const repo = readinessWith({
      e2e_core_journeys: { status: "missing", source: "probe", probedAt: hoursAgo(1), finding },
    })
    const view = await show({ repos: [repo] })
    expect(view.getByText(finding)).toBeTruthy()
  })

  it("renders a planted finding, detail and evidence literally, never as markup or links", async () => {
    const repo = readinessWith({
      one_command: {
        status: "partial",
        source: "probe",
        probedAt: hoursAgo(1),
        finding: PLANTED,
        detail: PLANTED,
        evidence: [PLANTED],
      },
    })
    const view = await show({ repos: [repo] })
    expect(view.getAllByText(PLANTED).length).toBe(3)
    const page = view.container
    expect(page.querySelector("b, script, img, iframe")).toBeNull()
    expect(page.querySelector('a[href="http://x"]')).toBeNull()
  })

  describe("when the repo was last probed", () => {
    it("says 'Last probed 1h ago' with no stale mark inside 26 hours", async () => {
      const view = await show()
      expect(view.getByText("Last probed 1h ago")).toBeTruthy()
      expect(view.queryByText(/stale/i)).toBeNull()
      view.unmount()
      const edge = await show({ repos: [mockRepo({ probedAt: hoursAgo(25) })] })
      // hq's relative time counts whole days from 24 hours: 25 hours is "1d ago", and not yet stale
      expect(edge.getByText("Last probed 1d ago")).toBeTruthy()
      expect(edge.queryByText(/stale/i)).toBeNull()
    })

    it("shows a visible STALE state past 26 hours, with the age", async () => {
      const view = await show({ repos: [mockRepo({ probedAt: hoursAgo(27) })] })
      expect(view.getByText("Last probed 1d ago")).toBeTruthy()
      const stale = view.getByText("STALE")
      expect(stale.className).toMatch(/text-(solar|destructive)/)
      expect(view.container.textContent).toMatch(/older than a day/i)
    })

    it("says a pending re-run as 'requested <time>; not run yet' and does not offer a second request", async () => {
      const view = await show({ repos: [mockRepo({ probeRequestedAt: hoursAgo(2) })] })
      expect(view.getByText("Re-run requested 2h ago; not run yet")).toBeTruthy()
      expect(
        (view.getByRole("button", { name: "Re-run checks" }) as HTMLButtonElement).disabled,
      ).toBe(true)
    })

    it("a repo no probe has run on says 'No probe has run yet' and offers Re-run checks", async () => {
      const view = await show({ repos: [repoReadinessFixture()] })
      expect(view.getByText("No probe has run yet")).toBeTruthy()
      expect(view.queryByText(/Last probed/)).toBeNull()
      expect(view.queryByText("STALE")).toBeNull()
      expect(
        (view.getByRole("button", { name: "Re-run checks" }) as HTMLButtonElement).disabled,
      ).toBe(false)
    })
  })

  it("Re-run checks asks once for the active repo and says it runs at the next scheduled probe", async () => {
    const view = await show()
    expect(view.getByText("Runs at the next scheduled probe")).toBeTruthy()
    await view.user.click(view.getByRole("button", { name: "Re-run checks" }))
    expect(view.onProbe).toHaveBeenCalledTimes(1)
  })

  it("repo pills appear with two repos and not with one", async () => {
    const one = await show()
    expect(one.queryByRole("group", { name: "Repo" })).toBeNull()
    expect(one.queryByText(/ · \d+ of 10/)).toBeNull()
    one.unmount()
    const web = mockRepo()
    const api = { ...repoReadinessFixture({ repo: "acme/api", passing: 6 }) }
    const two = await show({ repos: [api, web], activeRepo: "acme/web" })
    const pills = within(two.getByRole("group", { name: "Repo" }))
    expect(
      pills.getByRole("button", { name: "acme/web · 8 of 10" }).getAttribute("aria-pressed"),
    ).toBe("true")
    await two.user.click(pills.getByRole("button", { name: "acme/api · 6 of 10" }))
    expect(two.onRepo).toHaveBeenCalledWith("acme/api")
  })

  it("an active repo that is not in the list falls back to the first, never to nothing", async () => {
    const view = await show({ activeRepo: "acme/gone" })
    expect(view.getByText("8 of 10")).toBeTruthy()
  })

  it("with no repo says hq knows none and offers no probe, setup or attest", async () => {
    const view = await show({ repos: [], activeRepo: "" })
    expect(view.getByText(/hq knows no repo yet/i)).toBeTruthy()
    expect(view.queryByRole("button")).toBeNull()
  })

  it("passes each action to its callback with the check and the note", async () => {
    const view = await show({
      repos: [
        readinessWith({
          seeded_data: { status: "partial", source: "probe", probedAt: daysAgo(1) },
        }),
      ],
    })
    const rows = view.container.querySelectorAll("[data-check='seeded_data']")
    expect(rows).toHaveLength(1)
    await view.user.click(within(rows[0] as HTMLElement).getByRole("button", { name: "Attest" }))
    await view.user.type(within(rows[0] as HTMLElement).getByLabelText(/note/i), "ran it twice")
    await view.user.click(
      within(rows[0] as HTMLElement).getByRole("button", { name: "Attest now" }),
    )
    expect(view.onAttest).toHaveBeenCalledWith("seeded_data", "ran it twice")
  })

  it("shows the write error of one check beside it and the setup refusal beside its gap", async () => {
    const view = await show({
      repos: [mockRepo()],
      errors: {
        "attest:seeded_data": "hq says no",
        "setup:e2e_on_production:": "A setup for this is already open: FAC-3",
      },
    })
    expect(view.getByText("hq says no")).toBeTruthy()
    expect(view.getByText(/A setup for this is already open: FAC-3/)).toBeTruthy()
  })

  it("has no a11y violations, no inline style, every control min-h-touch, and no fixed width that scrolls at 390 px", async () => {
    const view = await show({
      repos: [mockRepo({ probedAt: hoursAgo(30) }), repoReadinessFixture({ repo: "acme/api" })],
    })
    await expectNoA11yViolations(view.container.innerHTML)
    expect(view.container.querySelector("[style]")).toBeNull()
    for (const control of view.container.querySelectorAll("button")) {
      expect(control.className).toContain("min-h-touch")
    }
    // the page's own wrapper may shrink and wrap: min-w-0 and no w-[...]/min-w-[...] pixel widths
    const root = view.container.firstElementChild as HTMLElement
    expect(root.className).toContain("min-w-0")
    expect(view.container.innerHTML).not.toMatch(/\bw-\[\d+px\]|min-w-\[\d+px\]/)
  })
})
