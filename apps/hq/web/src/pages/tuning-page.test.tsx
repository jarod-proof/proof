// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { act, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { HqError } from "../api/errors"
import type { ReplayReport, TuningView } from "../api/schemas"
import {
  autonomyPolicyFixture,
  emptyTuningFixture,
  experimentFixture,
  promotionProposalFixture,
  proposalViewFixture,
  tuningFixture,
} from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { TuningPage, type TuningPageProps } from "./tuning-page"

const here = dirname(fileURLToPath(import.meta.url))

const WIDENING =
  "This widens what agents may do without you for the trial. It reverts on its own after the trial unless you keep it."

const report: ReplayReport = {
  days: 7,
  from: "2026-11-10T00:00:00.000Z",
  to: "2026-11-17T00:00:00.000Z",
  baseVersion: 1,
  evaluated: 12,
  headline: "0 of 12 starts would have been refused",
  blocked: null,
  notes: [],
  changes: [],
  cannotReplay: [],
  limits: "",
  startsRefused: 0,
  startsNewlyAllowed: 0,
  dispatch: { allowedBefore: 12, allowedAfter: 12 },
  mergeByPolicyBefore: 0,
  mergeByPolicy: 0,
  mergeByPolicyLaterReopened: 0,
  mergeStaysFounder: { total: 12, tiers: {}, reasons: {} },
  rowsTotal: 0,
  rows: [],
}

const widening = () =>
  proposalViewFixture({
    id: "proposal-exp-2",
    title: "Allow 50 attempts a day",
    changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
  })

async function page(view: TuningView = tuningFixture(), over: Partial<TuningPageProps> = {}) {
  const props: TuningPageProps = {
    view,
    policy: autonomyPolicyFixture().policy,
    onCreate: vi.fn(() => Promise.resolve(true)),
    onDecideExperiment: vi.fn(() => Promise.resolve()),
    onDecideProposal: vi.fn(() => Promise.resolve()),
    onReplay: vi.fn(() => Promise.resolve(report)),
    onValidate: vi.fn(() => Promise.resolve({ ok: true, violations: [] })),
    pending: null,
    error: null,
    ...over,
  }
  const { default: userEvent } = await import("@testing-library/user-event")
  const rendered = await renderInRouter(<TuningPage {...props} />)
  return { ...rendered, props, user: userEvent.setup() }
}

