import { describe, expect, it } from "vitest"

import { sdlcFixture } from "./fixture"
import { changeFailures, computeTimeMetrics, eventsByItem } from "./time"
import type { SdlcFacts } from "./types"

const WINDOW = {
  from: new Date("2032-01-02T00:00:00.000Z"),
  to: new Date("2032-01-08T12:30:00.000Z"),
}

// Deterministic Fisher-Yates so the shuffle test is repeatable.
function shuffled<T>(xs: T[], seed: number): T[] {
  const out = [...xs]
  let s = seed
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648
    const j = s % (i + 1)
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}

function withMergeAt(facts: SdlcFacts, itemId: string, when: Date): SdlcFacts {
  return {
    ...facts,
    events: facts.events.map((e) =>
      e.itemId === itemId && e.kind === "transition" && e.reason === "pull_request_merged"
        ? { ...e, at: when }
        : e,
    ),
  }
}

describe("computeTimeMetrics on the fixed fixture", () => {
  const { facts } = sdlcFixture()

  it("signalToMerged is the median of createdAt to first merge", () => {
    // FAC-3's re-merge is not a first merge: 47, 40, 90, 100.
    expect(computeTimeMetrics(facts, WINDOW).signalToMerged).toEqual({
      state: "value",
      value: 68.5,
      n: 4,
    })
  })

  it("leadTime is the median of first fix attempt start to first merge", () => {
    expect(computeTimeMetrics(facts, WINDOW).leadTime).toEqual({
      state: "value",
      value: 53.5,
      n: 4,
    })
  })

  it("signalToFirstAction skips items without an attempt", () => {
    // 4, 6, 6, 12, 10; FAC-5 (manual, no attempt) is excluded.
    expect(computeTimeMetrics(facts, WINDOW).signalToFirstAction).toEqual({
      state: "value",
      value: 6,
      n: 5,
    })
  })

  it("failedRecovery is failure to the next merge", () => {
    // FAC-3: 14:00 contract_failed to 15:30 re-merge.
    expect(computeTimeMetrics(facts, WINDOW).failedRecovery).toEqual({
      state: "value",
      value: 90,
      n: 1,
    })
  })

  it("scopes to a signal class", () => {
    const m = computeTimeMetrics(facts, WINDOW, { signalClass: "ci_failure" })
    expect(m.signalToMerged).toEqual({ state: "value", value: 70, n: 2 })
  })

  it("excludes an item whose first merge is before the window, even if it merges again inside", () => {
    // FAC-1 merges first on 01-01 (outside), then again inside the window: still excluded.
    const early = withMergeAt(facts, "FAC-1", new Date("2032-01-01T09:47:00.000Z"))
    const again: SdlcFacts = {
      ...early,
      events: [
        ...early.events,
        {
          itemId: "FAC-1",
          at: new Date("2032-01-04T09:00:00.000Z"),
          kind: "transition",
          fromState: "review",
          toState: "deploy",
          actor: "agent",
          reason: "pull_request_merged",
        },
      ],
    }
    const m = computeTimeMetrics(again, WINDOW)
    expect(m.signalToMerged.n).toBe(3)
    expect(m.signalToMerged.value).toBe(90)
  })

  it("a merge at exactly to is excluded, at from included", () => {
    const atFrom = withMergeAt(facts, "FAC-1", WINDOW.from)
    expect(computeTimeMetrics(atFrom, WINDOW).signalToMerged.n).toBe(4)
    const atTo = withMergeAt(facts, "FAC-1", WINDOW.to)
    expect(computeTimeMetrics(atTo, WINDOW).signalToMerged.n).toBe(3)
  })

  it("no merges in the window is no_data, not 0", () => {
    const empty = computeTimeMetrics(facts, {
      from: new Date("2031-12-01T00:00:00.000Z"),
      to: new Date("2031-12-02T00:00:00.000Z"),
    })
    for (const m of [
      empty.leadTime,
      empty.signalToMerged,
      empty.signalToFirstAction,
      empty.failedRecovery,
    ]) {
      expect(m).toEqual({ state: "no_data", value: null, n: 0 })
    }
  })

  it("the sort is stable for equal times and unordered input events", () => {
    const base = computeTimeMetrics(facts, WINDOW)
    for (const seed of [1, 7, 42, 99]) {
      const s: SdlcFacts = {
        ...facts,
        items: shuffled(facts.items, seed),
        events: shuffled(facts.events, seed),
        attempts: shuffled(facts.attempts, seed),
      }
      expect(computeTimeMetrics(s, WINDOW)).toEqual(base)
    }
  })

  it("equal event times sort the same way in any input order", () => {
    const at = new Date("2032-01-03T09:47:00.000Z")
    const mk = (
      kind: SdlcFacts["events"][number]["kind"],
      toState: "review" | "deploy" | null,
    ) => ({
      itemId: "FAC-1",
      at,
      kind,
      fromState: null,
      toState,
      actor: "founder" as const,
      reason: null,
    })
    const tied = [
      mk("merge_approved", null),
      mk("transition", "deploy"),
      mk("transition", "review"),
    ]
    const order = (events: typeof tied) =>
      eventsByItem({ ...facts, events })
        .get("FAC-1")
        ?.map((e) => `${e.kind}:${e.toState}`)
    const a = order(tied)
    expect(order([...tied].reverse())).toEqual(a)
    expect(
      order([
        tied[1] as (typeof tied)[0],
        tied[2] as (typeof tied)[0],
        tied[0] as (typeof tied)[0],
      ]),
    ).toEqual(a)
  })
})

