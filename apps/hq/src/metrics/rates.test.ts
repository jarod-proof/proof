import { describe, expect, it, vi } from "vitest"

import { toUnits, unitsToUsd } from "../data/money"
import { sdlcFixture } from "./fixture"
import { computeRateMetrics, resolvedSeries, scopeFacts } from "./rates"
import { rangeBounds } from "./range"
import type { SdlcFacts } from "./types"

type Event = SdlcFacts["events"][number]
type Item = SdlcFacts["items"][number]

const WINDOW = {
  from: new Date("2032-01-02T00:00:00.000Z"),
  to: new Date("2032-01-08T12:30:00.000Z"),
}
const iso = (s: string) => new Date(`${s}:00.000Z`.replace("Z:00.000Z", ":00.000Z"))

function metrics() {
  const { facts } = sdlcFixture()
  return computeRateMetrics(facts, WINDOW)
}

function withItem(patch: Partial<Item> & { id: string }, f: SdlcFacts): SdlcFacts {
  return { ...f, items: f.items.map((i) => (i.id === patch.id ? { ...i, ...patch } : i)) }
}

const evt = (itemId: string, at: Date, e: Partial<Event>): Event => ({
  itemId,
  at,
  kind: "transition",
  fromState: null,
  toState: null,
  actor: "agent",
  reason: null,
  ...e,
})
const merge = (id: string, at: Date) =>
  evt(id, at, { fromState: "review", toState: "deploy", reason: "pull_request_merged" })
const reopen = (id: string, at: Date, reason: string) =>
  evt(id, at, { fromState: "done", toState: "reopened", reason, actor: "system" })
const doneEv = (id: string, at: Date) =>
  evt(id, at, { fromState: "verify", toState: "done", reason: "window_passed", actor: "system" })

function empty(): SdlcFacts {
  return {
    items: [],
    events: [],
    attempts: [],
    goals: [],
    connected: { sources: [], deploys: false },
  }
}
function itemOf(id: string, createdAt = new Date("2032-01-01T00:00:00.000Z")): Item {
  return { id, number: 1, source: "github_issue", createdAt, mergedByPolicy: false }
}

