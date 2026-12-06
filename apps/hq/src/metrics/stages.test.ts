import { describe, expect, it } from "vitest"

import { sdlcFixture } from "./fixture"
import { computeStages } from "./stages"
import { computeTimeMetrics } from "./time"
import type { SdlcFacts } from "./types"

const WINDOW = {
  from: new Date("2032-01-02T00:00:00.000Z"),
  to: new Date("2032-01-08T12:30:00.000Z"),
}

describe("computeStages on the fixed fixture", () => {
  const { facts } = sdlcFixture()

  it("returns the four stage medians, each over 4 items", () => {
    // triage 5,3,3,4; plan 3,2,7,6; attempt 22,25,50,40; review 17,10,30,50.
    expect(computeStages(facts, WINDOW)).toEqual([
      { stage: "triage", medianMinutes: 3.5, n: 4 },
      { stage: "plan", medianMinutes: 4.5, n: 4 },
      { stage: "attempt", medianMinutes: 32.5, n: 4 },
      { stage: "review", medianMinutes: 23.5, n: 4 },
    ])
  })

  it("reads only up to the first merge: FAC-3's second cycle adds nothing", () => {
    // Summing every cycle would add FAC-3's 14:01-15:30 second pass and change the medians.
    const without = {
      ...facts,
      events: facts.events.filter((e) => !(e.itemId === "FAC-3" && e.at.getUTCHours() >= 14)),
    }
    expect(computeStages(without, WINDOW)).toEqual(computeStages(facts, WINDOW))
  })

  it("does not sum to signalToMerged (medians of different groups)", () => {
    // Each stage median is taken over its own column, so 3.5 + 4.5 + 32.5 + 23.5 = 64 differs
    // from the median of the per-item totals, 68.5.
    const total = computeStages(facts, WINDOW).reduce((a, s) => a + (s.medianMinutes ?? 0), 0)
    expect(total).toBe(64)
    expect(computeTimeMetrics(facts, WINDOW).signalToMerged.value).toBe(68.5)
  })

  it("scopes to a signal class", () => {
    // FAC-2 and FAC-6: triage 3,4 plan 2,6 attempt 25,40 review 10,50.
    expect(computeStages(facts, WINDOW, { signalClass: "ci_failure" })).toEqual([
      { stage: "triage", medianMinutes: 3.5, n: 2 },
      { stage: "plan", medianMinutes: 4, n: 2 },
      { stage: "attempt", medianMinutes: 32.5, n: 2 },
      { stage: "review", medianMinutes: 30, n: 2 },
    ])
  })

  it("no merges in the window gives null medians and n 0", () => {
    const stages = computeStages(facts, {
      from: new Date("2031-12-01T00:00:00.000Z"),
      to: new Date("2031-12-02T00:00:00.000Z"),
    })
    expect(stages.map((s) => [s.medianMinutes, s.n])).toEqual([
      [null, 0],
      [null, 0],
      [null, 0],
      [null, 0],
    ])
  })

  it("input order does not matter", () => {
    const base = computeStages(facts, WINDOW)
    const reversed: SdlcFacts = {
      ...facts,
      items: [...facts.items].reverse(),
      events: [...facts.events].reverse(),
    }
    expect(computeStages(reversed, WINDOW)).toEqual(base)
    const rotated: SdlcFacts = {
      ...facts,
      events: [...facts.events.slice(7), ...facts.events.slice(0, 7)],
    }
    expect(computeStages(rotated, WINDOW)).toEqual(base)
  })

  it("a merge at from counts, at to does not", () => {
    const shift = (when: Date): SdlcFacts => ({
      ...facts,
      events: facts.events.map((e) =>
        e.itemId === "FAC-1" && e.reason === "pull_request_merged" ? { ...e, at: when } : e,
      ),
    })
    expect(computeStages(shift(WINDOW.from), WINDOW)[0]?.n).toBe(4)
    expect(computeStages(shift(WINDOW.to), WINDOW)[0]?.n).toBe(3)
  })
})
