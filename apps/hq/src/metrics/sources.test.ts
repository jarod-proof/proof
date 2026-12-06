import { describe, expect, it } from "vitest"

import { SIGNAL_SOURCES } from "../work/machine"
import { sdlcFixture } from "./fixture"
import { computeSources } from "./sources"

const WINDOW = {
  from: new Date("2032-01-02T00:00:00.000Z"),
  to: new Date("2032-01-08T12:30:00.000Z"),
}

describe("computeSources on the fixture", () => {
  const { facts } = sdlcFixture()
  const seen: string[][] = []
  // The median comes from Task 3's time metrics; here it is told which items it was given.
  const rows = computeSources(facts, WINDOW, (sub) => {
    seen.push(sub.items.map((i) => i.id))
    return sub.items.length === 0 ? null : 100 + sub.items.length
  })
  const of = (s: string) => rows.find((r) => r.source === s)

  it("lists all five sources in SIGNAL_SOURCES order", () => {
    expect(rows.map((r) => r.source)).toEqual([
      "github_issue",
      "ci_failure",
      "manual",
      "sentry",
      "posthog",
    ])
  })
  it("matches Phase 4's SIGNAL_SOURCES order", () => {
    expect(rows.map((r) => r.source)).toEqual([...SIGNAL_SOURCES])
  })
  it("github_issue: 3 items, 0% auto, 1 reopened", () => {
    expect(of("github_issue")).toMatchObject({
      connected: true,
      items: 3,
      autoResolvedPct: 0,
      reopened: 1,
    })
  })
  it("ci_failure: 2 items, 0% auto, 1 reopened", () => {
    expect(of("ci_failure")).toMatchObject({
      connected: true,
      items: 2,
      autoResolvedPct: 0,
      reopened: 1,
    })
  })
  it("manual: 1 item, nothing resolved so auto and median are null, 0 reopened", () => {
    expect(of("manual")).toMatchObject({
      connected: true,
      items: 1,
      autoResolvedPct: null,
      reopened: 0,
    })
  })
  it("the median reads only that source's items (the join supplies signalToMerged)", () => {
    expect(seen[0]).toEqual(["FAC-1", "FAC-3", "FAC-4"])
    expect(seen[1]).toEqual(["FAC-2", "FAC-6"])
    expect(of("github_issue")?.medianMinutes).toBe(103)
  })
  it("an unconnected source has no numbers and never asks for a median", () => {
    for (const s of ["sentry", "posthog"]) {
      expect(of(s)).toEqual({
        source: s,
        connected: false,
        items: null,
        autoResolvedPct: null,
        medianMinutes: null,
        reopened: null,
      })
    }
    expect(seen).toHaveLength(3)
  })
})
