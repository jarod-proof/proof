import { describe, expect, it } from "vitest"

import { diffLines } from "./diff"

describe("diffLines", () => {
  it("a, b, c against a, c, d is same a, del b, same c, add d", () => {
    expect(diffLines("a\nb\nc", "a\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ])
  })
  it("equal texts are all same; empty sides are all add or all del", () => {
    expect(diffLines("a\nb", "a\nb").map((l) => l.kind)).toEqual(["same", "same"])
    expect(diffLines("", "a\nb")).toEqual([
      { kind: "add", text: "a" },
      { kind: "add", text: "b" },
    ])
    expect(diffLines("a", "")).toEqual([{ kind: "del", text: "a" }])
    expect(diffLines("", "")).toEqual([])
  })
  it("a replaced line is del then add", () => {
    expect(diffLines("a\nx\nc", "a\ny\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "x" },
      { kind: "add", text: "y" },
      { kind: "same", text: "c" },
    ])
  })
  it("replaying the diff rebuilds both sides", () => {
    const a = "<svg>\n  <rect/>\n  <circle/>\n</svg>"
    const b = "<svg>\n  <circle/>\n  <path/>\n  <rect/>\n</svg>"
    const d = diffLines(a, b)
    expect(
      d
        .filter((l) => l.kind !== "add")
        .map((l) => l.text)
        .join("\n"),
    ).toBe(a)
    expect(
      d
        .filter((l) => l.kind !== "del")
        .map((l) => l.text)
        .join("\n"),
    ).toBe(b)
  })
  // One shared line in the middle of both sides: a real LCS keeps it as `same`, the fallback cannot.
  const side = (tag: string, half: number) =>
    [
      ...Array.from({ length: half }, (_, i) => `${tag}${i}`),
      "shared",
      ...Array.from({ length: half }, (_, i) => `${tag}${half + i}`),
    ].join("\n")

  it("a very large pair falls back to delete-all then add-all instead of a huge table", () => {
    const d = diffLines(side("a", 3000), side("b", 3000))
    expect(d).toHaveLength(12_002)
    expect(d.some((l) => l.kind === "same")).toBe(false)
    expect(d.slice(0, 6001).every((l) => l.kind === "del")).toBe(true)
    expect(d.slice(6001).every((l) => l.kind === "add")).toBe(true)
  })

  it("exactly 4M cells after trimming (a 1999 line middle) still uses the real diff", () => {
    // 999 + shared + 999 = 1999 lines: (1999 + 1) * (1999 + 1) = 4 000 000, not over the limit.
    // A common first and last line are trimmed before the table is sized.
    const a = `top\n${side("a", 999)}\nbottom`
    const b = `top\n${side("b", 999)}\nbottom`
    const d = diffLines(a, b)
    expect(d.filter((l) => l.kind === "same").map((l) => l.text)).toEqual([
      "top",
      "shared",
      "bottom",
    ])
    // top, 1998 deleted, shared, 1998 added, bottom
    expect(d).toHaveLength(3999)
  })
})
