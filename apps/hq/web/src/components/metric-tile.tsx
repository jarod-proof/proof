import type { MetricId } from "../../../src/metrics/constants"
import { statusTextOf } from "../../../src/metrics/definitions"
import type { MetricValue } from "../api/schemas"
import { metricValueText } from "../lib/sdlc-format"
import { KpiCard } from "./kpi-card"
import { NotConnected } from "./states"

/** What a metric reads from, for the line under "Not connected". */
const SOURCE_OF: Partial<Record<MetricId, string>> = { deployFrequency: "The deploy source" }

function toneOf(tile: MetricValue): "default" | "ok" | "attention" | "bad" {
  switch (tile.guardrail?.state) {
    case "within":
      return "ok"
    case "watch":
      return "attention"
    case "breached":
      return "bad"
    default:
      return "default"
  }
}

/**
 * One metric. The words and the guardrail state are hq's: a value is shown only for a tile that has
 * one, a tile with no data says so and never reads 0, and a source that is not connected says Not
 * connected and no number.
 */
export function MetricTile({ tile }: { tile: MetricValue }) {
  if (tile.state === "not_connected") {
    return (
      <div data-metric={tile.id} className="min-w-0">
        <NotConnected
          source={SOURCE_OF[tile.id] ?? "The source of this metric"}
          what={tile.label}
        />
      </div>
    )
  }
  const status = statusTextOf(tile)
  const lowSample = tile.state === "value" && tile.lowSample
  return (
    <div data-metric={tile.id} className="min-w-0">
      <KpiCard
        label={tile.label}
        value={tile.state === "value" ? metricValueText(tile) : "–"}
        status={lowSample ? `${status} · Low sample, n=${tile.n ?? 0}` : status}
        note={tile.note}
        tone={tile.state === "value" ? toneOf(tile) : "default"}
      />
    </div>
  )
}
