// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { HqError } from "../api/errors"
import type { LadderEntryView } from "../api/schemas"
import { experimentFixture, promotionProposalFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { type TuningDecisionsProps, TuningDecisionsSection } from "./tuning-decisions-section"

const HOSTILE = '<img src=x onerror="alert(1)">'

const HELD = [
  { id: "changeFailRate", text: "Change failure rate under 10%", state: "within" },
] as const

function widening(over: Parameters<typeof experimentFixture>[0] = {}) {
  return experimentFixture({
    status: "awaiting_founder",
    awaitingFounder: true,
    widening: true,
    changeText: "attempts.perDay 40 to 50",
    guardrails: [...HELD],
    ...over,
  })
}

function ladderRow(over: Partial<LadderEntryView> = {}): LadderEntryView {
  return {
    cls: "github_issue",
    label: "GitHub issues",
    connected: true,
    level: "observe",
    nextLevel: "open_pr",
    rule: "rule",
    progress: { have: 10, need: 10, label: "10 of 10" },
    eligible: true,
    blockedBy: null,
    demotionDue: false,
    anchorItemId: null,
    counted: [],
    enforced: true,
    ...over,
  }
}

function props(over: Partial<TuningDecisionsProps> = {}): TuningDecisionsProps {
  return {
    experiments: [widening()],
    proposals: [promotionProposalFixture({ evidence: "20 clean merges, 0 reopens" })],
    onKeep: vi.fn(),
    onRevert: vi.fn(),
    onApprove: vi.fn(),
    onDecline: vi.fn(),
    pending: null,
    ...over,
  }
}

describe("TuningDecisionsSection", () => {
  it("shows a keep-or-revert card and an earned-autonomy card with the amber count", async () => {
    const view = await renderInRouter(<TuningDecisionsSection {...props()} />)
    const region = view.getByRole("region", { name: /Tuning decisions/ })
    expect(region.querySelector("h2")?.textContent).toBe("Tuning decisions2")
    expect(region.querySelector("h2 span")?.className).toContain("bg-solar")
    const trial = within(region).getByRole("article", {
      name: "Fewer attempts a day · keep or revert",
    })
    expect(trial.textContent).toContain(
      "Trial finished, guardrails held, this widens what agents may do without you",
    )
    expect(within(trial).getByRole("button", { name: "Keep" })).toBeTruthy()
    expect(within(trial).getByRole("button", { name: "Revert" })).toBeTruthy()
    const promo = within(region).getByRole("article", { name: "GitHub issues · earned autonomy" })
    expect(promo.textContent).toContain("20 clean merges, 0 reopens")
    expect(within(promo).getByRole("button", { name: "Approve promotion" })).toBeTruthy()
    expect(within(promo).getByRole("button", { name: "Decline" })).toBeTruthy()
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("a revert_failed trial offers Revert only", async () => {
    const view = await renderInRouter(
      <TuningDecisionsSection
        {...props({ experiments: [experimentFixture({ status: "revert_failed" })], proposals: [] })}
      />,
    )
    expect(view.queryByRole("button", { name: "Keep" })).toBeNull()
    expect(view.getByRole("button", { name: "Revert" })).toBeTruthy()
  })

  it("Keep on a widening and Approve promotion ask first; Revert and Decline call up at once", async () => {
    const p = props()
    const view = await renderInRouter(<TuningDecisionsSection {...p} />)
    fireEvent.click(view.getByRole("button", { name: "Keep" }))
    fireEvent.click(view.getByRole("button", { name: "Approve promotion" }))
    expect(p.onKeep).not.toHaveBeenCalled()
    expect(p.onApprove).not.toHaveBeenCalled()
    expect(view.container.textContent).toContain(
      "Keeping this widens what agents may do without you, and it stays that way.",
    )
    fireEvent.click(view.getByRole("button", { name: "Keep the widening" }))
    fireEvent.click(view.getByRole("button", { name: "Promote" }))
    fireEvent.click(view.getByRole("button", { name: "Revert" }))
    fireEvent.click(view.getByRole("button", { name: "Decline" }))
    expect(p.onKeep).toHaveBeenCalledExactlyOnceWith("exp-1")
    expect(p.onApprove).toHaveBeenCalledExactlyOnceWith("proposal-promo-1")
    expect(p.onRevert).toHaveBeenCalledExactlyOnceWith("exp-1")
    expect(p.onDecline).toHaveBeenCalledExactlyOnceWith("proposal-promo-1")
  })

  it("a non-widening trial keeps with one click and gets T15's waiting line, not the widening reason", async () => {
    const p = props({
      experiments: [widening({ widening: false, changeText: "attempts.perDay 40 to 20" })],
      proposals: [],
    })
    const view = await renderInRouter(<TuningDecisionsSection {...p} />)
    const card = view.getByRole("article", { name: /keep or revert/ })
    expect(card.textContent).toContain("Waiting for a founder: keep it or revert it.")
    expect(card.textContent).not.toContain("this widens what agents may do")
    fireEvent.click(within(card).getByRole("button", { name: "Keep" }))
    expect(p.onKeep).toHaveBeenCalledExactlyOnceWith("exp-1")
  })

  it("a widening with an unmeasured or breached guardrail does not claim the guardrails held", async () => {
    for (const state of ["no_data", "breached"] as const) {
      const view = await renderInRouter(
        <TuningDecisionsSection
          {...props({
            experiments: [
              widening({
                guardrails: [
                  { id: "changeFailRate", text: "Change failure rate under 10%", state },
                ],
              }),
            ],
            proposals: [],
          })}
        />,
      )
      const card = view.getByRole("article", { name: /keep or revert/ })
      expect(card.textContent).toContain("Waiting for a founder: keep it or revert it.")
      expect(card.textContent).not.toContain("guardrails held")
      view.unmount()
    }
  })

  it("a widening whose guardrails are only on watch still says they held", async () => {
    const view = await renderInRouter(
      <TuningDecisionsSection
        {...props({
          experiments: [
            widening({
              guardrails: [
                { id: "changeFailRate", text: "Change failure rate under 10%", state: "watch" },
              ],
            }),
          ],
          proposals: [],
        })}
      />,
    )
    expect(view.getByRole("article", { name: /keep or revert/ }).textContent).toContain(
      "Trial finished, guardrails held, this widens what agents may do without you",
    )
  })

  it("a promotion blocked by readiness is held with the readiness line", async () => {
    const view = await renderInRouter(
      <TuningDecisionsSection
        {...props({ experiments: [], ladder: [ladderRow({ blockedBy: "readiness" })] })}
      />,
    )
    expect(
      (view.getByRole("button", { name: "Approve promotion" }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(view.container.textContent).toContain("Waiting for the repo's readiness checks")
    expect(view.container.textContent).not.toContain("Waiting for a founder decision")
  })

  it("holds a blocked promotion and says when levels are only recorded", async () => {
    const view = await renderInRouter(
      <TuningDecisionsSection
        {...props({
          experiments: [],
          ladder: [ladderRow({ blockedBy: "founder_decision", enforced: false })],
        })}
      />,
    )
    expect(
      (view.getByRole("button", { name: "Approve promotion" }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(view.container.textContent).toContain("Waiting for a founder decision")
    expect(view.container.textContent).toContain(
      "Recorded: applies when the founders decide autonomous starts",
    )
    view.unmount()
    const ready = await renderInRouter(
      <TuningDecisionsSection {...props({ experiments: [], ladder: [ladderRow()] })} />,
    )
    expect(ready.container.textContent).not.toContain("Recorded:")
  })

  it("disables every control while a write is on its way", async () => {
    const view = await renderInRouter(<TuningDecisionsSection {...props({ pending: "exp-1" })} />)
    for (const b of view.getAllByRole("button"))
      expect((b as HTMLButtonElement).disabled).toBe(true)
  })

  it("says Nothing from Tuning waits for you, with no count", async () => {
    const view = await renderInRouter(
      <TuningDecisionsSection {...props({ experiments: [], proposals: [] })} />,
    )
    const region = view.getByRole("region", { name: "Tuning decisions" })
    expect(within(region).getByText("Nothing from Tuning waits for you")).toBeTruthy()
    expect(region.querySelector("h2 span")).toBeNull()
  })

  it("has its own loading and error states", async () => {
    const loading = await renderInRouter(
      <TuningDecisionsSection {...props({ load: { status: "loading" } })} />,
    )
    expect(loading.getByText(/Loading/)).toBeTruthy()
    expect(loading.queryAllByRole("article")).toEqual([])
    loading.unmount()
    const onRetry = vi.fn()
    const error = new HqError({ kind: "server", status: 500, message: "boom" })
    const failed = await renderInRouter(
      <TuningDecisionsSection {...props({ load: { status: "error", error, onRetry } })} />,
    )
    fireEvent.click(failed.getByRole("button", { name: /Try again|Retry/ }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("renders hostile text as text, shows a card's error, and uses no inline style", async () => {
    const view = await renderInRouter(
      <TuningDecisionsSection
        {...props({
          experiments: [widening({ title: HOSTILE })],
          proposals: [promotionProposalFixture({ title: HOSTILE, evidence: HOSTILE })],
          errors: { "exp-1": "Already decided." },
        })}
      />,
    )
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.container.textContent).toContain(HOSTILE)
    expect(view.getByRole("alert").textContent).toBe("Already decided.")
    expect(view.container.querySelector("[style]")).toBeNull()
  })
})
