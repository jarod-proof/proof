// Per signal source: items, auto-resolved share, median time to merge and reopens (Task 4).
import { inWindow } from "./range"
import { computeRateMetrics, restrictItems } from "./rates"
import type { SdlcFacts, SdlcView } from "./types"

type Window = { from: Date; to: Date }
type SignalSource = SdlcView["sources"][number]["source"]

// Phase 4's SIGNAL_SOURCES order (a test pins it); the metrics may not value-import work/.
const SOURCES = [
  "github_issue",
  "ci_failure",
  "manual",
  "sentry",
  "posthog",
] as const satisfies readonly SignalSource[]

/**
 * `signalToMergedMedian` is Task 3's signalToMerged for the facts it is given (the join passes
 * `(sub, w) => computeTimeMetrics(sub, w).signalToMerged.value`). It is only asked about a
 * connected source, with the facts narrowed to that source.
 */
export function computeSources(
  facts: SdlcFacts,
  window: Window,
  signalToMergedMedian: (sub: SdlcFacts, window: Window) => number | null,
): SdlcView["sources"] {
  return SOURCES.map((source) => {
    if (!facts.connected.sources.includes(source)) {
      return {
        source,
        connected: false,
        items: null,
        autoResolvedPct: null,
        medianMinutes: null,
        reopened: null,
      }
    }
    const sub = restrictItems(facts, (i) => i.source === source)
    return {
      source,
      connected: true,
      items: sub.items.filter((i) => inWindow(i.createdAt, window)).length,
      autoResolvedPct: computeRateMetrics(sub, window).autoResolvedShare.value,
      medianMinutes: signalToMergedMedian(sub, window),
      reopened: sub.events.filter(
        (e) => e.kind === "transition" && e.toState === "reopened" && inWindow(e.at, window),
      ).length,
    }
  })
}