// A single item with explicit merges and failures, so each edge is pinned alone.
const D = (iso: string) => new Date(`2032-01-${iso}Z`)
const WIDE = { from: D("01T00:00:00.000"), to: D("30T00:00:00.000") }
const DAY = 86_400_000

function story(
  events: { at: Date; type: "merge" | "contract_failed" | "revert" | "revert_transition" }[],
  extra: Partial<SdlcFacts> = {},
): SdlcFacts {
  return {
    items: [
      {
        id: "X",
        number: 9,
        source: "github_issue",
        createdAt: D("02T00:00:00.000"),
        mergedByPolicy: false,
      },
    ],
    attempts: [],
    goals: [],
    connected: { sources: ["github_issue"], deploys: false },
    ...extra,
    events: events.map(({ at, type }) => ({
      itemId: "X",
      at,
      kind: type === "revert" ? "revert_requested" : "transition",
      fromState: null,
      toState: type === "merge" ? "deploy" : type === "revert" ? null : "reopened",
      actor: "agent",
      reason:
        type === "merge"
          ? "pull_request_merged"
          : type === "contract_failed"
            ? "contract_failed"
            : type === "revert_transition"
              ? "revert_requested"
              : null,
    })),
  }
}

describe("failedRecovery variants", () => {
  const merge1 = D("03T10:00:00.000")

  it("a revert as Phase 4 writes it is ONE failure, anchored on the revert_requested event", () => {
    // Phase 4 writes the reopen (reason revert_requested) and then a revert_requested event. The
    // gap makes the anchor observable: the event is at 10:02, the transition at 10:00.
    const { facts } = sdlcFixture()
    const base = computeTimeMetrics(facts, WINDOW).failedRecovery
    expect(base).toEqual({ state: "value", value: 90, n: 1 })
    const withRevert: SdlcFacts = {
      ...facts,
      events: [
        ...facts.events,
        {
          itemId: "FAC-1",
          at: D("04T10:00:00.000"),
          kind: "transition",
          fromState: "done",
          toState: "reopened",
          actor: "founder",
          reason: "revert_requested",
        },
        {
          itemId: "FAC-1",
          at: D("04T10:02:00.000"),
          kind: "revert_requested",
          fromState: null,
          toState: null,
          actor: "founder",
          reason: null,
        },
        {
          itemId: "FAC-1",
          at: D("04T12:00:00.000"),
          kind: "transition",
          fromState: "review",
          toState: "deploy",
          actor: "agent",
          reason: "pull_request_merged",
        },
      ],
    }
    // 118 (10:02 to 12:00) and 90: two failures, median 104, not three.
    expect(computeTimeMetrics(withRevert, WINDOW).failedRecovery).toEqual({
      state: "value",
      value: 104,
      n: 2,
    })
  })

  it("two failure events between the same two merges are one failure, the first", () => {
    const facts = story([
      { at: merge1, type: "merge" },
      { at: D("03T11:00:00.000"), type: "contract_failed" },
      { at: D("03T11:30:00.000"), type: "revert" },
      { at: D("03T12:00:00.000"), type: "merge" },
    ])
    expect(computeTimeMetrics(facts, WIDE).failedRecovery).toEqual({
      state: "value",
      value: 60,
      n: 1,
    })
  })

  it("a lone revert_requested event is a failure", () => {
    const facts = story([
      { at: merge1, type: "merge" },
      { at: D("04T10:00:00.000"), type: "revert" },
      { at: D("04T12:00:00.000"), type: "merge" },
    ])
    expect(computeTimeMetrics(facts, WIDE).failedRecovery).toEqual({
      state: "value",
      value: 120,
      n: 1,
    })
  })

  it("the 7-day rule: exactly merge + 7 d counts, one millisecond later does not", () => {
    const run = (extraMs: number) =>
      computeTimeMetrics(
        story([
          { at: merge1, type: "merge" },
          { at: new Date(merge1.getTime() + 7 * DAY + extraMs), type: "contract_failed" },
          { at: new Date(merge1.getTime() + 7 * DAY + extraMs + 3_600_000), type: "merge" },
        ]),
        WIDE,
      ).failedRecovery
    expect(run(0)).toEqual({ state: "value", value: 60, n: 1 })
    expect(run(1)).toEqual({ state: "no_data", value: null, n: 0 })
  })

  it("a failure with no later merge adds no sample", () => {
    const only = story([
      { at: merge1, type: "merge" },
      { at: D("03T12:00:00.000"), type: "contract_failed" },
    ])
    expect(computeTimeMetrics(only, WIDE).failedRecovery).toEqual({
      state: "no_data",
      value: null,
      n: 0,
    })
    const { facts } = sdlcFixture()
    const extra: SdlcFacts = {
      ...facts,
      events: [
        ...facts.events,
        {
          itemId: "FAC-1",
          at: D("04T08:00:00.000"),
          kind: "transition",
          fromState: "done",
          toState: "reopened",
          actor: "system",
          reason: "contract_failed",
        },
      ],
    }
    expect(computeTimeMetrics(extra, WINDOW).failedRecovery).toEqual({
      state: "value",
      value: 90,
      n: 1,
    })
  })

  it("is anchored on the failure: its merge may be before from, its recovery may not matter", () => {
    const w = { from: D("05T00:00:00.000"), to: D("20T00:00:00.000") }
    // Merge before from, failure inside: counts.
    const inside = story([
      { at: D("04T10:00:00.000"), type: "merge" },
      { at: D("05T10:00:00.000"), type: "contract_failed" },
      { at: D("05T11:00:00.000"), type: "merge" },
    ])
    expect(computeTimeMetrics(inside, w).failedRecovery).toEqual({
      state: "value",
      value: 60,
      n: 1,
    })
    // Failure before from, recovery merge inside: does not count.
    const before = story([
      { at: D("03T10:00:00.000"), type: "merge" },
      { at: D("04T10:00:00.000"), type: "contract_failed" },
      { at: D("05T11:00:00.000"), type: "merge" },
    ])
    expect(computeTimeMetrics(before, w).failedRecovery.n).toBe(0)
  })

  it("reads nothing at or after the window's end: a recovery merge at to is not a sample", () => {
    const events = (mergeAt: Date) =>
      story([
        { at: merge1, type: "merge" },
        { at: D("04T10:00:00.000"), type: "contract_failed" },
        { at: mergeAt, type: "merge" },
      ])
    const w = { from: D("01T00:00:00.000"), to: D("04T12:00:00.000") }
    expect(computeTimeMetrics(events(D("04T12:00:00.000")), w).failedRecovery.n).toBe(0)
    expect(computeTimeMetrics(events(D("04T11:59:59.999")), w).failedRecovery.n).toBe(1)
  })

  it("changeFailures gives the failure, its merge and its recovery", () => {
    const facts = story([
      { at: merge1, type: "merge" },
      { at: D("03T12:00:00.000"), type: "revert_transition" },
      { at: D("03T12:00:00.001"), type: "revert" },
      { at: D("03T13:00:00.000"), type: "merge" },
      { at: D("04T00:00:00.000"), type: "contract_failed" },
    ])
    const sorted = eventsByItem(facts).get("X") ?? []
    const found = changeFailures(sorted)
    expect(
      found.map((f) => [f.failure.at.toISOString(), f.next?.at.toISOString() ?? null]),
    ).toEqual([
      ["2032-01-03T12:00:00.001Z", "2032-01-03T13:00:00.000Z"],
      ["2032-01-04T00:00:00.000Z", null],
    ])
  })
})

