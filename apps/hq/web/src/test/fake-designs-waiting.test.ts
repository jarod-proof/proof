import { describe, expect, it } from "vitest"

import type { DesignDetail } from "../api/schemas"
import { designsWaitingOf } from "./fake-designs"
import { commentFixture, designFixture, designsFixture } from "./fixtures"

const MERGED = {
  number: 41,
  url: "https://github.com/acme/web/pull/41",
  state: "merged",
  mergedAt: "2026-11-17T10:00:00.000Z",
  headSha: "a".repeat(40),
} as const

const mergedUnaccepted = (comments: DesignDetail["comments"]): DesignDetail => {
  const base = designFixture()
  return {
    ...base,
    comments,
    versions: base.versions.map((v) => (v.number === 3 ? { ...v, pullRequest: MERGED } : v)),
  }
}

describe("the fake's designs.waitingForYou", () => {
  it("counts the in-review designs, as hq does", () => {
    expect(designsWaitingOf(designsFixture())).toBe(2)
    expect(designsWaitingOf([])).toBe(0)
  })

  it("leaves out a design whose newest version was merged and never accepted, unless a thread asks the founder", () => {
    expect(designsWaitingOf([mergedUnaccepted([])])).toBe(0)
    expect(designsWaitingOf([mergedUnaccepted([commentFixture({ state: "open" })])])).toBe(0)
    expect(
      designsWaitingOf([
        mergedUnaccepted([commentFixture({ state: "waiting_for_you", resolvedInVersion: null })]),
      ]),
    ).toBe(1)
  })
})
