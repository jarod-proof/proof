// Time metrics (I26): lead time, signal to merged, signal to first action and failed recovery.
// Pure: every function reads only its arguments, never a clock.
import { REWORK_DAYS } from "./constants"
import { medianOf, roundTo } from "./stats"
import { inWindow } from "./range"
import type { SdlcFacts, SignalClass } from "./types"

type Event = SdlcFacts["events"][number]
type Item = SdlcFacts["items"][number]

export interface TimeValue {
  state: "value" | "no_data"
  value: number | null
  n: number
}

export interface TimeMetrics {
  leadTime: TimeValue
  signalToMerged: TimeValue
  signalToFirstAction: TimeValue
  failedRecovery: TimeValue
}

export type Scope = { signalClass: SignalClass }

export interface ChangeFailure {
  failure: Event
  /** The merge the failure followed. */
  merge: Event
  /** The item's next merge after the failure, or null while it is unrecovered. */
  next: Event | null
}

/**
 * The change failures in one item's events (sorted, from `eventsByItem`), by one rule: a revert
 * request, or a transition to reopened with reason contract_failed, that comes after a merge and
 * at most REWORK_DAYS after it, before that merge's next merge. Each merge has at most one
 * failure: Phase 4 writes a revert as a transition to reopened (reason revert_requested) followed
 * by a revert_requested event, and that pair is ONE failure, anchored on the event. The caller
 * applies the window (the failure's time, and whether `next` is before the window's end).
 */
export function changeFailures(sorted: Event[]): ChangeFailure[] {
  const out: ChangeFailure[] = []
  let lastMerge: Event | null = null
  let open: ChangeFailure | null = null
  for (const e of sorted) {
    if (isMerge(e)) {
      if (open) open.next = e
      lastMerge = e
      open = null
      continue
    }
    const failed =
      e.kind === "revert_requested" ||
      (e.kind === "transition" && e.toState === "reopened" && e.reason === "contract_failed")
    if (!failed || !lastMerge) continue
    if (e.at.getTime() - lastMerge.at.getTime() > REWORK_DAYS * DAY) continue
    if (open) continue
    open = { failure: e, merge: lastMerge, next: null }
    out.push(open)
  }
  return out
}

const MINUTE = 60_000
const DAY = 24 * 3_600_000

export const isMerge = (e: Event) => e.kind === "transition" && e.reason === "pull_request_merged"

/** The items a scope keeps: all, or those whose signal source is the class. */
export function scopedItems(facts: SdlcFacts, scope?: Scope): Item[] {
  return scope ? facts.items.filter((i) => i.source === scope.signalClass) : facts.items
}

/**
 * An item's events in time order. The order is deterministic for any input order: events at the
 * same time break the tie on the state they enter, then kind, from state and reason.
 */
export function eventsByItem(facts: SdlcFacts): Map<string, Event[]> {
  const by = new Map<string, Event[]>()
  for (const e of facts.events) {
    const list = by.get(e.itemId)
    if (list) list.push(e)
    else by.set(e.itemId, [e])
  }
  const key = (e: Event) => `${e.toState ?? ""}|${e.kind}|${e.fromState ?? ""}|${e.reason ?? ""}`
  for (const list of by.values()) {
    list.sort(
      (a, b) => a.at.getTime() - b.at.getTime() || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0),
    )
  }
  return by
}

/**
 * The item's first merge ever, or null. `events` must be one item's list from `eventsByItem`
 * (sorted by time): on an unsorted list "first" would be whatever comes first in the input.
 */
export function firstMerge(events: Event[] | undefined): Event | null {
  return events?.find(isMerge) ?? null
}

function summarize(minutes: number[]): TimeValue {
  const m = medianOf(minutes)
  return m === null
    ? { state: "no_data", value: null, n: 0 }
    : { state: "value", value: roundTo(m, 1), n: minutes.length }
}

const NO_FACTS = { state: "no_data", value: null, n: 0 } as const

export function computeTimeMetrics(
  facts: SdlcFacts,
  window: { from: Date; to: Date },
  scope?: Scope,
): TimeMetrics {
  const events = eventsByItem(facts)
  const items = scopedItems(facts, scope)

  const firstFixStart = new Map<string, number>()
  const firstAttemptStart = new Map<string, number>()
  for (const a of facts.attempts) {
    // Facts after the window's end are not read: the previous period must not see a later attempt.
    if (!a.startedAt || a.startedAt.getTime() >= window.to.getTime()) continue
    const t = a.startedAt.getTime()
    if (t < (firstAttemptStart.get(a.itemId) ?? Infinity)) firstAttemptStart.set(a.itemId, t)
    if (a.kind === "fix" && t < (firstFixStart.get(a.itemId) ?? Infinity)) {
      firstFixStart.set(a.itemId, t)
    }
  }

  const lead: number[] = []
  const signal: number[] = []
  const firstAction: number[] = []
  const recovery: number[] = []

  for (const item of items) {
    const list = events.get(item.id)
    // Only the FIRST merge counts: a later re-merge is a recovery, never a second lead time.
    const merge = firstMerge(list)
    if (merge && inWindow(merge.at, window)) {
      signal.push((merge.at.getTime() - item.createdAt.getTime()) / MINUTE)
      const fix = firstFixStart.get(item.id)
      if (fix !== undefined && fix <= merge.at.getTime()) {
        lead.push((merge.at.getTime() - fix) / MINUTE)
      }
    }

    if (inWindow(item.createdAt, window)) {
      const first = firstAttemptStart.get(item.id)
      if (first !== undefined) firstAction.push((first - item.createdAt.getTime()) / MINUTE)
    }

    // Recovery is the item's next merge after a failure and before the window's end; an
    // unrecovered failure adds no minutes.
    if (!list) continue
    for (const f of changeFailures(list)) {
      if (!inWindow(f.failure.at, window)) continue
      if (f.next && f.next.at.getTime() < window.to.getTime()) {
        recovery.push((f.next.at.getTime() - f.failure.at.getTime()) / MINUTE)
      }
    }
  }

  return {
    leadTime: lead.length ? summarize(lead) : NO_FACTS,
    signalToMerged: signal.length ? summarize(signal) : NO_FACTS,
    signalToFirstAction: firstAction.length ? summarize(firstAction) : NO_FACTS,
    failedRecovery: recovery.length ? summarize(recovery) : NO_FACTS,
  }
}
