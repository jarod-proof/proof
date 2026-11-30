// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, render, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { FactoryStatus, Policy } from "../api/schemas"
import { RunnerCard } from "../components/runner-card"
import { autonomyPolicyFixture, factoryStatusFixture, policyFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { RunnerPage } from "./runner-page"

type PageProps = React.ComponentProps<typeof RunnerPage>

/** Every prop the page needs, from the fixtures; `over` replaces some. K4: an input flip of this helper only. */
function props(
  status: FactoryStatus = factoryStatusFixture(),
  policy: Policy = policyFixture(),
  over: Partial<PageProps> = {},
): PageProps {
  const autonomy = autonomyPolicyFixture()
  return {
    status,
    policy,
    autonomy,
    changes: [],
    draft: autonomy.policy,
    onDraft: () => {},
    violations: [],
    dirty: false,
    checking: false,
    saving: false,
    saveError: null,
    conflict: false,
    onSave: () => {},
    onDiscard: () => {},
    onReload: () => {},
    pauseControl: <button type="button">Pause all agents</button>,
    ...over,
  }
}

function page(
  status: FactoryStatus = factoryStatusFixture(),
  policy: Policy = policyFixture(),
  over: Partial<PageProps> = {},
) {
  return render(<RunnerPage {...props(status, policy, over)} />)
}

const region = (view: ReturnType<typeof page>, name: string) =>
  within(view.getByRole("region", { name }))

describe("RunnerPage header", () => {
  it("is 'Runner and policy' with the mock's subtitle and hosts the pause control in its header", () => {
    const view = page()
    expect(view.getByRole("heading", { level: 1, name: "Runner and policy" })).toBeTruthy()
    expect(view.getByText("what runs on your machine, and how much freedom it has")).toBeTruthy()
    const header = view.getByRole("banner")
    const buttons = within(header).getAllByRole("button")
    expect(buttons.map((b) => b.textContent)).toEqual(["Pause all agents"])
  })
})

describe("Local runner", () => {
  it("lists the three runners with last run, and 'not recorded' for a null outcome", () => {
    const base = factoryStatusFixture()
    const status = {
      ...base,
      runners: [
        {
          runner: "eve" as const,
          lastStartedAt: "2026-11-17T08:00:00.000Z",
          lastOutcome: "failed" as const,
        },
        { runner: "sandbox" as const, lastStartedAt: null, lastOutcome: null },
        // a box-review run: it started and never closes, so its outcome stays null
        { runner: "box" as const, lastStartedAt: "2026-11-17T10:30:00.000Z", lastOutcome: null },
      ],
    }
    const local = region(page(status), "Local runner")
    const rows = local.getAllByRole("listitem")
    expect(rows).toHaveLength(3)
    const [eve, sandbox, box] = rows.map((row) => row.textContent ?? "")
    expect(eve).toContain("eve")
    expect(eve).toContain("2026-11-17 08:00 UTC")
    expect(eve).toContain("4h ago")
    expect(eve).toContain("failed")
    expect(sandbox).toContain("sandbox")
    expect(sandbox).toContain("none yet")
    expect(sandbox).toContain("not recorded")
    expect(box).toContain("box")
    expect(box).toContain("1h ago")
    expect(box).toContain("not recorded")
  })

  it("never says online, busy or stuck, and the status is Not reported", () => {
    const view = page()
    const local = region(view, "Local runner")
    expect(local.getByText("Runner status")).toBeTruthy()
    expect(local.getAllByText("Not reported").length).toBeGreaterThan(0)
    expect(view.container.textContent).not.toMatch(/\b(online|offline|busy|stuck|idle)\b/i)
  })

  it("has one Slots cell, 44 px tall, that reads 'not reported'", () => {
    const local = region(page(), "Local runner")
    expect(local.getByText("Slots")).toBeTruthy()
    const cell = local.getByText("not reported")
    expect(cell.className).toContain("min-h-touch")
  })
})

describe("Plan headroom", () => {
  it("is a progress element labelled as the Eve spend cap, with the percent and dollars", () => {
    const view = page()
    const bar = view.getByRole("progressbar", { name: "Eve spend cap, not your Claude plan" })
    expect(bar.tagName).toBe("PROGRESS")
    expect(bar.getAttribute("value")).toBe("62")
    expect(bar.getAttribute("max")).toBe("100")
    const headroom = region(view, "Plan headroom")
    expect(headroom.getByText("62% left")).toBeTruthy()
    expect(headroom.getByText(/\$6\.20 left of \$10\.00/)).toBeTruthy()
    expect(
      headroom.getByText(/Claude plan quota has no API, so no plan figure is shown/),
    ).toBeTruthy()
  })

  it("reads the same percent as the sidebar's runner card, with and without a grant", async () => {
    const base = factoryStatusFixture()
    const cases = [
      base,
      { ...base, allowance: { ...base.allowance, grantedUsd: 5, remainingUsd: 11.2 } },
      { ...base, allowance: { ...base.allowance, capUsd: 0, grantedUsd: 0, remainingUsd: 0 } },
      { ...base, allowance: { ...base.allowance, remainingUsd: 0, spentUsd: 10 } },
    ]
    for (const status of cases) {
      const card = await renderInRouter(<RunnerCard state="ready" status={status} />)
      const fromCard = card.getByRole("progressbar").getAttribute("value")
      card.unmount()
      const view = page(status)
      const bar = view.getByRole("progressbar", { name: "Eve spend cap, not your Claude plan" })
      expect(bar.getAttribute("value")).toBe(fromCard)
      expect(view.getByText(`${fromCard}% left`)).toBeTruthy()
      view.unmount()
    }
  })

  it("has a Reserve field that counts against the Eve spend cap and says whether hq enforces it", async () => {
    const draft = structuredClone(autonomyPolicyFixture().policy)
    draft.headroomReservePercent = 30
    const onDraft = vi.fn()
    const view = page(undefined, undefined, { draft, onDraft })
    const headroom = region(view, "Plan headroom")
    const reserve = headroom.getByLabelText("Reserve") as HTMLInputElement
    expect(reserve.value).toBe("30")
    expect(
      headroom.getByText(/counts against the Eve spend cap, not your Claude plan/),
    ).toBeTruthy()
    expect(headroom.getByText("Recorded, not enforced")).toBeTruthy()
    fireEvent.change(reserve, { target: { value: "45" } })
    expect(onDraft.mock.calls.at(-1)?.[0].headroomReservePercent).toBe(45)
    expect(headroom.queryByText(/\bplan quota\b.*left/i)).toBeNull()
  })
})

describe("Heartbeat and notifications", () => {
  it("says the heartbeat is not reported, lists the five events with push, digest and off, recorded not enforced", () => {
    const beat = region(page(), "Heartbeat and notifications")
    expect(beat.getByText("Heartbeat")).toBeTruthy()
    expect(beat.getAllByText("Not reported").length).toBeGreaterThan(0)
    expect(beat.getAllByRole("group")).toHaveLength(5)
    expect(beat.getByText("Recorded, not enforced: no push relay yet")).toBeTruthy()
    expect(beat.queryByText(/Beat \d+ s ago/)).toBeNull()
    expect(beat.queryByText(/Pushes today/)).toBeNull()
    expect(beat.queryByText(/not set/)).toBeNull()
  })
})

describe("Budgets per attempt", () => {
  it("has the four fields, enforcement labels from hq, and the plan-gate line, never the mock's numbers", () => {
    const budgets = region(page(), "Budgets per attempt")
    for (const label of ["Attempts per item", "Attempts per day", "Turn limit", "Timeout"]) {
      expect(budgets.getByLabelText(label)).toBeTruthy()
    }
    expect((budgets.getByLabelText("Attempts per item") as HTMLInputElement).value).toBe("3")
    expect(budgets.getByText("Money per station is set by the plan gate, not here")).toBeTruthy()
    expect(budgets.queryByText(/not set/)).toBeNull()
    expect(budgets.queryByRole("note", { name: /Arrives in Phase 5/ })).toBeNull()
    expect(budgets.queryByText(/20 min\b/)).toBeNull()
  })
})

describe("Approval rules today", () => {
  const policy: Policy = {
    spend: {
      dailyCapUsd: 12.5,
      maxGrantRequestUsd: 33,
      maxGrantRequestsPerDay: 7,
      staleHoldMinutes: 9,
      slackDailyGrantCapUsd: 44,
      grantedTodayUsd: 5,
    },
    approvals: {
      personOnly: [
        { resource: "hq_entry", actions: ["update"] },
        { resource: "hq_proposal", actions: ["decide", "revert"] },
      ],
    },
    founders: 2,
  }

  it("shows the cap, grant limits, Slack cap, stale hold, granted today and founders from get_policy", () => {
    const rules = region(page(factoryStatusFixture(), policy), "Approval rules today")
    const fact = (label: string) => rules.getByText(label).closest("div")?.textContent ?? ""
    expect(fact("Daily Eve spend cap")).toContain("$12.50")
    expect(fact("Largest grant request")).toContain("$33.00")
    expect(fact("Grant requests per day")).toContain("7")
    expect(fact("Slack daily grant cap")).toContain("$44.00")
    expect(fact("Stale hold")).toContain("9 minutes")
    expect(fact("Granted today")).toContain("$5.00")
    expect(fact("Founders")).toContain("2")
  })

  it("says who decides, and lists the person-only actions", () => {
    const rules = region(page(factoryStatusFixture(), policy), "Approval rules today")
    expect(
      rules.getByText(
        "Only a signed-in founder decides a proposal or grants spend; keys and agents can only propose.",
      ),
    ).toBeTruthy()
    const items = rules.getAllByRole("listitem").map((li) => li.textContent)
    expect(items).toEqual(["hq_entry · update", "hq_proposal · decide, revert"])
  })

  it("reads 1 minute and 1 founder in the singular", () => {
    const one = { ...policy, spend: { ...policy.spend, staleHoldMinutes: 1 }, founders: 1 }
    const rules = region(page(factoryStatusFixture(), one), "Approval rules today")
    expect(rules.getByText("1 minute")).toBeTruthy()
    expect(rules.getByText("Founders").closest("div")?.textContent).toContain("1")
  })
})

describe("Autonomy by signal class", () => {
  const SIGNALS = [
    "GitHub issue",
    "CI failure on main",
    "Manual item",
    "Sentry error",
    "PostHog signal",
    "Readiness setup",
  ]

  it("seven rows (six classes and the Design comment NotConnected row), three level buttons on each class; Auto-merge disabled everywhere, Open PR selectable", () => {
    const autonomy = region(page(), "Autonomy by signal class")
    const rows = autonomy.getAllByRole("listitem")
    expect(rows).toHaveLength(7)
    expect(rows[6]?.textContent).toContain("Design comment")
    expect(rows[6]?.textContent).toContain("Not connected")
    for (const name of SIGNALS) {
      const group = autonomy.getByRole("group", { name: `Level for ${name}` })
      const buttons = within(group).getAllByRole("button")
      expect(buttons.map((b) => b.textContent)).toEqual(["Observe", "Open PR", "Auto-merge"])
      expect(buttons.map((b) => b.getAttribute("data-level"))).toEqual([
        "observe",
        "open_pr",
        "auto_merge",
      ])
      for (const button of buttons) expect(button.className).toContain("min-h-touch")
      expect((buttons[1] as HTMLButtonElement).disabled).toBe(false)
      expect((buttons[2] as HTMLButtonElement).disabled).toBe(true)
      expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true")
    }
    expect(autonomy.getAllByRole("button")).toHaveLength(18)
    // Review Focus 8: a level the founders have not decided reads "Waiting for a founder decision"
    expect(autonomy.getAllByText("Waiting for a founder decision")).toHaveLength(5)
    expect(autonomy.getAllByText("Needs the founders' auto-merge decision")).toHaveLength(5)
  })

  it("says the levels are recorded until the founders decide autonomous starts, and carries no Phase 5 note", () => {
    const autonomy = region(page(), "Autonomy by signal class")
    expect(
      autonomy.getByText(
        /Recorded: applies when the founders decide autonomous starts\. Today a founder starts every attempt; agents start work on their own only after the founders record that decision/,
      ),
    ).toBeTruthy()
    expect(autonomy.queryByText(/Today agents can only propose/)).toBeNull()
    expect(autonomy.queryByRole("note")).toBeNull()
    expect(autonomy.queryByText(/Arrives in Phase 5/)).toBeNull()
  })

  it("turn limit and timeout read Enforced or Recorded, not enforced exactly as autonomy.enforcement says", () => {
    const a = autonomyPolicyFixture()
    const enforcement = {
      ...a.enforcement,
      turnLimit: "enforced" as const,
      timeoutMinutes: "recorded" as const,
    }
    const first = page(undefined, undefined, { autonomy: { ...a, enforcement } })
    const budgets = region(first, "Budgets per attempt")
    const field = (label: string) =>
      budgets.getByLabelText(label).closest("[data-field]")?.textContent ?? ""
    expect(field("Turn limit")).toContain("Enforced")
    expect(field("Turn limit")).not.toContain("Recorded")
    expect(field("Timeout")).toContain("Recorded, not enforced")
    first.unmount()
    const flipped = {
      ...a.enforcement,
      turnLimit: "recorded" as const,
      timeoutMinutes: "enforced" as const,
    }
    const again = region(
      page(undefined, undefined, { autonomy: { ...a, enforcement: flipped } }),
      "Budgets per attempt",
    )
    const field2 = (label: string) =>
      again.getByLabelText(label).closest("[data-field]")?.textContent ?? ""
    expect(field2("Turn limit")).toContain("Recorded, not enforced")
    expect(field2("Timeout")).toContain("Enforced")
    expect(field2("Timeout")).not.toContain("Recorded")
  })

  it("keeps the mock's per-row notes out: they state rules hq does not enforce", () => {
    const text = region(page(), "Autonomy by signal class").getByRole("list").textContent ?? ""
    expect(text).not.toMatch(/50 or more|quarantined|10 or more|still being tuned|accept/i)
  })
})

describe("Tests and gates by blast radius", () => {
  it("shows the three tiers: the built-in Tier 1 paths read-only, an editable also-gate list, journeys and the checks texts", () => {
    const tiers = region(page(), "Tests and gates by blast radius")
    for (const name of [
      "Tier 1 · Irreversible",
      "Tier 2 · Core journeys",
      "Tier 3 · Everything else",
    ]) {
      expect(tiers.getByRole("heading", { name })).toBeTruthy()
    }
    const never = autonomyPolicyFixture().neverAutoMerge
    const builtIn = tiers.getByRole("list", { name: "Built-in Tier 1 paths" })
    expect(
      within(builtIn)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(never)
    expect(builtIn.querySelector("input, textarea, button")).toBeNull()
    expect(tiers.getByLabelText("Also gate these paths (one per line)")).toBeTruthy()
    expect(tiers.getByRole("button", { name: "Add journey" })).toBeTruthy()
    expect((tiers.getByLabelText("Tier 3 checks") as HTMLTextAreaElement).value).toBe(
      autonomyPolicyFixture().policy.tiers.tier3.checks,
    )
    expect(tiers.queryByText(/Gate: not set|Arrives in Phase 5/)).toBeNull()
    expect(tiers.queryByText(/auto-revert|reverts automatically|feature flag/i)).toBeNull()
  })
})

describe("Sandbox for every attempt", () => {
  it("lists the eight tools as checkboxes, labelled Recorded, not enforced as hq says, and claims nothing more", () => {
    const sandbox = region(page(), "Sandbox for every attempt")
    expect(sandbox.getAllByRole("checkbox")).toHaveLength(8)
    expect(sandbox.getByText("Recorded, not enforced")).toBeTruthy()
    expect(sandbox.queryByText(/worktree|secrets/i)).toBeNull()
    expect(sandbox.queryByText(/no secrets|fresh git/i)).toBeNull()
    expect(sandbox.queryByText(/Arrives in a later phase/)).toBeNull()
  })
})

describe("what the page never says", () => {
  it("has Pause all agents in its header and no Draft PR, auto-merge caption, tier gate text or autonomy claim", () => {
    const view = page()
    const text = view.container.textContent ?? ""
    expect(
      within(view.getByRole("banner")).getByRole("button", { name: "Pause all agents" }),
    ).toBeTruthy()
    expect(text).not.toMatch(/draft pr/i)
    expect(text).not.toMatch(/auto-merge behind a flag/i)
    expect(text).not.toMatch(/always needs green CI/i)
    expect(text).not.toMatch(/human approval, always/i)
    expect(text).not.toMatch(/auto-merged by policy|applies the default|in \d+ min/i)
    expect(text).not.toMatch(/autopilot on/i)
  })

  it("the page itself sends nothing: a click writes only through its callbacks, and none fire on render", async () => {
    const onDraft = vi.fn()
    const onSave = vi.fn()
    const onDiscard = vi.fn()
    const view = page(undefined, undefined, { onDraft, onSave, onDiscard })
    expect(onDraft).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    expect(onDiscard).not.toHaveBeenCalled()
    expect(view.container.querySelector("form, a[href]")).toBeNull()
    // nothing is edited, so there is nothing to save or discard
    expect(view.queryByRole("button", { name: "Save changes" })).toBeNull()
    expect(view.queryByRole("button", { name: "Discard" })).toBeNull()
    const user = userEvent.setup()
    await user.click(
      within(
        region(view, "Autonomy by signal class").getByRole("group", {
          name: "Level for Sentry error",
        }),
      ).getByRole("button", { name: "Open PR" }),
    )
    expect(onDraft).toHaveBeenCalledTimes(1)
    const next = onDraft.mock.calls[0]?.[0]
    expect(next.autonomy.sentry).toBe("open_pr")
    expect(onSave).not.toHaveBeenCalled()
  })

  it("carries no inline style and passes the a11y check", async () => {
    const view = page()
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})

describe("Limits set in code", () => {
  const regionEl = (view: ReturnType<typeof page>) =>
    view.getByRole("region", { name: "Limits set in code" })

  it("shows the pinned limits as read-only text, each saying 'set in code, needs a founder decision record'", () => {
    const view = page()
    const pinned = region(view, "Limits set in code")
    for (const label of [
      "Highest level",
      "Agents start work on their own",
      "Auto-merge",
      "Default answer after a timeout",
      "Merge executor",
    ]) {
      expect(pinned.getByText(label)).toBeTruthy()
    }
    expect(pinned.getAllByText(/set in code, needs a founder decision record/)).toHaveLength(5)
    // none of it is a control
    expect(regionEl(view).querySelector("button, input, select, textarea, a")).toBeNull()
  })

  it("says Off for what is undecided, Open PR as the highest level, and the readiness cap", () => {
    const pinned = region(page(), "Limits set in code")
    const row = (label: string) => pinned.getByText(label).closest("div")?.textContent ?? ""
    expect(row("Highest level")).toContain("Open PR")
    expect(row("Highest level")).toMatch(/Readiness setup is capped at Open PR/)
    expect(row("Agents start work on their own")).toContain("Off")
    expect(row("Auto-merge")).toContain("Off")
    expect(row("Default answer after a timeout")).toContain("Off")
    expect(row("Merge executor")).toContain("Off")
  })

  it("follows hq's decisions: what a founder decided reads as allowed, still read-only", () => {
    const a = autonomyPolicyFixture()
    const decided = { ...a, decisions: { ...a.decisions, autoDispatch: true } }
    const view = page(undefined, undefined, { autonomy: decided })
    const pinned = region(view, "Limits set in code")
    const row = pinned.getByText("Agents start work on their own").closest("div")?.textContent ?? ""
    expect(row).toMatch(/allowed by a founder decision/i)
    expect(regionEl(view).querySelector("button, input, select, textarea")).toBeNull()
  })

  it("the policy's own diff size and default minutes appear as text, and no field of the page edits a flag", () => {
    const view = page()
    const pinned = region(view, "Limits set in code")
    expect(pinned.getByText("Auto-merge").closest("div")?.textContent).toContain("200 lines")
    expect(
      pinned.getByText("Default answer after a timeout").closest("div")?.textContent,
    ).toContain("25 minutes")
    const fields = [...view.container.querySelectorAll("input, textarea, select")]
    for (const el of fields) {
      const name =
        el.getAttribute("aria-label") ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? ""
      expect(name, el.outerHTML.slice(0, 80)).not.toMatch(
        /flag|dispatch|diff|default|executor|auto-?merge/i,
      )
    }
  })
})

describe("the editor as the page shows it", () => {
  it("hides the bar while nothing is edited and shows it when dirty", () => {
    expect(page().queryByRole("button", { name: "Save changes" })).toBeNull()
    const draft = structuredClone(autonomyPolicyFixture().policy)
    draft.autonomy.sentry = "open_pr"
    const view = page(undefined, undefined, { draft, dirty: true })
    expect(view.getByRole("button", { name: "Save changes" })).toBeTruthy()
    expect(view.getByRole("button", { name: "Discard" })).toBeTruthy()
  })

  it("Save and Discard call the container once each, with the optional note", async () => {
    const draft = structuredClone(autonomyPolicyFixture().policy)
    draft.autonomy.sentry = "open_pr"
    const onSave = vi.fn()
    const onDiscard = vi.fn()
    const view = page(undefined, undefined, { draft, dirty: true, onSave, onDiscard })
    const user = userEvent.setup()
    await user.type(view.getByLabelText("Note for the change log (optional)"), "go")
    await user.click(view.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenCalledWith("go")
    await user.click(view.getByRole("button", { name: "Discard" }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
  })

  it("lowering attempts per item warns it may strand an item; the saved number is the 'today' one", () => {
    const draft = structuredClone(autonomyPolicyFixture().policy)
    draft.attempts.perItem = 2
    const view = page(undefined, undefined, { draft, dirty: true })
    const budgets = region(view, "Budgets per attempt")
    expect(budgets.getByText(/may be stranded/i).textContent).toMatch(/from 3 to 2/)
    expect(
      budgets.getByText(/Effective limit: 3 attempts per item today, 2 after you save/),
    ).toBeTruthy()
  })

  it("shows each violation beside the field it names, and lists a stray one in the bar", () => {
    const draft = structuredClone(autonomyPolicyFixture().policy)
    const view = page(undefined, undefined, {
      draft,
      dirty: true,
      violations: [
        { path: "autonomy.sentry", rule: "x", message: "above the ceiling" },
        { path: "attempts.perDay", rule: "x", message: "too many" },
        { path: "tiers.tier2.paths.0", rule: "x", message: "payments/** is Tier 1" },
        { path: "headroomReservePercent", rule: "x", message: "too high" },
        { path: "notifications.factory_silent", rule: "x", message: "not a channel" },
        { path: "sandboxTools.1", rule: "x", message: "unknown tool" },
        { path: "", rule: "unknown_key", message: "unknown key capUsd" },
      ],
    })
    expect(
      region(view, "Autonomy by signal class").getByText("autonomy.sentry: above the ceiling"),
    ).toBeTruthy()
    expect(region(view, "Budgets per attempt").getByText("attempts.perDay: too many")).toBeTruthy()
    expect(
      region(view, "Tests and gates by blast radius").getByText(
        "tiers.tier2.paths.0: payments/** is Tier 1",
      ),
    ).toBeTruthy()
    expect(region(view, "Plan headroom").getByText("headroomReservePercent: too high")).toBeTruthy()
    expect(
      region(view, "Heartbeat and notifications").getByText(
        "notifications.factory_silent: not a channel",
      ),
    ).toBeTruthy()
    expect(
      region(view, "Sandbox for every attempt").getByText("sandboxTools.1: unknown tool"),
    ).toBeTruthy()
    // a violation no section owns is still shown, once, in the bar
    expect(view.getAllByText(/unknown key capUsd/)).toHaveLength(1)
    expect(view.getByText("7 problems to fix before saving")).toBeTruthy()
    expect((view.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it("while saving the editor is disabled, so an edit cannot be lost, but the header control is not", () => {
    const view = page(undefined, undefined, { saving: true })
    const body = view.getByRole("group", { name: "Policy editor" })
    expect(body.tagName).toBe("FIELDSET")
    expect((body as HTMLFieldSetElement).disabled).toBe(true)
    expect(
      within(view.getByRole("banner")).getByRole("button", { name: "Pause all agents" }),
    ).toBeTruthy()
    expect(body.contains(view.getByRole("banner"))).toBe(false)
  })

  it("shows a save error and a conflict through the bar, and a notice as status text", () => {
    const view = page(undefined, undefined, {
      draft: structuredClone(autonomyPolicyFixture().policy),
      dirty: true,
      saveError: "Policy refused: autonomy.sentry: x",
      notice: "Saved as version 5.",
    })
    expect(view.getByRole("alert").textContent).toBe("Policy refused: autonomy.sentry: x")
    const notice = view.getByText("Saved as version 5.")
    expect(notice.tagName).toBe("OUTPUT")
  })

  it("shows the change log with hq's clock, loading and failed states", () => {
    const view = page(undefined, undefined, {
      changes: [
        {
          version: 2,
          at: "2026-11-17T08:00:00.000Z",
          by: "founder-1",
          note: "n",
          changes: [{ path: "attempts.perDay", before: 40, after: 30 }],
        },
      ],
    })
    const log = region(view, "Change log")
    expect(log.getByText(/Version 2/)).toBeTruthy()
    expect(log.getByText(/4h ago/)).toBeTruthy()
    view.unmount()
    const loading = page(undefined, undefined, { changes: null })
    expect(region(loading, "Change log").getByText("Loading the change log")).toBeTruthy()
    loading.unmount()
    const failed = page(undefined, undefined, { changes: null, changesFailed: true })
    expect(region(failed, "Change log").getByText(/Could not read the change log/)).toBeTruthy()
  })

  it("every control of the editor is 44 px, and nothing scrolls the page sideways", () => {
    const draft = structuredClone(autonomyPolicyFixture().policy)
    draft.autonomy.sentry = "open_pr"
    const view = page(undefined, undefined, { draft, dirty: true })
    // the header's control is the container's (its own tests hold it to 44 px): the editor and the bar are the page's
    const main = view.getByRole("group", { name: "Policy editor" }).parentElement as HTMLElement
    const own = [
      ...view
        .getByRole("group", { name: "Policy editor" })
        .querySelectorAll("button, input[type=number], input[type=text], textarea"),
      ...(view
        .getByLabelText("Note for the change log (optional)")
        .closest("div[class*=sticky]")
        ?.querySelectorAll("button, input") ?? []),
    ]
    for (const el of own) {
      expect(el.className, el.outerHTML.slice(0, 80)).toContain("min-h-touch")
    }
    for (const box of main.querySelectorAll("input[type=checkbox]")) {
      expect(box.closest("label")?.className).toContain("min-h-touch")
    }
    // fluid columns that wrap, long text that wraps
    expect(main.innerHTML).toContain("flex-wrap")
    expect(main.querySelector(".overflow-x-auto, .overflow-x-scroll")).toBeNull()
  })

  it("passes the a11y check dirty, with a violation, a warning, a conflict and a journey", async () => {
    const draft = structuredClone(autonomyPolicyFixture().policy)
    draft.attempts.perItem = 2
    draft.tiers.tier2.journeys = [{ id: "signup", name: "Sign up", paths: ["app/signup/**"] }]
    const view = page(undefined, undefined, {
      draft,
      dirty: true,
      conflict: true,
      saveError: "The policy changed since you looked.",
      violations: [{ path: "attempts.perDay", rule: "x", message: "too many" }],
      changes: [{ version: 1, at: "2026-11-17T08:00:00.000Z", by: "f", note: null, changes: [] }],
    })
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
