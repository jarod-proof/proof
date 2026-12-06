import { describe, expect, it } from "vitest"

import { meanOf, medianOf, roundTo } from "./stats"

describe("medianOf", () => {
  it("averages the two middle values of an even count", () => {
    expect(medianOf([47, 40, 90, 100])).toBe(68.5)
  })
  it("takes the middle of an odd count", () => {
    expect(medianOf([4, 6, 6, 10, 12])).toBe(6)
  })
  it("is null for no values and does not reorder its input", () => {
    expect(medianOf([])).toBeNull()
    const xs = [3, 1, 2]
    medianOf(xs)
    expect(xs).toEqual([3, 1, 2])
  })
})

describe("meanOf and roundTo", () => {
  it("meanOf is null for an empty list", () => {
    expect(meanOf([])).toBeNull()
    expect(meanOf([1, 2, 6])).toBe(3)
  })
  it("rounds half up to the places given", () => {
    expect(roundTo(1.25, 1)).toBe(1.3)
    expect(roundTo(2.345, 2)).toBe(2.35)
  })
})
