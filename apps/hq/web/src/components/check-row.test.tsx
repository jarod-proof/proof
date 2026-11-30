// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { ReadinessCheckView } from "../api/schemas"
import { daysAgo, hoursAgo, NOW, readinessWith } from "../test/readiness-fixtures"
import { CheckRow } from "./check-row"

const PLANTED = '<b>x</b> [l](http://x) <script>alert(1)</script> <img src=x onerror="alert(1)">'

function row(id: string, over: Partial<ReadinessCheckView> = {}): ReadinessCheckView {
  const found = readinessWith({ [id]: over })
    .groups.flatMap((g) => g.checks)
    .find((c) => c.id === id)
  if (!found) throw new Error(`no check ${id}`)
  return found
}

function show(check: ReadinessCheckView, props: { busy?: boolean; error?: string | null } = {}) {
  const onAttest = vi.fn()
  const user = userEvent.setup()
  const view = render(
    <ul>
      <CheckRow
        check={check}
        now={NOW}
        busy={props.busy ?? false}
        error={props.error ?? null}
        onAttest={onAttest}
      />
    </ul>,
  )
  return { ...view, onAttest, user }
}

describe("CheckRow", () => {
  it.each([
    ["pass", "Pass", "text-success"],
    ["partial", "Partial", "text-solar"],
    ["missing", "Missing", "text-destructive"],
    ["unknown", "Unknown", "text-faint"],
  ] as const)("a %s check reads %s in its own colour, and in words", (status, word, tone) => {
    const view = show(row("one_command", { status, source: "probe", probedAt: hoursAgo(2) }))
    const chip = view.getByText(word)
    expect(chip.className).toContain(tone)
  })

  it("shows the name, the static line and the probe's finding", () => {
    const view = show(
      row("one_command", {
        status: "pass",
        source: "probe",
        probedAt: hoursAgo(3),
        finding: "pnpm dev and pnpm test are in package.json",
      }),
    )
    expect(view.getByText("One-command run and test")).toBeTruthy()
    expect(view.getByText("One command runs the app and one runs the tests")).toBeTruthy()
    expect(view.getByText("pnpm dev and pnpm test are in package.json")).toBeTruthy()
  })

  it("says where the status came from: a probe with its age, an attestation with its date, or nothing", () => {
    const probe = show(
      row("one_command", { status: "pass", source: "probe", probedAt: hoursAgo(3) }),
    )
    expect(probe.getByText("Probe, 3h ago")).toBeTruthy()
    probe.unmount()

    const attested = show(
      row("feature_flags", {
        status: "pass",
        source: "attested",
        attestedBy: "founder-1",
        expiresAt: "2026-12-17T12:00:00.000Z",
        probedAt: daysAgo(9),
      }),
    )
    expect(attested.getByText(/Founder attested until 2026-12-17/)).toBeTruthy()
    // an attestation is not a probe: the older probe is named as the older probe
    expect(attested.queryByText("Probe, 9d ago")).toBeNull()
    expect(attested.getByText(/last probe 9d ago/i)).toBeTruthy()
    attested.unmount()

    const none = show(row("session_replay"))
    expect(none.getByText("No probe result yet")).toBeTruthy()
    expect(none.queryByText(/^Probe,/)).toBeNull()
    expect(none.queryByText(/attested/i)).toBeNull()
  })

  it("never names the attesting founder's id", () => {
    const view = show(
      row("feature_flags", {
        status: "pass",
        source: "attested",
        attestedBy: "founder-secret-id-42",
        expiresAt: "2026-12-17T12:00:00.000Z",
      }),
    )
    expect(view.container.textContent).not.toContain("founder-secret-id-42")
  })

  it("lists the evidence as lines of text", () => {
    const view = show(
      row("one_command", {
        status: "pass",
        source: "probe",
        probedAt: hoursAgo(1),
        evidence: ["package.json scripts: dev", "package.json scripts: test"],
      }),
    )
    const items = view.container.querySelectorAll("li li")
    expect([...items].map((li) => li.textContent)).toEqual([
      "package.json scripts: dev",
      "package.json scripts: test",
    ])
  })

  it("renders the finding, the detail and every evidence line as TEXT: markup, a link and a script are literal", () => {
    const view = show(
      row("one_command", {
        status: "partial",
        source: "probe",
        probedAt: hoursAgo(1),
        detail: PLANTED,
        finding: PLANTED,
        evidence: [PLANTED, "[link](https://evil.example)"],
      }),
    )
    // each planted string is on the page character for character (finding, detail, evidence)
    expect(view.getAllByText(PLANTED, { exact: true }).length).toBeGreaterThanOrEqual(3)
    expect(view.getByText("[link](https://evil.example)")).toBeTruthy()
    // and none of it became an element
    const li = view.container.querySelector("li")
    for (const tag of ["b", "script", "img", "a", "iframe"]) {
      expect(li?.querySelector(tag), `<${tag}> inside the row`).toBeNull()
    }
    expect(li?.innerHTML).not.toContain("<b>")
    expect(li?.innerHTML).toContain("&lt;b&gt;x&lt;/b&gt;")
  })

  it("labels the finding 'Last probe found:' when a founder's attestation, not the probe, stands behind the status", () => {
    const attested = show(
      row("source_maps", {
        status: "pass",
        source: "attested",
        expiresAt: "2026-12-17T12:00:00.000Z",
        probedAt: hoursAgo(1),
        finding: "Not probed: no Sentry account is connected",
      }),
    )
    expect(attested.getByText("Last probe found:")).toBeTruthy()
    expect(attested.getByText("Not probed: no Sentry account is connected")).toBeTruthy()
    attested.unmount()
    const probe = show(
      row("one_command", {
        status: "pass",
        source: "probe",
        probedAt: hoursAgo(1),
        finding: "pnpm dev exists",
      }),
    )
    expect(probe.queryByText("Last probe found:")).toBeNull()
    expect(probe.getByText("pnpm dev exists")).toBeTruthy()
  })

  describe("Attest", () => {
    it("is offered for an attestable check that is not a pass, and asks first (the first click sends nothing)", async () => {
      const view = show(
        row("seeded_data", { status: "partial", source: "probe", probedAt: hoursAgo(2) }),
      )
      await view.user.click(view.getByRole("button", { name: "Attest" }))
      expect(view.onAttest).not.toHaveBeenCalled()
      expect(view.getByRole("button", { name: "Attest now" })).toBeTruthy()
    })

    it("needs a note: confirming an empty note sends nothing and says so", async () => {
      const view = show(row("seeded_data", { status: "unknown" }))
      await view.user.click(view.getByRole("button", { name: "Attest" }))
      await view.user.click(view.getByRole("button", { name: "Attest now" }))
      expect(view.onAttest).not.toHaveBeenCalled()
      expect(view.getByRole("alert").textContent).toMatch(/note/i)
      // spaces are not a note
      await view.user.type(view.getByLabelText(/note/i), "   ")
      await view.user.click(view.getByRole("button", { name: "Attest now" }))
      expect(view.onAttest).not.toHaveBeenCalled()
    })

    it("sends the trimmed note once, on the confirming click", async () => {
      const view = show(
        row("seeded_data", { status: "partial", source: "probe", probedAt: hoursAgo(2) }),
      )
      await view.user.click(view.getByRole("button", { name: "Attest" }))
      await view.user.type(view.getByLabelText(/note/i), "  ran the reset twice  ")
      await view.user.click(view.getByRole("button", { name: "Attest now" }))
      expect(view.onAttest).toHaveBeenCalledTimes(1)
      expect(view.onAttest).toHaveBeenCalledWith("ran the reset twice")
    })

    it("does not send over 300 characters (hq's limit): the box stops at 300", async () => {
      const view = show(row("seeded_data", { status: "unknown" }))
      await view.user.click(view.getByRole("button", { name: "Attest" }))
      expect(view.getByLabelText(/note/i).getAttribute("maxlength")).toBe("300")
    })

    it("is absent for a pass, for e2e_core_journeys (no attestation can show it), and while a write is on its way it is disabled", async () => {
      const pass = show(
        row("one_command", { status: "pass", source: "probe", probedAt: hoursAgo(1) }),
      )
      expect(pass.queryByRole("button", { name: "Attest" })).toBeNull()
      pass.unmount()

      const journeys = show(
        row("e2e_core_journeys", {
          status: "missing",
          source: "probe",
          probedAt: daysAgo(30),
          attestable: false,
        }),
      )
      expect(journeys.queryByRole("button", { name: "Attest" })).toBeNull()
      journeys.unmount()

      const busy = show(row("seeded_data", { status: "unknown" }), { busy: true })
      expect((busy.getByRole("button", { name: "Attest" }) as HTMLButtonElement).disabled).toBe(
        true,
      )
    })

    it("is replaced by the plan's text while a probe found the check missing at most 7 days ago", () => {
      const view = show(
        row("source_maps", {
          status: "missing",
          source: "probe",
          probedAt: daysAgo(3),
          finding: "No upload step",
        }),
      )
      expect(view.queryByRole("button", { name: "Attest" })).toBeNull()
      expect(
        view.getByText(
          "A probe found this missing on 2026-11-14; an attestation counts once a probe stops finding it missing",
        ),
      ).toBeTruthy()
    })

    it("is back when that missing is 8 days old, and for a partial probe result at any age", () => {
      const old = show(
        row("source_maps", { status: "missing", source: "probe", probedAt: daysAgo(8) }),
      )
      expect(old.getByRole("button", { name: "Attest" })).toBeTruthy()
      expect(old.queryByText(/A probe found this missing/)).toBeNull()
      old.unmount()

      const partial = show(
        row("source_maps", { status: "partial", source: "probe", probedAt: daysAgo(1) }),
      )
      expect(partial.getByRole("button", { name: "Attest" })).toBeTruthy()
    })

    it("shows hq's refusal of the attestation as an alert", () => {
      const view = show(row("seeded_data", { status: "unknown" }), {
        error: "hq does not know this repo",
      })
      expect(view.getByRole("alert").textContent).toContain("hq does not know this repo")
    })
  })

  it("every control is at least 44 px tall (min-h-touch) and the row has no a11y violations", async () => {
    const view = show(row("seeded_data", { status: "unknown" }))
    await view.user.click(view.getByRole("button", { name: "Attest" }))
    for (const button of view.getAllByRole("button")) {
      expect(button.className).toContain("min-h-touch")
    }
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("has no inline style", () => {
    const view = show(
      row("one_command", { status: "pass", source: "probe", probedAt: hoursAgo(1) }),
    )
    expect(view.container.querySelector("[style]")).toBeNull()
  })
})
