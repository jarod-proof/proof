// Count, rate and cost metrics over one window (Task 4). Pure: no clock, no I/O; `now` arrives as
// the window's `to`. Every function reads half-open [from, to) windows.
import { REWORK_DAYS, RESOLVED_AFTER_HOURS } from "./constants"
import { inWindow } from "./range"
import { meanOf, roundTo } from "./stats"
import { unitsToUsd } from "../data/money"
import { changeFailures, eventsByItem, isMerge, type Scope } from "./time"
import type { RangeBounds, SdlcFacts } from "./types"

type Event = SdlcFacts["events"][number]
type Attempt = SdlcFacts["attempts"][number]
type Window = { from: Date; to: Date }
export type { Scope }

/** A computed metric: `no_data` (never 0) when the denominator is zero. */
export interface RateMetric {
  state: "value" | "no_data"
  value: number | null
  n: number | null
  note: string
}

export type RateMetricId =
  | "changeFailRate"
  | "reworkRate"
  | "itemsResolved"
  | "autoResolvedShare"
  | "touchesPerItem"
  | "attemptsPerFix"
  | "triagePrecision"
  | "costPerResolved"
  | "stillResolved24h"

const HOUR = 3_600_000
const DAY = 24 * HOUR

const noData = (): RateMetric => ({ state: "no_data", value: null, n: null, note: "" })
const valueOf = (value: number, n: number | null, places: number, note = ""): RateMetric => ({
  state: "value",
  value: roundTo(value, places),
  n,
  note,
})
const share = (part: number, whole: number, note = "") =>
  whole === 0 ? noData() : valueOf((part / whole) * 100, whole, 1, note)

/** Keeps only the items of one signal class (an item's source is its class) and their rows. */
export function scopeFacts(facts: SdlcFacts, scope?: Scope): SdlcFacts {
  if (!scope) return facts
  return restrictItems(facts, (i) => i.source === scope.signalClass)
}

/** Keeps the items `keep` accepts and the events and attempts of those items. */
export function restrictItems(
  facts: SdlcFacts,
  keep: (item: SdlcFacts["items"][number]) => boolean,
): SdlcFacts {
  const items = facts.items.filter(keep)
  const ids = new Set(items.map((i) => i.id))
  return {
    ...facts,
    items,
    events: facts.events.filter((e) => ids.has(e.itemId)),
    attempts: facts.attempts.filter((a) => ids.has(a.itemId)),
  }
}

const isDone = (e: Event) => e.kind === "transition" && e.toState === "done"
const isReopen = (e: Event) => e.kind === "transition" && e.toState === "reopened"

/**
 * Merges in the window, and how many were followed by a change failure (Task 3's one rule, a
 * failure before `to`) or by rework (a reopen with reason recurrence or reopened, before the
 * item's next merge, within REWORK_DAYS and before `to`).
 */
function mergeOutcomes(facts: SdlcFacts, w: Window) {
  let merges = 0
  let reworked = 0
  const failedMerges = new Set<Event>()
  const by = eventsByItem(facts)
  for (const evs of by.values()) {
    for (const f of changeFailures(evs)) {
      if (f.failure.at.getTime() < w.to.getTime()) failedMerges.add(f.merge)
    }
    evs.forEach((m, i) => {
      if (!isMerge(m) || !inWindow(m.at, w)) return
      merges++
      for (const x of evs.slice(i + 1)) {
        if (isMerge(x) || x.at.getTime() - m.at.getTime() > REWORK_DAYS * DAY) break
        if (x.at.getTime() >= w.to.getTime()) break
        if (isReopen(x) && (x.reason === "recurrence" || x.reason === "reopened")) {
          reworked++
          break
        }
      }
    })
  }
  let failed = 0
  for (const evs of by.values()) {
    for (const m of evs) if (isMerge(m) && inWindow(m.at, w) && failedMerges.has(m)) failed++
  }
  return { merges, failed, reworked }
}

