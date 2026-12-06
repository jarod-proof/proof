// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { HqError } from "../api/errors"
import type { ReplayReport } from "../api/schemas"
import { promotionProposalFixture, proposalViewFixture, tuningFixture } from "../test/fixtures"
import { TunerProposalCard } from "./tuner-proposal-card"

const report: ReplayReport = {
  days: 7,
  from: "2026-11-10T00:00:00.000Z",
  to: "2026-11-17T00:00:00.000Z",
  baseVersion: 1,
  evaluated: 12,
  headline: "0 of 12 starts would have been refused",
  blocked: null,
  notes: [],
  changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
  cannotReplay: ["Prompts and models"],
  limits: "A replay never re-runs an agent.",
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

const WIDENING =
  "This widens what agents may do without you for the trial. It reverts on its own after the trial unless you keep it."

function setup(over: Partial<React.ComponentProps<typeof TunerProposalCard>> = {}) {
  const props = {
    p: proposalViewFixture(),
    onReplay: vi.fn(() => Promise.resolve(report)),
    onStart: vi.fn(),
    onPromote: vi.fn(),
    onDecline: vi.fn(),
    ...over,
  }
  const view = render(<TunerProposalCard {...props} />)
  return { props, view, user: userEvent.setup() }
}

const ladderOf = (cls: string) => tuningFixture().ladder.find((l) => l.cls === cls)

describe("TunerProposalCard", () => {
  it("shows the title, Evidence, Risk and the change, with Replay and Decline, and no Start yet", () => {
    const { view } = setup()
    expect(view.getByText("Allow 2 attempts per item instead of 3")).toBeTruthy()
    expect(view.getByText("Evidence:")).toBeTruthy()
    expect(view.getByText("0 of 12 approved items needed a third attempt")).toBeTruthy()
    expect(view.getByText("Risk:")).toBeTruthy()
    expect(view.getByText("attempts.perItem: 3 -> 2")).toBeTruthy()
    expect(view.getByRole("button", { name: "Replay on past incidents" })).toBeTruthy()
    expect(view.getByRole("button", { name: "Decline" })).toBeTruthy()
    expect(view.queryByRole("button", { name: "Start experiment" })).toBeNull()
  })

  it("Start experiment appears once replayed, with the replay panel; a narrowing start is one click", async () => {
    const { view, user, props } = setup()
    await user.click(view.getByRole("button", { name: "Replay on past incidents" }))
    expect(await view.findByText("0 of 12 starts would have been refused")).toBeTruthy()
    expect(props.onReplay).toHaveBeenCalledTimes(1)
    await user.click(view.getByRole("button", { name: "Start experiment" }))
    expect(props.onStart).toHaveBeenCalledTimes(1)
  })

  it("Start on a widening proposal asks twice and sends after confirming", async () => {
    const p = proposalViewFixture({
      changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
    })
    const { view, user, props } = setup({ p })
    await user.click(view.getByRole("button", { name: "Replay on past incidents" }))
    await user.click(await view.findByRole("button", { name: "Start experiment" }))
    expect(props.onStart).not.toHaveBeenCalled()
    expect(view.getByText(WIDENING)).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Start the widening trial" }))
    expect(props.onStart).toHaveBeenCalledTimes(1)
  })

  it("a replay that hq says is blocked offers Start disabled, with the blocked message", async () => {
    const blocked = { message: "above the founders' ceiling", violations: [] }
    const { view, user, props } = setup({
      onReplay: vi.fn(() => Promise.resolve({ ...report, blocked })),
    })
    await user.click(view.getByRole("button", { name: "Replay on past incidents" }))
    expect(await view.findByText("Blocked by above the founders' ceiling")).toBeTruthy()
    const start = view.getByRole("button", { name: "Start experiment" }) as HTMLButtonElement
    expect(start.disabled).toBe(true)
    await user.click(start)
    expect(props.onStart).not.toHaveBeenCalled()
  })

  it("a failing replay says so and offers no Start", async () => {
    const onReplay = vi.fn(() =>
      Promise.reject(
        new HqError({ kind: "bad-request", status: 400, message: "Choose fewer days." }),
      ),
    )
    const { view, user } = setup({ onReplay })
    await user.click(view.getByRole("button", { name: "Replay on past incidents" }))
    expect((await view.findByRole("alert")).textContent).toContain("Choose fewer days.")
    expect(view.queryByRole("button", { name: "Start experiment" })).toBeNull()
  })

  it("Decline is one click and one call", async () => {
    const { view, user, props } = setup()
    await user.click(view.getByRole("button", { name: "Decline" }))
    expect(props.onDecline).toHaveBeenCalledTimes(1)
  })

  it("a promotion offers Approve promotion at once, behind a confirmation because it widens", async () => {
    const { view, user, props } = setup({
      p: promotionProposalFixture(),
      ladder: ladderOf("github_issue"),
    })
    expect(view.queryByRole("button", { name: "Start experiment" })).toBeNull()
    await user.click(view.getByRole("button", { name: "Approve promotion" }))
    expect(props.onPromote).not.toHaveBeenCalled()
    await user.click(view.getByRole("button", { name: "Promote" }))
    expect(props.onPromote).toHaveBeenCalledTimes(1)
  })

  it("a promotion blocked by a founder decision is disabled and says so", () => {
    const row = {
      ...ladderOf("github_issue")!,
      blockedBy: "founder_decision" as const,
      enforced: true,
    }
    const { view } = setup({ p: promotionProposalFixture(), ladder: row })
    expect(
      (view.getByRole("button", { name: "Approve promotion" }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(view.getByText("Waiting for a founder decision")).toBeTruthy()
  })

  it("a promotion on a ladder row with enforced false says it is only recorded", () => {
    const { view } = setup({
      p: promotionProposalFixture(),
      ladder: { ...ladderOf("github_issue")!, enforced: false },
    })
    expect(
      view.getByText("Recorded: applies when the founders decide autonomous starts"),
    ).toBeTruthy()
  })

  it("every button is disabled while a write is pending", () => {
    const { view } = setup({ pending: true })
    for (const b of view.getAllByRole("button"))
      expect((b as HTMLButtonElement).disabled).toBe(true)
  })

  it("renders title, evidence and risk as text, never as markup", () => {
    const bad = '<img src=x onerror="alert(1)">'
    const { view } = setup({ p: proposalViewFixture({ title: bad, evidence: bad, risk: bad }) })
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getAllByText(bad)).toHaveLength(3)
  })

  it("is touch sized, unstyled inline and free of a11y violations", async () => {
    const { view, user } = setup()
    await user.click(view.getByRole("button", { name: "Replay on past incidents" }))
    await view.findByText("0 of 12 starts would have been refused")
    expect(view.container.innerHTML).not.toMatch(/\sstyle=/)
    for (const b of view.container.querySelectorAll("button")) {
      expect(b.className).toContain("min-h-touch")
    }
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
