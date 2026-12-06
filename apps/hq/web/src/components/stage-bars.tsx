import type { MetricValue, SdlcView } from "../api/schemas"
import { minutesText } from "../lib/sdlc-format"
import { NotConnected } from "./states"

const STAGE_LABELS = {
  triage: "Triage",
  plan: "Plan",
  attempt: "Attempt",
  review: "Review",
} as const

/**
 * The median minutes each item spent in a stage. The heading states the median of signal to merged
 * (`signalToMerged`), which is NOT the sum of the bars: a median of a sum is not the sum of the
 * medians. Deploy is not observed, so its row says Not connected and has no bar.
 */
export function StageBars({
  stages,
  signalToMerged,
}: {
  stages: SdlcView["stages"]
  signalToMerged: MetricValue
}) {
  const heading =
    signalToMerged.state === "value" && signalToMerged.value !== null
      ? String(signalToMerged.value)
      : "No data in range"
  const max = Math.max(1, ...stages.map((s) => s.medianMinutes ?? 0))
  return (
    <div className="flex flex-col gap-3">
      <h3 className="m-0 text-sm font-medium text-muted-foreground">
        Median minutes per stage, signal to merged: {heading}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {stages.map((s) => (
          <li key={s.stage} data-stage={s.stage} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="text-foreground">{STAGE_LABELS[s.stage]}</span>
              <span className="font-mono text-xs text-soft">
                {s.medianMinutes === null ? "No data in range" : minutesText(s.medianMinutes)}
              </span>
            </div>
            {s.medianMinutes === null ? null : (
              <progress
                aria-label={`${STAGE_LABELS[s.stage]}, median minutes`}
                max={max}
                value={s.medianMinutes}
                className="h-2 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
              />
            )}
          </li>
        ))}
        <li data-stage="deploy">
          <NotConnected source="The deploy source" what="Deploy" />
        </li>
      </ul>
    </div>
  )
}
