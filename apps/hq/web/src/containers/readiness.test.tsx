// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { act, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { RepoReadinessView } from "../api/schemas"
import { createFakeHq, type FakeHq } from "../test/fake-hq"
import { repoReadinessFixture } from "../test/fixtures"
import { daysAgo, hoursAgo, readinessWith } from "../test/readiness-fixtures"
import { renderApp } from "../test/render"

type App = Awaited<ReturnType<typeof renderApp>>

const READINESS = "/v1/readiness"
const ATTEST = "/v1/readiness/attestations"
const PROBE = "/v1/readiness/probe-requests"
const SETUP = "/v1/readiness/setups"
const posts = (hq: FakeHq) => hq.sent.filter((s) => s.method === "POST")
const to = (hq: FakeHq, path: string) => hq.sent.filter((s) => s.path === path)

const pathOf = (input: RequestInfo | URL) =>
  new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    "http://localhost:3100",
  ).pathname

function deferred() {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** hq with the seeded readiness of one repo (the mock's: some passing, a partial, a missing). */
function seeded(over: Partial<RepoReadinessView> = {}): FakeHq {
  const hq = createFakeHq()
  hq.state.readiness = {
    repos: [
      readinessWith(
        {
          one_command: {
            status: "pass",
            source: "probe",
            probedAt: hoursAgo(2),
            finding: "pnpm dev and pnpm test exist",
          },
          seeded_data: {
            status: "partial",
            source: "probe",
            probedAt: hoursAgo(2),
            finding: "A reset script exists",
          },
          e2e_on_production: {
            status: "missing",
            source: "probe",
            probedAt: daysAgo(3),
            finding: "No scheduled run",
          },
          source_maps: {
            status: "missing",
            source: "probe",
            probedAt: daysAgo(9),
            finding: "No upload step",
          },
          session_replay: { status: "unknown", source: "none" },
        },
        over,
      ),
    ],
  }
  return hq
}

async function readiness(hq: FakeHq = seeded()): Promise<App> {
  const app = await renderApp({ path: "/app/readiness", hq })
  await app.findByRole("heading", { name: "Can reproduce" })
  return app
}

const checkRow = (app: App, id: string) => {
  const found = app.container.querySelector(`[data-check='${id}']`)
  if (!found) throw new Error(`no row for ${id}`)
  return within(found as HTMLElement)
}

async function attest(app: App, id: string, note: string) {
  const row = checkRow(app, id)
  await app.user.click(row.getByRole("button", { name: "Attest" }))
  await app.user.type(row.getByLabelText(/note/i), note)
  await app.user.click(row.getByRole("button", { name: "Attest now" }))
}

describe("the Readiness screen", () => {
  it("shows the four groups, ten checks, the mock's three tiles and the unlock rows, and sends no write on load", async () => {
    const hq = seeded()
    const app = await readiness(hq)
    for (const name of ["Can reproduce", "Can detect", "Can verify", "Can undo"]) {
      expect(app.getByRole("heading", { name })).toBeTruthy()
    }
    expect(app.container.querySelectorAll("[data-check]")).toHaveLength(10)
    for (const tile of ["Checks passing", "Autonomy unlocked", "Biggest gap"]) {
      expect(app.getByText(tile)).toBeTruthy()
    }
    expect(app.getByRole("heading", { name: "What readiness unlocks" })).toBeTruthy()
    expect(app.getByText("Auto-merge, Tier 3", { exact: false })).toBeTruthy()
    expect(posts(hq)).toHaveLength(0)
    expect(to(hq, READINESS).every((s) => s.method === "GET")).toBe(true)
  })

  it("the statuses and their sources render: a probe pass with its age, a partial, a missing, an unknown", async () => {
    const app = await readiness()
    expect(checkRow(app, "one_command").getByText("Pass")).toBeTruthy()
    expect(checkRow(app, "one_command").getByText("Probe, 2h ago")).toBeTruthy()
    expect(checkRow(app, "seeded_data").getByText("Partial")).toBeTruthy()
    expect(checkRow(app, "e2e_on_production").getByText("Missing")).toBeTruthy()
    expect(checkRow(app, "session_replay").getByText("Unknown")).toBeTruthy()
  })

  it("renders every hq string as text: a planted finding is literal and nothing becomes markup", async () => {
    const planted = "<b>x</b> [l](http://x) <script>alert(1)</script>"
    const hq = seeded()
    const row = hq.state.readiness.repos[0]?.groups
      .flatMap((g) => g.checks)
      .find((c) => c.id === "one_command")
    if (!row) throw new Error("no row")
    row.finding = planted
    row.evidence = [planted]
    const app = await readiness(hq)
    expect(app.getAllByText(planted).length).toBe(2)
    expect(app.container.querySelector("main b, main script, main iframe")).toBeNull()
    expect(app.container.querySelector("a[href='http://x']")).toBeNull()
  })

  describe("Attest", () => {
    it("needs a note, then sends exactly one POST with the repo, the check and the note, and the check reads attested", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      const row = checkRow(app, "seeded_data")
      await app.user.click(row.getByRole("button", { name: "Attest" }))
      await app.user.click(row.getByRole("button", { name: "Attest now" }))
      expect(to(hq, ATTEST)).toHaveLength(0)
      expect(row.getByRole("alert").textContent).toMatch(/note/i)
      await app.user.type(row.getByLabelText(/note/i), "Ran the reset twice: same accounts")
      await app.user.click(row.getByRole("button", { name: "Attest now" }))
      await app.findByText(/Founder attested until/)
      expect(to(hq, ATTEST)).toHaveLength(1)
      expect(to(hq, ATTEST)[0]?.body).toEqual({
        repo: "acme/web",
        checkId: "seeded_data",
        note: "Ran the reset twice: same accounts",
      })
      expect(checkRow(app, "seeded_data").getByText("Pass")).toBeTruthy()
      expect(checkRow(app, "seeded_data").queryByRole("button", { name: "Attest" })).toBeNull()
    })

    it("two clicks of the confirm button in one tick send one request", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      const row = checkRow(app, "seeded_data")
      await app.user.click(row.getByRole("button", { name: "Attest" }))
      await app.user.type(row.getByLabelText(/note/i), "Checked by hand")
      const confirm = row.getByRole("button", { name: "Attest now" })
      await act(async () => {
        confirm.click()
        confirm.click()
      })
      await app.findByText(/Founder attested until/)
      expect(to(hq, ATTEST)).toHaveLength(1)
    })

    it("is absent for e2e_core_journeys and for a pass", async () => {
      const app = await readiness()
      expect(
        checkRow(app, "e2e_core_journeys").queryByRole("button", { name: "Attest" }),
      ).toBeNull()
      expect(checkRow(app, "one_command").queryByRole("button", { name: "Attest" })).toBeNull()
    })

    it("a check a probe found missing 3 days ago shows the probe's date instead of Attest, and 9 days ago shows Attest", async () => {
      const app = await readiness()
      const fresh = checkRow(app, "e2e_on_production")
      expect(fresh.queryByRole("button", { name: "Attest" })).toBeNull()
      expect(
        fresh.getByText(
          "A probe found this missing on 2026-11-14; an attestation counts once a probe stops finding it missing",
        ),
      ).toBeTruthy()
      expect(checkRow(app, "source_maps").getByRole("button", { name: "Attest" })).toBeTruthy()
    })

    it("hq's refusal is shown beside the check and nothing else changes", async () => {
      const hq = seeded()
      const real = hq.fetch
      hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (pathOf(input) === ATTEST) {
          await real(input, init)
          return Response.json(
            { error: { code: "BAD_REQUEST", message: "hq does not know this repo" } },
            { status: 400 },
          )
        }
        return real(input, init)
      }) as typeof fetch
      const app = await readiness(hq)
      await attest(app, "seeded_data", "Checked")
      expect((await checkRow(app, "seeded_data").findByRole("alert")).textContent).toContain(
        "hq does not know this repo",
      )
      expect(to(hq, ATTEST)).toHaveLength(1)
    })
  })

  describe("Re-run checks", () => {
    it("sends one POST for the repo, then says it is requested and not run yet, and cannot be sent again", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      await app.user.click(app.getByRole("button", { name: "Re-run checks" }))
      await app.findByText(/Re-run requested .*; not run yet/)
      expect(to(hq, PROBE)).toHaveLength(1)
      expect(to(hq, PROBE)[0]?.body).toEqual({ repo: "acme/web" })
      expect(
        (app.getByRole("button", { name: "Re-run checks" }) as HTMLButtonElement).disabled,
      ).toBe(true)
    })

    it("two clicks in one tick send one request", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      const button = app.getByRole("button", { name: "Re-run checks" })
      await act(async () => {
        button.click()
        button.click()
      })
      await app.findByText(/not run yet/)
      expect(to(hq, PROBE)).toHaveLength(1)
    })
  })

  describe("Request setup", () => {
    it("sends one POST, shows the requested item, the static brief and that nothing has started, and creates no attempt", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      await app.user.click(app.getByRole("button", { name: "Request setup" }))
      const link = await app.findByRole("link", { name: /^FAC-\d+$/ })
      expect(to(hq, SETUP)).toHaveLength(1)
      expect(to(hq, SETUP)[0]?.body).toEqual({ repo: "acme/web", checkId: "e2e_on_production" })
      expect(link.getAttribute("href")).toMatch(/^\/app\/work\/FAC-\d+$/)
      expect(app.getByText(/Requested:/)).toBeTruthy()
      const pre = app.container.querySelector("pre")
      expect(pre?.textContent).toContain("Open a pull request only")
      expect(pre?.textContent).not.toContain("---")
      expect(pre?.textContent).not.toContain("Creating this item starts nothing")
      expect(app.container.textContent).toContain("Nothing has started.")
      expect(app.container.textContent).toContain("agent:build")
      // no attempt was asked for, and nothing says started
      expect(hq.sent.some((s) => /attempt/i.test(s.path))).toBe(false)
      expect(app.container.textContent).not.toMatch(/Started:/)
      // the request stays visible after the page reads hq again, and its button is gone
      expect(app.queryByRole("button", { name: "Request setup" })).toBeNull()
      expect(app.container.querySelector("pre")?.textContent).toContain("Open a pull request only")
    })

    it("two clicks in one tick send one request", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      const button = app.getByRole("button", { name: "Request setup" })
      await act(async () => {
        button.click()
        button.click()
      })
      await app.findByRole("link", { name: /^FAC-\d+$/ })
      expect(to(hq, SETUP)).toHaveLength(1)
    })

    it("a request for a gap another founder just opened shows hq's CONFLICT message", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      const entry = hq.state.readiness.repos[0]?.setups[0]
      if (!entry) throw new Error("no setup")
      entry.open = { itemId: "22222222-2222-4222-8222-222222222222", displayId: "FAC-3" }
      await app.user.click(app.getByRole("button", { name: "Request setup" }))
      const alert = await app.findByRole("alert")
      expect(alert.textContent).toContain("A setup for this is already open: FAC-3")
      expect(to(hq, SETUP)).toHaveLength(1)
      // the page reads again after a conflict and shows the open request instead of the button
      expect(await app.findByText(/Requested:/)).toBeTruthy()
      expect(app.queryByRole("button", { name: "Request setup" })).toBeNull()
    })

    it("offers a journey setup only for a journey the probe listed (none without factory/readiness.json)", async () => {
      const hq = seeded()
      const app = await readiness(hq)
      expect(app.queryByText(/Add an e2e test for/)).toBeNull()
      const repo = hq.state.readiness.repos[0]
      repo?.setups.unshift({
        checkId: "e2e_core_journeys",
        journeyId: "checkout",
        title: "Add an e2e test for the checkout journey",
        open: null,
      })
      await app.queryClient.invalidateQueries()
      await app.findByText("Add an e2e test for the checkout journey")
      expect(app.getAllByRole("button", { name: "Request setup" })).toHaveLength(2)
    })
  })

  it("a repo with no probe says 'No probe has run yet' and still offers Re-run checks", async () => {
    const hq = createFakeHq()
    hq.state.readiness = { repos: [repoReadinessFixture()] }
    const app = await readiness(hq)
    expect(app.getByText("No probe has run yet")).toBeTruthy()
    expect(app.getByRole("button", { name: "Re-run checks" })).toBeTruthy()
  })

  it("shows a stale repo as STALE past 26 hours and fresh within them", async () => {
    const stale = await readiness(seeded({ probedAt: hoursAgo(30) }))
    expect(stale.getByText("STALE")).toBeTruthy()
    stale.unmount()
    const fresh = await readiness(seeded({ probedAt: hoursAgo(5) }))
    expect(fresh.getByText("Last probed 5h ago")).toBeTruthy()
    expect(fresh.queryByText("STALE")).toBeNull()
  })

  it("repo pills appear with two repos and the other repo's checks show when it is picked", async () => {
    const hq = seeded()
    hq.state.readiness = {
      repos: [repoReadinessFixture({ repo: "acme/api", passing: 0 }), ...hq.state.readiness.repos],
    }
    const app = await readiness(hq)
    const pills = within(app.getByRole("group", { name: "Repo" }))
    expect(pills.getByRole("button", { name: "acme/web · 1 of 10" })).toBeTruthy()
    await app.user.click(pills.getByRole("button", { name: "acme/api · 0 of 10" }))
    expect(await app.findByText("No probe has run yet")).toBeTruthy()
    // the pill sends nothing
    expect(posts(hq)).toHaveLength(0)
  })

  describe("the gate and the states", () => {
    it("a non-founder gets the gate's explanation and no control, and no readiness read is sent", async () => {
      const hq = createFakeHq({ caller: "non-founder" })
      const app = await renderApp({ path: "/app/readiness", hq })
      expect(await app.findByText("Founders only")).toBeTruthy()
      expect(app.queryByRole("button", { name: /Attest|Request setup|Re-run checks/ })).toBeNull()
      expect(app.queryByRole("heading", { name: "Can reproduce" })).toBeNull()
      expect(hq.sent.some((s) => s.path.startsWith(READINESS))).toBe(false)
    })

    it("a refused hq shows the refusal panel, not the screen", async () => {
      const app = await renderApp({
        path: "/app/readiness",
        hq: createFakeHq({ caller: "refused" }),
      })
      expect(await app.findByText("hq refused to start")).toBeTruthy()
      expect(app.queryByRole("heading", { name: "Can reproduce" })).toBeNull()
    })

    it("shows a loading block until hq answers, with the header", async () => {
      const hq = seeded()
      const hold = deferred()
      const real = hq.fetch
      hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (pathOf(input) === READINESS) await hold.promise
        return real(input, init)
      }) as typeof fetch
      const app = await renderApp({ path: "/app/readiness", hq })
      expect((await app.findByText("Loading readiness")).getAttribute("aria-busy")).toBe("true")
      expect(app.getByRole("heading", { level: 1, name: "Readiness" })).toBeTruthy()
      expect(app.queryByRole("button", { name: "Re-run checks" })).toBeNull()
      hold.release()
      await app.findByRole("heading", { name: "Can reproduce" })
    })

    it("a failed read shows the error with Retry, and Retry asks again", async () => {
      const hq = seeded()
      const real = hq.fetch
      let failed = false
      hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (pathOf(input) === READINESS && !failed) {
          failed = true
          return Response.json(
            { error: { code: "FORBIDDEN", message: "Founders only" } },
            { status: 403 },
          )
        }
        return real(input, init)
      }) as typeof fetch
      const app = await renderApp({ path: "/app/readiness", hq })
      const alert = await app.findByRole("alert")
      expect(alert.textContent).toContain("Founders only")
      await app.user.click(app.getByRole("button", { name: "Retry" }))
      expect(await app.findByRole("heading", { name: "Can reproduce" })).toBeTruthy()
    })

    it("hq knowing no repo yet says so and offers no write", async () => {
      const hq = createFakeHq()
      hq.state.readiness = { repos: [] }
      const app = await renderApp({ path: "/app/readiness", hq })
      expect(await app.findByText(/hq knows no repo yet/i)).toBeTruthy()
      expect(app.queryByRole("button", { name: /Attest|Request setup|Re-run checks/ })).toBeNull()
    })
  })

  it("has no inline style, no a11y violations, and the nav marks Readiness", async () => {
    const app = await readiness()
    expect(app.container.querySelector("[style]")).toBeNull()
    const nav = await app.findByRole("navigation", { name: "Primary" })
    expect(
      within(nav)
        .getByRole("link", { name: /Readiness/ })
        .getAttribute("aria-current"),
    ).toBe("page")
    await expectNoA11yViolations(app.container.innerHTML)
  })
})