describe("rates on the fixture (7d)", () => {
  it("changeFailRate is 20 over 5 merges (FAC-3's first merge failed)", () => {
    const m = metrics().changeFailRate
    expect(m).toMatchObject({ state: "value", value: 20, n: 5 })
  })
  it("reworkRate is 20 over 5 merges (FAC-2 recurrence); contract_failed is not rework", () => {
    expect(metrics().reworkRate).toMatchObject({ state: "value", value: 20, n: 5 })
    expect(metrics().reworkRate.note).toContain("still inside their 7 days")
  })
  it("itemsResolved is 3 and the series is [0,2,0,1,0,0,0] from 01-02", () => {
    const { facts, now } = sdlcFixture()
    expect(metrics().itemsResolved).toMatchObject({ state: "value", value: 3 })
    const series = resolvedSeries(facts, rangeBounds("7d", now))
    expect(series.map((s) => s.count)).toEqual([0, 2, 0, 1, 0, 0, 0])
    expect(series[0]?.start).toBe("2032-01-02T00:00:00.000Z")
  })
  it("autoResolvedShare is 0.0 over 3 (a value, not no_data) and the note names the touch rule", () => {
    const m = metrics().autoResolvedShare
    expect(m).toMatchObject({ state: "value", value: 0, n: 3 })
    expect(m.note).toContain("a merge approval or a merge by a person is a touch")
  })
  it("touchesPerItem is 1: an approval and the merge of one item are one touch", () => {
    expect(metrics().touchesPerItem).toMatchObject({ state: "value", value: 1, n: 3 })
  })
  it("a merge by policy is not a touch (FAC-2): 33.3 and 0.67", () => {
    const { facts } = sdlcFixture()
    const m = computeRateMetrics(withItem({ id: "FAC-2", mergedByPolicy: true }, facts), WINDOW)
    expect(m.autoResolvedShare.value).toBe(33.3)
    expect(m.touchesPerItem.value).toBe(0.67)
  })
  it("a merge by a person is a touch, and so is a merge by an unknown merger", () => {
    const f = empty()
    f.items.push(itemOf("A"))
    f.events.push(merge("A", iso("2032-01-03T10:00")), doneEv("A", iso("2032-01-03T12:00")))
    const m = computeRateMetrics(f, WINDOW)
    expect(m.autoResolvedShare.value).toBe(0)
    expect(m.touchesPerItem.value).toBe(1)
  })
  it("a founder transition and a founder answer each count as a touch", () => {
    const f = empty()
    f.items.push({ ...itemOf("A"), mergedByPolicy: true })
    f.events.push(
      evt("A", iso("2032-01-03T09:00"), { kind: "question_answered", actor: "founder" }),
      evt("A", iso("2032-01-03T09:30"), { fromState: "triage", toState: "plan", actor: "founder" }),
      evt("A", iso("2032-01-03T09:40"), { kind: "attempt_started", actor: "founder" }),
      merge("A", iso("2032-01-03T10:00")),
      doneEv("A", iso("2032-01-03T12:00")),
    )
    expect(computeRateMetrics(f, WINDOW).touchesPerItem.value).toBe(2)
  })
  it("a founder revert is one touch: the transition and the event Phase 4 writes together", () => {
    const f = empty()
    f.items.push({ ...itemOf("A"), mergedByPolicy: true })
    const at = iso("2032-01-03T11:00")
    f.events.push(
      merge("A", iso("2032-01-03T10:00")),
      doneEv("A", iso("2032-01-03T10:30")),
      evt("A", at, {
        fromState: "done",
        toState: "reopened",
        reason: "revert_requested",
        actor: "founder",
      }),
      evt("A", new Date(at.getTime() + 1), { kind: "revert_requested", actor: "founder" }),
    )
    expect(computeRateMetrics(f, WINDOW).touchesPerItem.value).toBe(1)
  })
  it("an estimated cost is flagged and named in the note", () => {
    const { facts } = sdlcFixture()
    const attempts = facts.attempts.map((a) =>
      a.id === "a-1-fix" ? { ...a, costEstimated: true } : a,
    )
    const m = computeRateMetrics({ ...facts, attempts }, WINDOW).costPerResolved
    expect(m.estimated).toBe(true)
    expect(m.note).toContain("estimate")
  })
  it("attemptsPerFix is 1.5 over 4 items and the note carries the 25% first-try rejection", () => {
    const m = metrics().attemptsPerFix
    expect(m).toMatchObject({ state: "value", value: 1.5, n: 4 })
    expect(m.note).toContain("25%")
  })
  it("triagePrecision is 80 over 5 (FAC-4 decided by a founder stop; manual excluded)", () => {
    expect(metrics().triagePrecision).toMatchObject({ state: "value", value: 80, n: 5 })
  })
  it("costPerResolved is 1.33 USD over 3, not estimated, and the note counts attempts with no run", () => {
    const m = metrics().costPerResolved
    expect(m).toMatchObject({ state: "value", value: 1.33, n: 3, estimated: false })
    expect(m.value).toBe(Math.round((unitsToUsd(toUnits(4)) / 3) * 100) / 100)
    expect(m.note).toMatch(/3 attempts? (have|has) no run cost/)
  })
  it("resolved items whose attempts all lack a run cost are no_data, not $0.00, and the note counts them", () => {
    const { facts } = sdlcFixture()
    // The resolved items are FAC-1, FAC-2 and FAC-6: 2 + 3 + 2 = 7 attempts in scope.
    const attempts = facts.attempts.map((a) => ({ ...a, costUnits: null }))
    const m = computeRateMetrics({ ...facts, attempts }, WINDOW).costPerResolved
    expect(m).toMatchObject({ state: "no_data", value: null, estimated: false })
    expect(m.note).toBe("7 attempts have no run cost")
  })
  it("no resolved items is no_data with no cost note, not '0 attempts have no run cost'", () => {
    const m = computeRateMetrics(empty(), WINDOW).costPerResolved
    expect(m).toMatchObject({ state: "no_data", value: null, estimated: false })
    expect(m.note).toBe("")
  })
  it("a resolved item with no attempts at all is no_data with no note", () => {
    const { facts } = sdlcFixture()
    const m = computeRateMetrics({ ...facts, attempts: [] }, WINDOW).costPerResolved
    expect(m).toMatchObject({ state: "no_data", value: null, estimated: false })
    expect(m.note).toBe("")
  })
  it("one costed attempt among resolved items is enough for a value", () => {
    const { facts } = sdlcFixture()
    const attempts = facts.attempts.map((a) => ({
      ...a,
      costUnits: a.id === "a-1-fix" ? toUnits(2) : null,
    }))
    const m = computeRateMetrics({ ...facts, attempts }, WINDOW).costPerResolved
    expect(m).toMatchObject({ state: "value", n: 3, estimated: false })
    expect(m.value).toBe(Math.round((unitsToUsd(toUnits(2)) / 3) * 100) / 100)
  })
  it("stillResolved24h is 100 over 3", () => {
    expect(metrics().stillResolved24h).toMatchObject({ state: "value", value: 100, n: 3 })
  })
})