describe("signalToFirstAction and leadTime variants", () => {
  const attempt = (startedAt: Date, kind: "fix" | "investigate" = "investigate") => ({
    id: "a",
    itemId: "X",
    kind,
    result: null,
    number: 1,
    startedAt,
    finishedAt: null,
    reviewerVerdict: null,
    costUnits: null,
    costEstimated: false,
  })
  const w = { from: D("02T00:00:00.000"), to: D("10T00:00:00.000") }

  it("is anchored on createdAt: 1 ms before from is out, exactly from is in", () => {
    const run = (createdAt: Date) =>
      computeTimeMetrics(
        {
          ...story([]),
          items: story([]).items.map((i) => ({ ...i, createdAt })),
          attempts: [attempt(D("03T00:00:00.000"))],
        },
        w,
      ).signalToFirstAction
    expect(run(new Date(w.from.getTime() - 1)).state).toBe("no_data")
    expect(run(w.from).n).toBe(1)
  })

  it("reads no attempt that starts at or after to", () => {
    const run = (startedAt: Date) =>
      computeTimeMetrics({ ...story([]), attempts: [attempt(startedAt)] }, w).signalToFirstAction
    expect(run(new Date(w.to.getTime() - 1)).n).toBe(1)
    expect(run(w.to).n).toBe(0)
  })

  it("a merged item without a fix started before its merge counts in signalToMerged only", () => {
    const merged = story([{ at: D("04T10:00:00.000"), type: "merge" }])
    const none = computeTimeMetrics({ ...merged, attempts: [] }, w)
    const late = computeTimeMetrics(
      { ...merged, attempts: [attempt(D("04T10:00:00.001"), "fix")] },
      w,
    )
    const investigateOnly = computeTimeMetrics(
      { ...merged, attempts: [attempt(D("03T00:00:00.000"))] },
      w,
    )
    for (const m of [none, late, investigateOnly]) {
      expect(m.signalToMerged.n).toBe(1)
      expect(m.leadTime).toEqual({ state: "no_data", value: null, n: 0 })
    }
  })
})
