// Assembles the SDLC view (I26) from the count metrics (rates.ts) and Task 3's time metrics. The
// time metrics arrive through `TimeDeps`: Task 3's `computeTimeMetrics` and `computeStages`.
// `createCompute` takes them as an argument so a test can see what is asked of them; the exports
// at the bottom are the real join.
import type { GuardrailConfig, GuardrailId } from "../policy/guardrails"
import {
  LOW_SAMPLE,
  METRIC_GROUPS,
  METRIC_IDS,
  METRIC_LABELS,
  METRIC_UNITS,
  type MetricId,
  type SdlcRange,
} from "./constants"
import { guardrailState, trendOf } from "./definitions"
import { inWindow, rangeBounds } from "./range"
import { computeRateMetrics, resolvedSeries, type RateMetricId, type Scope } from "./rates"
import { computeRoles } from "./roles"
import { computeSources } from "./sources"
import { computeStages } from "./stages"
import { changeFailures, computeTimeMetrics, eventsByItem, scopedItems } from "./time"
import type { MetricValue, SdlcFacts, SdlcView } from "./types"

type Window = { from: Date; to: Date }
export type MetricCore = {
  state: "value" | "no_data" | "not_connected"
  value: number | null
  n: number | null
}
export type TimeMetricId = "leadTime" | "signalToMerged" | "signalToFirstAction" | "failedRecovery"
export interface TimeDeps {
  computeTimeMetrics(
    facts: SdlcFacts,
    window: Window,
    scope?: Scope,
  ): Record<
    TimeMetricId,
    { state: "value" | "no_data"; value: number | null; n: number | null; note?: string }
  >
  computeStages(facts: SdlcFacts, window: Window, scope?: Scope): SdlcView["stages"]
}

const GROUP_SUBS: Record<(typeof METRIC_GROUPS)[number]["id"], string> = {
  instability: "Guardrails. Tuning may never trade these for speed.",
  throughput:
    "The speed measures. Lead time counts from the first fix attempt, signal to merged from the signal.",
  efficiency: "Whether the agents earn their keep.",
  outcome: "Did the problem actually go away.",
}

const DEPLOY_NOTE = "No deploy source is connected"

type Full = Record<MetricId, MetricCore & { note: string }>

/**
 * Failed change recovery's note: the failures in the window whose next merge is missing or at or
 * after `to` ("1 not yet recovered"). Blank when the window has no failure.
 */
function unrecoveredNote(facts: SdlcFacts, window: Window, scope?: Scope): string {
  const ids = new Set(scopedItems(facts, scope).map((i) => i.id))
  let failures = 0
  let unrecovered = 0
  for (const [id, evs] of eventsByItem(facts)) {
    if (!ids.has(id)) continue
    for (const f of changeFailures(evs)) {
      if (!inWindow(f.failure.at, window)) continue
      failures++
      if (!f.next || f.next.at.getTime() >= window.to.getTime()) unrecovered++
    }
  }
  return failures === 0 ? "" : `${unrecovered} not yet recovered`
}

export function createCompute(deps: TimeDeps) {
  function allMetrics(facts: SdlcFacts, window: Window, scope?: Scope): Full {
    const rates = computeRateMetrics(facts, window, scope)
    const time = deps.computeTimeMetrics(facts, window, scope)
    const out = {} as Full
    for (const id of METRIC_IDS) {
      if (id === "deployFrequency") {
        // Deploys are not observed; even a connected source has no events to count yet.
        out[id] = facts.connected.deploys
          ? { state: "no_data", value: null, n: null, note: "" }
          : { state: "not_connected", value: null, n: null, note: DEPLOY_NOTE }
      } else if (id in time) {
        const t = time[id as TimeMetricId]
        const note =
          id === "failedRecovery" ? unrecoveredNote(facts, window, scope) : (t.note ?? "")
        // No data has no sample: Task 3 reports n 0 there, the view says null.
        out[id] = { state: t.state, value: t.value, n: t.state === "value" ? t.n : null, note }
      } else {
        const r = rates[id as RateMetricId]
        out[id] = { state: r.state, value: r.value, n: r.n, note: r.note }
      }
    }
    return out
  }

  function computeMetricValues(
    facts: SdlcFacts,
    window: Window,
    scope?: Scope,
  ): Record<MetricId, MetricCore> {
    const full = allMetrics(facts, window, scope)
    const out = {} as Record<MetricId, MetricCore>
    for (const id of METRIC_IDS)
      out[id] = { state: full[id].state, value: full[id].value, n: full[id].n }
    return out
  }

  function computeSdlc(
    facts: SdlcFacts,
    input: {
      range: SdlcRange
      now: Date
      guardrails: Record<GuardrailId, GuardrailConfig>
      prevFacts?: SdlcFacts
    },
  ): SdlcView {
    const bounds = rangeBounds(input.range, input.now)
    const window = { from: bounds.from, to: bounds.to }
    const current = allMetrics(facts, window)
    const previous = input.prevFacts
      ? allMetrics(input.prevFacts, { from: bounds.prevFrom, to: bounds.prevTo })
      : null

    const tile = (id: MetricId): MetricValue => {
      const m = current[id]
      const prev = previous?.[id]
      const prevValue = prev?.state === "value" ? prev.value : null
      const config = (input.guardrails as Partial<Record<MetricId, GuardrailConfig>>)[id]
      return {
        id,
        label: METRIC_LABELS[id],
        state: m.state,
        value: m.value,
        unit: METRIC_UNITS[id],
        n: m.n,
        lowSample: m.state === "value" && m.n !== null && m.n < LOW_SAMPLE,
        previous: prevValue,
        trend: m.state === "value" ? trendOf(id, m.value, prevValue) : null,
        guardrail:
          config && m.state !== "not_connected"
            ? {
                state: guardrailState(m.value, config),
                kind: config.kind,
                direction: config.direction,
                limit: config.limit,
              }
            : null,
        note: m.note,
      }
    }

    return {
      range: input.range,
      from: bounds.from.toISOString(),
      to: bounds.to.toISOString(),
      generatedAt: input.now.toISOString(),
      groups: METRIC_GROUPS.map((g) => ({
        id: g.id,
        title: g.title,
        sub: GROUP_SUBS[g.id],
        tiles: g.tiles.map(tile),
      })),
      goals: facts.goals.map((g) => ({
        id: g.id,
        name: g.name,
        label: g.metric.label,
        unit: g.metric.unit,
        current: g.metric.current,
        target: g.metric.target,
        progressPct: g.progressPct,
      })),
      stages: deps.computeStages(facts, window),
      deploy: { connected: false },
      series: resolvedSeries(facts, bounds),
      sources: computeSources(
        facts,
        window,
        (sub, w) => deps.computeTimeMetrics(sub, w).signalToMerged.value,
      ),
      roles: computeRoles(facts, window),
    }
  }

  return { computeMetricValues, computeSdlc }
}

export const { computeMetricValues, computeSdlc } = createCompute({
  computeTimeMetrics,
  computeStages,
})