describe("TuningPage", () => {
  it("every mock element is present by its label: Replay past incidents, New experiment, the four loop steps, Running experiments, Proposed by the tuner agent, 'drafted from the last 7 days of events', Evidence, Risk, Decline, Earned autonomy, 'Freedom goes up on evidence and comes back down on reopens.', Change log", async () => {
    const view = await page()
    for (const name of ["Replay past incidents", "New experiment"]) {
      expect(view.getByRole("button", { name }), name).toBeTruthy()
    }
    expect(view.getByRole("heading", { level: 1, name: "Tuning" })).toBeTruthy()
    expect(
      view.getByText("every knob is versioned config, every change is an experiment"),
    ).toBeTruthy()
    for (const step of ["Measure", "Propose", "Test", "Keep or revert"]) {
      expect(view.getByText(step), step).toBeTruthy()
    }
    for (const name of [
      "Running experiments",
      "Proposed by the tuner agent",
      "Earned autonomy",
      "Change log",
    ]) {
      expect(view.getByRole("heading", { level: 2, name }), name).toBeTruthy()
    }
    expect(view.getByText("drafted from the last 7 days of events")).toBeTruthy()
    expect(view.getAllByText("Evidence:").length).toBeGreaterThan(0)
    expect(view.getAllByText("Risk:").length).toBeGreaterThan(0)
    expect(view.getAllByRole("button", { name: "Decline" }).length).toBeGreaterThan(0)
    expect(
      view.getByText("Freedom goes up on evidence and comes back down on reopens."),
    ).toBeTruthy()
  })

  it("shows the running experiment, the ladder and the change log with its experiment and result", async () => {
    const view = await page()
    const running = view.getByRole("region", { name: "Running experiments" })
    expect(within(running).getByText("9 of 15 items")).toBeTruthy()
    expect(view.getByTestId("ladder-github_issue")).toBeTruthy()
    const log = view.getByRole("region", { name: "Change log" })
    expect(
      within(log).getByRole("link", { name: "Experiment #1: Fewer attempts a day" }),
    ).toBeTruthy()
    expect(within(log).getByText("(Trial running)")).toBeTruthy()
  })

  it("words a kept and a reverted experiment in the change log, with the reason", async () => {
    const base = tuningFixture()
    const kept = experimentFixture({
      id: "exp-2",
      number: 2,
      status: "kept",
      label: "Kept",
      decision: "kept_founder",
      title: "Kept one",
    })
    const reverted = experimentFixture({
      id: "exp-3",
      number: 3,
      status: "reverted",
      label: "Reverted",
      decision: "reverted_guardrail",
      title: "Reverted one",
    })
    const entry = (version: number, e: typeof kept) => ({
      version,
      at: "2026-11-16T09:00:00.000Z",
      by: "user-1",
      note: `Experiment #${e.number}`,
      changes: [{ path: "attempts.perDay", before: 20, after: 40 }],
      experiment: { id: e.id, number: e.number, title: e.title, status: e.status },
    })
    const view = await page({
      ...base,
      experiments: [reverted, kept, ...base.experiments],
      changeLog: [entry(3, reverted), entry(2, kept), ...base.changeLog],
    })
    expect(view.getByText("(Kept)")).toBeTruthy()
    expect(view.getByText("(Reverted: a guardrail tripped)")).toBeTruthy()
  })

  it("says 'No experiments yet' with none, and a proposal and ladder section still render", async () => {
    const view = await page(emptyTuningFixture())
    expect(view.getByText("No experiments yet")).toBeTruthy()
    expect(view.getByText("No proposals right now")).toBeTruthy()
    expect(view.getByTestId("ladder-github_issue")).toBeTruthy()
    expect(view.getByText(/No saved versions yet/)).toBeTruthy()
  })

  it("New experiment opens the form, and Replay past incidents opens it without an alert while there is no draft", async () => {
    const view = await page()
    expect(view.queryByRole("form", { name: "New experiment" })).toBeNull()
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    expect(view.getByRole("form", { name: "New experiment" })).toBeTruthy()
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    expect(view.queryByRole("form", { name: "New experiment" })).toBeNull()
    await view.user.click(view.getByRole("button", { name: "Replay past incidents" }))
    expect(view.getByRole("form", { name: "New experiment" })).toBeTruthy()
    // nothing is drafted: nothing is replayed and the form does not open with a complaint
    expect(view.queryByRole("alert")).toBeNull()
    expect(view.props.onReplay).not.toHaveBeenCalled()
  })

  it("Replay past incidents replays the draft once a setting is chosen", async () => {
    const view = await page()
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    await view.user.selectOptions(view.getByLabelText("Setting"), "attempts.perDay")
    await view.user.clear(view.getByLabelText("New value"))
    await view.user.type(view.getByLabelText("New value"), "20")
    await view.user.click(view.getByRole("button", { name: "Replay past incidents" }))
    await within(view.getByRole("form", { name: "New experiment" })).findByText(
      "0 of 12 starts would have been refused",
    )
    expect(view.props.onReplay).toHaveBeenCalledWith([{ path: "attempts.perDay", after: 20 }])
  })

  it("a failed policy read shows an error block with Retry in place of the form", async () => {
    const onRetryPolicy = vi.fn()
    const view = await page(tuningFixture(), {
      policy: null,
      policyError: new HqError({ kind: "server", status: 500, message: "boom" }),
      onRetryPolicy,
    })
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    const alert = view.getByRole("alert")
    expect(alert.textContent).toContain("hq had a problem")
    expect(view.queryByText("Loading the policy")).toBeNull()
    await view.user.click(within(alert).getByRole("button", { name: "Retry" }))
    expect(onRetryPolicy).toHaveBeenCalledTimes(1)
  })

  it("Start on a widening tuner proposal shows the same ConfirmInline and the POST goes out once after confirming", async () => {
    // the write is still on its way when the second click lands
    const onDecideProposal = vi.fn(() => new Promise<void>(() => {}))
    const base = tuningFixture()
    const view = await page({ ...base, proposals: [widening()] }, { onDecideProposal })
    await view.user.click(view.getByRole("button", { name: "Replay on past incidents" }))
    await view.user.click(await view.findByRole("button", { name: "Start experiment" }))
    expect(onDecideProposal).not.toHaveBeenCalled()
    expect(view.getByText(WIDENING)).toBeTruthy()
    const confirm = view.getByRole("button", { name: "Start the widening trial" })
    act(() => {
      confirm.click()
      confirm.click()
    })
    expect(onDecideProposal).toHaveBeenCalledTimes(1)
    expect(onDecideProposal).toHaveBeenCalledWith("proposal-exp-2", "start")
  })

  it("an awaiting_founder widening card says when it reverts and keeps once after a confirmation, once only on a double click", async () => {
    const onDecideExperiment = vi.fn(() => new Promise<void>(() => {}))
    const base = tuningFixture()
    const awaiting = experimentFixture({
      status: "awaiting_founder",
      label: "Waiting for a founder",
      awaitingFounder: true,
      widening: true,
      expiresAt: "2026-11-24T09:00:00.000Z",
    })
    const view = await page({ ...base, experiments: [awaiting] }, { onDecideExperiment })
    expect(view.getByText("Reverts on 2026-11-24 unless you keep it")).toBeTruthy()
    await view.user.click(view.getByRole("button", { name: "Keep" }))
    expect(onDecideExperiment).not.toHaveBeenCalled()
    const confirm = view.getByRole("button", { name: "Keep the widening" })
    act(() => {
      confirm.click()
      confirm.click()
    })
    expect(onDecideExperiment).toHaveBeenCalledTimes(1)
    expect(onDecideExperiment).toHaveBeenCalledWith("exp-1", "keep")
  })

  it("Revert on a revert_failed card is one call and the card says the revert needs you", async () => {
    const onDecideExperiment = vi.fn(() => Promise.resolve())
    const failed = experimentFixture({
      status: "revert_failed",
      label: "Revert failed",
      decision: "revert_failed",
      tone: "bad",
    })
    const view = await page({ ...tuningFixture(), experiments: [failed] }, { onDecideExperiment })
    expect(view.getByText(/The revert needs you/)).toBeTruthy()
    await view.user.click(view.getByRole("button", { name: "Revert" }))
    expect(onDecideExperiment).toHaveBeenCalledWith("exp-1", "revert")
  })

  it("Decline calls onDecideProposal once, for the card it is on", async () => {
    const view = await page()
    const card = view
      .getByText("Allow 2 attempts per item instead of 3")
      .closest("li") as HTMLElement
    await view.user.click(within(card).getByRole("button", { name: "Decline" }))
    expect(view.props.onDecideProposal).toHaveBeenCalledTimes(1)
    expect(view.props.onDecideProposal).toHaveBeenCalledWith("proposal-exp-1", "decline")
  })

  it("promotion blocked by a founder decision is disabled with 'Waiting for a founder decision'; a promotion card on a ladder row with enforced false says 'Recorded: applies when the founders decide autonomous starts'; the replay panel shows 'Blocked by <message>' from report.blocked", async () => {
    const base = tuningFixture()
    const blocked = {
      ...base,
      proposals: [promotionProposalFixture()],
      ladder: base.ladder.map((l) =>
        l.cls === "github_issue"
          ? { ...l, blockedBy: "founder_decision" as const, enforced: true }
          : l,
      ),
    }
    const first = await page(blocked)
    expect(
      (first.getByRole("button", { name: "Approve promotion" }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(first.getAllByText("Waiting for a founder decision").length).toBeGreaterThanOrEqual(2)
    first.unmount()

    const second = await page({ ...base, proposals: [promotionProposalFixture()] })
    expect(
      second.getByText("Recorded: applies when the founders decide autonomous starts"),
    ).toBeTruthy()
    second.unmount()

    const refusal = {
      message: "autonomy.github_issue is above the founders' ceiling",
      violations: [],
    }
    const third = await page(
      { ...base, proposals: [proposalViewFixture()] },
      { onReplay: vi.fn(() => Promise.resolve({ ...report, blocked: refusal })) },
    )
    await third.user.click(third.getByRole("button", { name: "Replay on past incidents" }))
    expect(await third.findByText(`Blocked by ${refusal.message}`)).toBeTruthy()
    expect(
      (third.getByRole("button", { name: "Start experiment" }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it("Approve promotion confirms, then sends promote once", async () => {
    const view = await page({ ...tuningFixture(), proposals: [promotionProposalFixture()] })
    await view.user.click(view.getByRole("button", { name: "Approve promotion" }))
    expect(view.props.onDecideProposal).not.toHaveBeenCalled()
    await view.user.click(view.getByRole("button", { name: "Promote" }))
    expect(view.props.onDecideProposal).toHaveBeenCalledTimes(1)
    expect(view.props.onDecideProposal).toHaveBeenCalledWith("proposal-promo-1", "promote")
  })

  it("disables every founder button while a write is pending and shows the error", async () => {
    const view = await page(tuningFixture(), {
      pending: "proposal-exp-1",
      error: "That was already decided.",
    })
    expect(view.getByRole("alert").textContent).toContain("That was already decided.")
    const form = view.getByRole("region", { name: "Proposed by the tuner agent" })
    for (const b of within(form).getAllByRole("button")) {
      expect((b as HTMLButtonElement).disabled).toBe(true)
    }
    for (const name of ["New experiment"]) {
      expect((view.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false)
    }
  })

  it("renders server text as text: titles, hypotheses, reasons and evidence", async () => {
    const bad = '<img src=x onerror="alert(1)">'
    const base = tuningFixture()
    const view = await page({
      ...base,
      experiments: [experimentFixture({ title: bad, hypothesis: bad })],
      proposals: [proposalViewFixture({ title: bad, evidence: bad, risk: bad })],
    })
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getAllByText(bad).length).toBeGreaterThanOrEqual(4)
  })

  it("no inline style, no colour literal", async () => {
    const view = await page()
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    expect(view.container.innerHTML).not.toMatch(/\sstyle=/)
    const files = [
      "../pages/tuning-page.tsx",
      "../containers/tuning.tsx",
      "../routes/tuning.tsx",
      "../components/loop-strip.tsx",
      "../components/experiment-card.tsx",
      "../components/tuner-proposal-card.tsx",
      "../components/ladder-list.tsx",
      "../components/new-experiment-form.tsx",
      "../components/replay-panel.tsx",
    ]
    for (const file of files) {
      const text = readFileSync(resolve(here, file), "utf8")
      expect(text, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\bstyle=/)
    }
  })

  it("390 px, `min-h-touch`: nothing scrolls sideways and every control is touch sized", async () => {
    const view = await page()
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    expect(view.container.innerHTML).not.toMatch(/overflow-x-(scroll|auto)|min-w-\[\d{4}/)
    // The change log's experiment links are Phase 5's PolicyChangeLog (inline text links): not ours to size.
    for (const c of view.container.querySelectorAll(
      "button, select, textarea, input:not([type=checkbox])",
    )) {
      expect(c.className, c.outerHTML).toContain("min-h-touch")
    }
  })

  it("has no a11y violations: the full screen", async () => {
    const view = await page()
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("has no a11y violations: the form open with a replay shown", async () => {
    const view = await page()
    await view.user.click(view.getByRole("button", { name: "New experiment" }))
    const card = view
      .getByText("Allow 2 attempts per item instead of 3")
      .closest("li") as HTMLElement
    await view.user.click(within(card).getByRole("button", { name: "Replay on past incidents" }))
    await within(card).findByRole("region", { name: "Replay on past incidents" })
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("has no a11y violations: empty", async () => {
    const view = await page(emptyTuningFixture())
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("has no a11y violations: waiting, revert failed, a pending write and an error", async () => {
    const view = await page(
      {
        ...tuningFixture(),
        experiments: [
          experimentFixture({
            id: "exp-3",
            number: 3,
            status: "awaiting_founder",
            awaitingFounder: true,
            widening: true,
            expiresAt: "2026-11-24T09:00:00.000Z",
          }),
          experimentFixture({
            id: "exp-2",
            number: 2,
            status: "revert_failed",
            decision: "revert_failed",
            tone: "bad",
          }),
          experimentFixture({
            id: "exp-1",
            number: 1,
            status: "reverted",
            decision: "reverted_guardrail",
            progress: { done: 0, of: 15, pct: 0, label: "Not measured" },
          }),
        ],
      },
      { error: "hq refused", pending: "x", notice: "Declined." },
    )
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
