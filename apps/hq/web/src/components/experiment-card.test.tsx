// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { experimentFixture } from "../test/fixtures"
import { ExperimentCard } from "./experiment-card"

describe("ExperimentCard", () => {
  it("an experiment card shows 9 of 15 items as a progress element with value 60 and its guardrail text", () => {
    const view = render(<ExperimentCard e={experimentFixture()} />)
    const bar = view.container.querySelector("progress") as HTMLProgressElement
    expect(bar.value).toBe(60)
    expect(bar.max).toBe(100)
    expect(view.getByText("9 of 15 items")).toBeTruthy()
    expect(view.getByText("So far:")).toBeTruthy()
    expect(view.getByText("changeFailRate 4.2 against a baseline of 5")).toBeTruthy()
    expect(view.getByText("Guardrail:")).toBeTruthy()
    expect(view.getByText(/Change failure rate under 10%/)).toBeTruthy()
    expect(view.getByText("Fewer attempts a day")).toBeTruthy()
    expect(view.getByText("Running")).toBeTruthy()
    expect(view.getByText("attempts.perDay 40 to 20")).toBeTruthy()
    expect(view.getByText("A tighter daily cap loses no merged work")).toBeTruthy()
  })

  it("shows 'Not measured' as words, never as a 0% bar", () => {
    const e = experimentFixture({
      status: "reverted",
      label: "Reverted",
      decision: "reverted_founder",
      progress: { done: 0, of: 15, pct: 0, label: "Not measured" },
      sofar: "",
    })
    const view = render(<ExperimentCard e={e} />)
    expect(view.getByText("Not measured")).toBeTruthy()
    expect(view.container.querySelector("progress")).toBeNull()
    expect(view.getByText("Reverted by a founder")).toBeTruthy()
  })

  it("a revert_failed experiment says the revert needs you and shows Revert", async () => {
    const onDecide = vi.fn()
    const e = experimentFixture({
      status: "revert_failed",
      label: "Revert failed: a founder has to act",
      tone: "bad",
      decision: "revert_failed",
    })
    const view = render(<ExperimentCard e={e} onDecide={onDecide} />)
    expect(view.getByText(/The revert needs you/)).toBeTruthy()
    await userEvent.setup().click(view.getByRole("button", { name: "Revert" }))
    expect(onDecide).toHaveBeenCalledWith("revert")
    expect(view.queryByRole("button", { name: "Keep" })).toBeNull()
  })

  it("a running card offers Revert only, and a card with no onDecide offers nothing", async () => {
    const onDecide = vi.fn()
    const view = render(<ExperimentCard e={experimentFixture()} onDecide={onDecide} />)
    expect(view.getAllByRole("button").map((b) => b.textContent)).toEqual(["Revert"])
    view.unmount()
    const plain = render(<ExperimentCard e={experimentFixture()} />)
    expect(plain.queryAllByRole("button")).toHaveLength(0)
  })

  it("an awaiting_founder widening card says when it reverts and asks twice before Keep", async () => {
    const onDecide = vi.fn()
    const e = experimentFixture({
      status: "awaiting_founder",
      label: "Waiting for a founder",
      tone: "attention",
      awaitingFounder: true,
      widening: true,
      expiresAt: "2026-11-24T09:00:00.000Z",
    })
    const user = userEvent.setup()
    const view = render(<ExperimentCard e={e} onDecide={onDecide} />)
    expect(view.getByText("Reverts on 2026-11-24 unless you keep it")).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Keep" }))
    expect(onDecide).not.toHaveBeenCalled()
    expect(view.getByText(/Keeping this widens what agents may do without you/)).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Keep the widening" }))
    expect(onDecide).toHaveBeenCalledTimes(1)
    expect(onDecide).toHaveBeenCalledWith("keep")
  })

  it("an awaiting_founder experiment that does not widen keeps with one click", async () => {
    const onDecide = vi.fn()
    const e = experimentFixture({
      status: "awaiting_founder",
      label: "Waiting for a founder",
      awaitingFounder: true,
      widening: false,
    })
    const view = render(<ExperimentCard e={e} onDecide={onDecide} />)
    await userEvent.setup().click(view.getByRole("button", { name: "Keep" }))
    expect(onDecide).toHaveBeenCalledWith("keep")
  })

  it("disables every button while a write is pending", () => {
    const view = render(<ExperimentCard e={experimentFixture()} onDecide={vi.fn()} pending />)
    for (const b of view.getAllByRole("button"))
      expect((b as HTMLButtonElement).disabled).toBe(true)
  })

  it("renders a title, hypothesis and guardrail text as text, never as markup", () => {
    const bad = '<img src=x onerror="alert(1)">'
    const e = experimentFixture({
      title: bad,
      hypothesis: bad,
      sofar: bad,
      guardrails: [{ id: "changeFailRate", text: bad, state: "within" }],
    })
    const view = render(<ExperimentCard e={e} />)
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.getAllByText(bad).length).toBeGreaterThanOrEqual(3)
  })

  it("every control is touch sized, nothing is styled inline, and it has no a11y violations", async () => {
    const e = experimentFixture({
      status: "awaiting_founder",
      awaitingFounder: true,
      widening: true,
    })
    const view = render(<ExperimentCard e={e} onDecide={vi.fn()} />)
    expect(view.container.innerHTML).not.toMatch(/\sstyle=/)
    for (const b of view.container.querySelectorAll("button")) {
      expect(b.className).toContain("min-h-touch")
    }
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