describe("boundaries and honesty", () => {
  it("stillResolved24h: done exactly 24 h before `to` is in the cohort; a reopen at +24 h is not within, +23 h 59 m is", () => {
    const to = new Date("2032-01-08T12:00:00.000Z")
    const doneAt = new Date(to.getTime() - 24 * 3_600_000)
    const mk = (reopenAt?: Date) => {
      const f = empty()
      f.items.push(itemOf("A"))
      f.events.push(doneEv("A", doneAt))
      if (reopenAt) f.events.push(reopen("A", reopenAt, "recurrence"))
      return computeRateMetrics(f, { from: new Date("2032-01-02T00:00:00.000Z"), to })
    }
    expect(mk().stillResolved24h).toMatchObject({ state: "value", value: 100, n: 1 })
    const at24 = new Date(doneAt.getTime() + 24 * 3_600_000)
    // The reopen at +24 h is at `to`, outside the window and never "within 24 h".
    expect(mk(at24).stillResolved24h.value).toBe(100)
    const at2359 = new Date(doneAt.getTime() + (24 * 60 - 1) * 60_000)
    expect(mk(at2359).stillResolved24h.value).toBe(0)
  })
  it("stillResolved24h: done 23 h 59 m before `to` is not in the cohort yet", () => {
    const to = new Date("2032-01-08T12:00:00.000Z")
    const f = empty()
    f.items.push(itemOf("A"))
    f.events.push(doneEv("A", new Date(to.getTime() - (24 * 60 - 1) * 60_000)))
    expect(
      computeRateMetrics(f, { from: new Date("2032-01-02T00:00:00.000Z"), to }).stillResolved24h
        .state,
    ).toBe("no_data")
  })
  it("zero merges is no_data for every rate, and no data is not zero", () => {
    const m = computeRateMetrics(empty(), WINDOW)
    for (const id of [
      "changeFailRate",
      "reworkRate",
      "autoResolvedShare",
      "touchesPerItem",
      "attemptsPerFix",
      "triagePrecision",
      "costPerResolved",
      "stillResolved24h",
    ] as const) {
      expect(m[id], id).toMatchObject({ state: "no_data", value: null, n: null })
    }
    expect(m.itemsResolved).toMatchObject({ state: "value", value: 0 })
  })
  it("a merge exactly at from counts and exactly at `to` does not", () => {
    const mk = (at: Date) => {
      const f = empty()
      f.items.push(itemOf("A"))
      f.events.push(merge("A", at))
      return computeRateMetrics(f, WINDOW).changeFailRate.n
    }
    expect(mk(WINDOW.from)).toBe(1)
    expect(mk(WINDOW.to)).toBeNull()
  })
  it("a failure after the next merge or at `to` is not this merge's", () => {
    const mk = (extra: Event[]) => {
      const f = empty()
      f.items.push(itemOf("A"))
      f.events.push(merge("A", iso("2032-01-03T10:00")), ...extra)
      return computeRateMetrics(f, WINDOW).changeFailRate.value
    }
    const revert = (at: string) => evt("A", iso(at), { kind: "revert_requested", actor: "founder" })
    expect(mk([revert("2032-01-03T11:00")])).toBe(100)
    expect(mk([merge("A", iso("2032-01-03T10:30")), revert("2032-01-03T11:00")])).toBe(50)
    expect(mk([revert("2032-01-08T12:30")])).toBe(0) // at `to`
  })
  // The window ends long after the 7 days, so the 7-day rule alone decides.
  describe("the 7-day rule", () => {
    const wide = { from: WINDOW.from, to: new Date("2032-01-20T00:00:00.000Z") }
    const mergeAt = new Date("2032-01-03T10:00:00.000Z")
    const after = (ms: number) => new Date(mergeAt.getTime() + 7 * 86_400_000 + ms)
    const run = (e: (at: Date) => Event) => {
      const f = empty()
      f.items.push(itemOf("A"))
      f.events.push(merge("A", mergeAt))
      return (at: Date) => {
        const g = { ...f, events: [...f.events, e(at)] }
        return computeRateMetrics(g, wide)
      }
    }
    it("a failure exactly 7 days after the merge counts, 1 ms later does not", () => {
      const m = run((at) => evt("A", at, { kind: "revert_requested", actor: "founder" }))
      expect(m(after(0)).changeFailRate.value).toBe(100)
      expect(m(after(1)).changeFailRate.value).toBe(0)
    })
    it("rework exactly 7 days after the merge counts, 1 ms later does not", () => {
      const m = run((at) => reopen("A", at, "recurrence"))
      expect(m(after(0)).reworkRate.value).toBe(100)
      expect(m(after(1)).reworkRate.value).toBe(0)
    })
  })
  it("unordered input events give the same values", () => {
    const { facts } = sdlcFixture()
    const shuffled = { ...facts, events: [...facts.events].reverse() }
    expect(computeRateMetrics(shuffled, WINDOW)).toEqual(computeRateMetrics(facts, WINDOW))
  })
  it("scope filtering by signalClass changes n", () => {
    const { facts } = sdlcFixture()
    const all = computeRateMetrics(facts, WINDOW)
    const ci = computeRateMetrics(facts, WINDOW, { signalClass: "ci_failure" })
    expect(all.changeFailRate.n).toBe(5)
    expect(ci.changeFailRate.n).toBe(2) // FAC-2 and FAC-6
    expect(ci.reworkRate.value).toBe(50)
    expect(scopeFacts(facts, { signalClass: "ci_failure" }).items.map((i) => i.id)).toEqual([
      "FAC-2",
      "FAC-6",
    ])
  })
  it("reads no clock", () => {
    const spy = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("clock read")
    })
    try {
      const { facts, now } = sdlcFixture()
      computeRateMetrics(facts, WINDOW)
      resolvedSeries(facts, rangeBounds("7d", now))
    } finally {
      spy.mockRestore()
    }
  })
})
