import { describe, expect, it } from "vitest"

import type { DesignDetail } from "../api/schemas"
import { commentFixture, designFixture } from "../test/fixtures"
import { waitsForFounder } from "./design-waiting"

const MERGED = {
  number: 41,
  url: "https://github.com/acme/web/pull/41",
  state: "merged",
  mergedAt: "2026-11-17T10:00:00.000Z",
  headSha: "a".repeat(40),
} as const

/** The checklist with its newest version (v3) changed. */
function withV3(
  over: Partial<DesignDetail["versions"][number]>,
  extra: Partial<DesignDetail> = {},
) {
  const base = designFixture()
  return designFixture({
    ...extra,
    versions: base.versions.map((v) => (v.number === 3 ? { ...v, ...over } : v)),
  })
}

describe("waitsForFounder", () => {
  it("an in-review design with its pull request open waits", () => {
    expect(waitsForFounder(designFixture())).toBe(true)
  })

  it("a design that is not in review does not wait", () => {
    expect(
      waitsForFounder(
        designFixture({ status: { state: "drafting", label: "agent drafting v4", tone: "blue" } }),
      ),
    ).toBe(false)
    expect(
      waitsForFounder(
        designFixture({ status: { state: "accepted", label: "accepted", tone: "teal" } }),
      ),
    ).toBe(false)
  })

  it("a design still in review with no pull request recorded, or a closed one, waits (an accepted limit)", () => {
    expect(waitsForFounder(withV3({ pullRequest: null }))).toBe(true)
    expect(
      waitsForFounder(withV3({ pullRequest: { ...MERGED, state: "closed", mergedAt: null } })),
    ).toBe(true)
  })

  it("a newest version merged and never accepted does not wait, though its status reads in review", () => {
    const merged = withV3({ pullRequest: MERGED }, { comments: [] })
    expect(merged.status.state).toBe("in_review")
    expect(waitsForFounder(merged)).toBe(false)
  })

  it("merged without acceptance still waits while an open thread asks the founder", () => {
    expect(waitsForFounder(withV3({ pullRequest: MERGED }))).toBe(true)
    const answered = withV3(
      { pullRequest: MERGED },
      { comments: [commentFixture({ state: "open", resolvedInVersion: null })] },
    )
    expect(waitsForFounder(answered)).toBe(false)
  })

  it("only the newest version counts: an older merged one does not hide a newer draft", () => {
    const base = designFixture()
    const older = designFixture({
      versions: base.versions.map((v) => (v.number === 1 ? { ...v, pullRequest: MERGED } : v)),
      comments: [],
    })
    expect(waitsForFounder(older)).toBe(true)
  })

  it("a design whose newest version was accepted and merged is accepted, and does not wait", () => {
    const accepted = withV3(
      {
        pullRequest: MERGED,
        accepted: { by: "user-1", at: "2026-11-17T09:30:00.000Z", headSha: "a".repeat(40) },
      },
      // hq derives `accepted` for this state (design/status.ts), never `in_review`.
      { comments: [], status: { state: "accepted", label: "accepted", tone: "teal" } },
    )
    expect(waitsForFounder(accepted)).toBe(false)
  })
})