/** Items with a done transition in the window, and the number of those transitions. */
function resolved(facts: SdlcFacts, w: Window) {
  const ids = new Set<string>()
  let transitions = 0
  for (const e of facts.events) {
    if (isDone(e) && inWindow(e.at, w)) {
      ids.add(e.itemId)
      transitions++
    }
  }
  return { ids, transitions }
}

const TOUCH_KINDS = new Set<Event["kind"]>([
  "attempt_requested",
  "question_answered",
  "merge_approved",
  "retry_granted",
  "revert_requested",
])

/**
 * Human touches of one item before `to`: each founder event of a touch kind and each founder
 * transition, plus one for its merge when no founder approved it and no policy merged it (a person
 * merging on GitHub, or an unknown merger, is a person). An approval and the merge are one touch.
 */
function touchesOf(item: SdlcFacts["items"][number], events: Event[], to: Date): number {
  const before = events.filter((e) => e.at.getTime() < to.getTime())
  let touches = before.filter(
    (e) =>
      e.actor === "founder" &&
      // Phase 4 writes a revert as a founder transition (reason revert_requested) plus a founder
      // revert_requested event: the event is the touch, the paired transition is not a second one.
      ((e.kind === "transition" && e.reason !== "revert_requested") || TOUCH_KINDS.has(e.kind)),
  ).length
  const merged = before.some(isMerge)
  const approved = before.some((e) => e.actor === "founder" && e.kind === "merge_approved")
  if (merged && !approved && !item.mergedByPolicy) touches++
  return touches
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The count, rate and cost metrics of I26 over [from, to), optionally for one signal class. */
export function computeRateMetrics(
  facts: SdlcFacts,
  window: Window,
  scope?: Scope,
): Record<RateMetricId, RateMetric> & { costPerResolved: RateMetric & { estimated: boolean } } {
  const f = scopeFacts(facts, scope)
  const byItem = eventsByItem(f)
  const itemOf = new Map(f.items.map((i) => [i.id, i]))
  const { merges, failed, reworked } = mergeOutcomes(f, window)
  const res = resolved(f, window)

  const changeFailRate = share(failed, merges)
  const reworkRate = share(reworked, merges, "Includes merges still inside their 7 days")

  const itemsResolved: RateMetric = {
    state: "value",
    value: res.transitions,
    n: null,
    note: "",
  }

  // Touches.
  let touchTotal = 0
  let untouched = 0
  for (const id of res.ids) {
    const item = itemOf.get(id)
    if (!item) continue
    const t = touchesOf(item, byItem.get(id) ?? [], window.to)
    touchTotal += t
    if (t === 0) untouched++
  }
  const touchNote =
    "An item with no human touch counts; a merge approval or a merge by a person is a touch"
  const autoResolvedShare = share(untouched, res.ids.size, touchNote)
  const touchesPerItem: RateMetric =
    res.ids.size === 0 ? noData() : valueOf(touchTotal / res.ids.size, res.ids.size, 2, touchNote)

  // Attempts per fix.
  const FINISHED = new Set(["approved", "rejected", "failed", "abandoned"])
  const fixes = new Map<string, Attempt[]>()
  for (const a of f.attempts) {
    if (a.kind !== "fix") continue
    const list = fixes.get(a.itemId) ?? []
    list.push(a)
    fixes.set(a.itemId, list)
  }
  const cohort: string[] = []
  for (const [id, list] of fixes) {
    if (list.some((a) => a.result === "approved" && a.finishedAt && inWindow(a.finishedAt, window)))
      cohort.push(id)
  }
  const counts = cohort.map(
    (id) =>
      (fixes.get(id) ?? []).filter(
        (a) =>
          a.result !== null &&
          FINISHED.has(a.result) &&
          a.finishedAt !== null &&
          a.finishedAt.getTime() < window.to.getTime(),
      ).length,
  )
  const firstRejected = cohort.filter((id) => {
    const first = [...(fixes.get(id) ?? [])].sort((a, b) => a.number - b.number)[0]
    return first?.result === "rejected"
  }).length
  const mean = meanOf(counts)
  const attemptsPerFix: RateMetric =
    mean === null
      ? noData()
      : valueOf(
          mean,
          cohort.length,
          2,
          `${roundTo((firstRejected / cohort.length) * 100, 0)}% of first fix attempts were rejected`,
        )

  // Triage precision.
  let decided = 0
  let withFix = 0
  for (const item of f.items) {
    if (item.source === "manual" || !inWindow(item.createdAt, window)) continue
    // A fix attempt that is requested but not started yet is still "got a fix attempt".
    const hasFix = (fixes.get(item.id) ?? []).some(
      (a) => a.startedAt === null || a.startedAt.getTime() < window.to.getTime(),
    )
    const stopped = (byItem.get(item.id) ?? []).some(
      (e) =>
        e.kind === "transition" &&
        e.toState === "stopped" &&
        e.actor === "founder" &&
        e.at.getTime() < window.to.getTime(),
    )
    if (hasFix || stopped) decided++
    if (hasFix) withFix++
  }
  const triagePrecision = share(withFix, decided)

  // Cost per resolved item.
  let units = 0
  let noRun = 0
  let costed = 0
  let estimated = 0
  for (const a of f.attempts) {
    if (!res.ids.has(a.itemId)) continue
    // An attempt that started at or after `to` is not read (as in the time metrics).
    if (a.startedAt !== null && a.startedAt.getTime() >= window.to.getTime()) continue
    if (a.costUnits === null) noRun++
    else {
      units += a.costUnits
      costed++
    }
    if (a.costEstimated) estimated++
  }
  const costNote =
    `${plural(noRun, "attempt has", "attempts have")} no run cost` +
    (estimated > 0
      ? `; ${plural(estimated, "figure is an estimate", "figures are estimates")}`
      : "")
  const costPerResolved =
    res.ids.size === 0 || costed === 0
      ? {
          ...noData(),
          ...(noRun > 0 ? { note: costNote } : {}),
          estimated: false,
        }
      : {
          ...valueOf(unitsToUsd(units) / res.ids.size, res.ids.size, 2, costNote),
          estimated: estimated > 0,
        }

  // Still resolved after 24 h: the first done in the window that is old enough, per item.
  const cutoff = window.to.getTime() - RESOLVED_AFTER_HOURS * HOUR
  let cohortN = 0
  let held = 0
  for (const evs of byItem.values()) {
    const doneAt = evs.find((e) => isDone(e) && inWindow(e.at, window) && e.at.getTime() <= cutoff)
    if (!doneAt) continue
    cohortN++
    const idx = evs.indexOf(doneAt)
    const reopened = evs
      .slice(idx + 1)
      .some(
        (e) => isReopen(e) && e.at.getTime() - doneAt.at.getTime() < RESOLVED_AFTER_HOURS * HOUR,
      )
    if (!reopened) held++
  }
  const stillResolved24h = share(held, cohortN)

  return {
    changeFailRate,
    reworkRate,
    itemsResolved,
    autoResolvedShare,
    touchesPerItem,
    attemptsPerFix,
    triagePrecision,
    costPerResolved,
    stillResolved24h,
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const two = (n: number) => String(n).padStart(2, "0")

/** Items resolved per bucket of the range (UTC), the last bucket cut at `to`. */
export function resolvedSeries(
  facts: SdlcFacts,
  bounds: RangeBounds,
): { start: string; label: string; count: number }[] {
  const hourly = bounds.bucketMs === HOUR
  return Array.from({ length: bounds.buckets }, (_, i) => {
    const start = new Date(bounds.from.getTime() + i * bounds.bucketMs)
    const end = Math.min(start.getTime() + bounds.bucketMs, bounds.to.getTime())
    const count = facts.events.filter(
      (e) => isDone(e) && e.at.getTime() >= start.getTime() && e.at.getTime() < end,
    ).length
    const label = hourly
      ? `${two(start.getUTCHours())}:00`
      : `${MONTHS[start.getUTCMonth()]} ${start.getUTCDate()}`
    return { start: start.toISOString(), label, count }
  })
}
