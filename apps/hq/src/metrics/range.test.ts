import { describe, expect, it } from "vitest"

import { sdlcFixture } from "./fixture"
import { inWindow, rangeBounds } from "./range"

const iso = (d: Date) => d.toISOString()
const NOW = new Date("2032-01-08T12:30:00Z")

describe("rangeBounds", () => {
  it("7d starts six whole UTC days before today", () => {
    const r = rangeBounds("7d", NOW)
    expect(iso(r.from)).toBe("2032-01-02T00:00:00.000Z")
    expect(iso(r.to)).toBe("2032-01-08T12:30:00.000Z")
    expect(r.bucketMs).toBe(86_400_000)
    expect(r.buckets).toBe(7)
    expect(iso(r.prevFrom)).toBe("2031-12-26T00:00:00.000Z")
    expect(iso(r.prevTo)).toBe("2032-01-02T00:00:00.000Z")
  })

  it("24h is 24 hourly buckets ending with the current hour", () => {
    const r = rangeBounds("24h", NOW)
    expect(iso(r.from)).toBe("2032-01-07T13:00:00.000Z")
    expect(r.buckets).toBe(24)
    expect(r.bucketMs).toBe(3_600_000)
    expect(iso(r.prevFrom)).toBe("2032-01-06T13:00:00.000Z")
  })

  it("30d is 30 daily buckets", () => {
    const r = rangeBounds("30d", NOW)
    expect(iso(r.from)).toBe("2031-12-10T00:00:00.000Z")
    expect(r.buckets).toBe(30)
    expect(iso(r.prevFrom)).toBe("2031-11-10T00:00:00.000Z")
  })

  it("at exactly midnight the last bucket starts at `to` itself", () => {
    const now = new Date("2032-01-08T00:00:00Z")
    const r = rangeBounds("7d", now)
    expect(iso(r.from)).toBe("2032-01-02T00:00:00.000Z")
    expect(r.from.getTime() + (r.buckets - 1) * r.bucketMs).toBe(now.getTime() - 0)
    expect(iso(r.to)).toBe("2032-01-08T00:00:00.000Z")
  })

  it("does not alias or move `now`", () => {
    const now = new Date(NOW)
    const r = rangeBounds("7d", now)
    expect(r.to).not.toBe(now)
    expect(now.getTime()).toBe(NOW.getTime())
  })
})

describe("inWindow", () => {
  const w = rangeBounds("7d", NOW)
  it("counts an event exactly at from, not one a millisecond before", () => {
    expect(inWindow(new Date(w.from.getTime() - 1), w)).toBe(false)
    expect(inWindow(w.from, w)).toBe(true)
  })
  it("excludes an event exactly at now", () => {
    expect(inWindow(new Date(NOW.getTime() - 1), w)).toBe(true)
    expect(inWindow(NOW, w)).toBe(false)
  })
})

describe("sdlcFixture", () => {
  it("is the fixed week: six items, the clock passed in, nothing merged by policy", () => {
    const { facts, now } = sdlcFixture()
    expect(iso(now)).toBe("2032-01-08T12:30:00.000Z")
    expect(facts.items.map((i) => i.id)).toEqual([
      "FAC-1",
      "FAC-2",
      "FAC-3",
      "FAC-4",
      "FAC-5",
      "FAC-6",
    ])
    expect(facts.items.every((i) => !i.mergedByPolicy)).toBe(true)
    expect(facts.connected).toEqual({
      sources: ["github_issue", "ci_failure", "manual"],
      deploys: false,
    })
    expect(facts.goals).toHaveLength(1)
    const closed = facts.events.filter((e) => e.kind === "window_closed")
    expect(closed.map((e) => `${e.itemId}:${e.reason}`)).toEqual([
      "FAC-1:passed",
      "FAC-2:passed",
      "FAC-3:failed",
      "FAC-6:passed",
    ])
    const cost = (id: string) =>
      facts.attempts.filter((a) => a.itemId === id).reduce((s, a) => s + (a.costUnits ?? 0), 0)
    expect([cost("FAC-1"), cost("FAC-2"), cost("FAC-6")]).toEqual([2_0000, 1_5000, 5000])
  })

  it("returns a fresh copy each call", () => {
    const a = sdlcFixture()
    const b = sdlcFixture()
    expect(a.now).not.toBe(b.now)
    expect(a.facts.goals[0]).not.toBe(b.facts.goals[0])
    expect(a.facts.goals[0]).toEqual(b.facts.goals[0])
  })
})
