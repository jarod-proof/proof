// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { CommentState } from "../api/schemas"
import { PinLayer, pinPosition } from "./pin-layer"

const pin = (number: number, x: number, y: number, state: CommentState = "open") => ({
  number,
  state,
  x,
  y,
})

describe("PinLayer", () => {
  it("draws one button per pin, labelled 'Comment <n>, <state>', at the mock's anchors on the 5 percent grid", () => {
    const view = render(
      <PinLayer
        pins={[
          pin(1, 90, 10, "resolved"),
          pin(2, 95, 20, "resolved"),
          pin(3, 95, 70, "open"),
          pin(4, 5, 95, "resolved"),
          pin(5, 5, 45, "resolved"),
        ]}
        onPick={() => {}}
      />,
    )
    const at = (name: string) => view.getByRole("button", { name }).className
    expect(at("Comment 1, resolved")).toContain("left-[90%]")
    expect(at("Comment 1, resolved")).toContain("top-[10%]")
    expect(at("Comment 2, resolved")).toContain("left-[95%]")
    expect(at("Comment 2, resolved")).toContain("top-[20%]")
    expect(at("Comment 3, open")).toContain("left-[95%]")
    expect(at("Comment 3, open")).toContain("top-[70%]")
    expect(at("Comment 4, resolved")).toContain("left-[5%]")
    expect(at("Comment 4, resolved")).toContain("top-[95%]")
    expect(at("Comment 5, resolved")).toContain("left-[5%]")
    expect(at("Comment 5, resolved")).toContain("top-[45%]")
  })

  it("snaps an anchor off the grid to the nearest 5 percent", () => {
    const view = render(<PinLayer pins={[pin(1, 47, 63)]} onPick={() => {}} />)
    const cls = view.getByRole("button", { name: "Comment 1, open" }).className
    expect(cls).toContain("left-[45%]")
    expect(cls).toContain("top-[65%]")
  })

  it("has a class for every value from 0 to 100 in steps of 5, on both axes", () => {
    for (let v = 0; v <= 100; v += 5) {
      const { left, top } = pinPosition(v, v)
      expect(left).toBe(`left-[${v}%]`)
      expect(top).toBe(`top-[${v}%]`)
    }
  })

  it("colours open and waiting pins solar and resolved ones success, and reads a waiting pin as open", () => {
    const view = render(
      <PinLayer
        pins={[
          pin(1, 10, 10, "resolved"),
          pin(2, 20, 20, "open"),
          pin(3, 30, 30, "waiting_for_you"),
        ]}
        onPick={() => {}}
      />,
    )
    const marks = (name: string) =>
      view.getByRole("button", { name }).querySelector("span") as HTMLElement
    expect(marks("Comment 1, resolved").className).toContain("bg-success")
    expect(marks("Comment 2, open").className).toContain("bg-solar")
    expect(marks("Comment 3, open").className).toContain("bg-solar")
    expect(view.queryByRole("button", { name: /waiting/i })).toBeNull()
  })

  it("is 28 px to look at and 44 px to hit", () => {
    const view = render(<PinLayer pins={[pin(1, 10, 10)]} onPick={() => {}} />)
    const button = view.getByRole("button", { name: "Comment 1, open" })
    expect(button.className).toContain("min-h-touch")
    expect(button.className).toContain("min-w-touch")
    expect((button.querySelector("span") as HTMLElement).className).toContain("size-7")
  })

  it("calls onPick with the number of the pin", async () => {
    const onPick = vi.fn()
    const view = render(<PinLayer pins={[pin(1, 10, 10), pin(3, 40, 40)]} onPick={onPick} />)
    await userEvent.setup().click(view.getByRole("button", { name: "Comment 3, open" }))
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(3)
  })

  it("draws no pin that is outside 0 to 100 or not a whole number", () => {
    const view = render(
      <PinLayer
        pins={[pin(1, 103, 10), pin(2, -5, 10), pin(3, 10, 101), pin(4, 12.5, 10), pin(5, 100, 0)]}
        onPick={() => {}}
      />,
    )
    expect(view.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Comment 5, open",
    ])
  })

  it("has no inline style and no accessibility violations", async () => {
    const view = render(
      <PinLayer pins={[pin(1, 10, 10), pin(2, 90, 90, "resolved")]} onPick={() => {}} />,
    )
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
