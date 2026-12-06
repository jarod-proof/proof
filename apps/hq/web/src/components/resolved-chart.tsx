import type { SdlcRange } from "../../../src/metrics/constants"
import type { SdlcView } from "../api/schemas"

const HEIGHT = 100

/** The title and caption of the chart for a range: hourly buckets for 24 h, daily otherwise. */
export const chartTitle = (range: SdlcRange) =>
  range === "24h" ? "Items resolved per hour" : "Items resolved per day"

/**
 * Which buckets carry a label: every one for 7 d; for 24 h every 6th on a phone and every 3rd from
 * `sm`; for 30 d every 5th and every 2nd. A bucket whose index is a multiple of `narrow` is always
 * labelled; one that is a multiple of `wide` only from `sm`.
 */
export const LABEL_STEPS: Record<SdlcRange, { narrow: number; wide: number }> = {
  "24h": { narrow: 6, wide: 3 },
  "7d": { narrow: 1, wide: 1 },
  "30d": { narrow: 5, wide: 2 },
}

/**
 * Items resolved per bucket: a row of columns, each with its count above an inline SVG bar (the
 * fill from a class; a bucket with none draws no bar) and its label below. The SVG is decoration;
 * a table with the same counts is there for a screen reader.
 */
export function ResolvedChart({ range, series }: { range: SdlcRange; series: SdlcView["series"] }) {
  const max = Math.max(1, ...series.map((b) => b.count))
  const title = chartTitle(range)
  const steps = LABEL_STEPS[range]
  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden="true" className="flex items-end gap-1 sm:gap-2">
        {series.map((bucket, i) => {
          const alwaysLabelled = i % steps.narrow === 0
          const labelled = alwaysLabelled || i % steps.wide === 0
          // Height is the count over the largest count: a bucket with none draws no bar at all.
          const h = (bucket.count / max) * HEIGHT
          const showCount = series.length <= 7 || bucket.count > 0
          return (
            <div
              key={bucket.start}
              data-bucket={bucket.start}
              className="flex min-w-0 flex-1 flex-col items-center gap-1"
            >
              <span className="h-4 font-mono text-xs text-soft">
                {showCount ? bucket.count : ""}
              </span>
              <svg viewBox={`0 0 10 ${HEIGHT}`} preserveAspectRatio="none" className="h-24 w-full">
                <line
                  className="stroke-border"
                  x1={0}
                  x2={10}
                  y1={HEIGHT}
                  y2={HEIGHT}
                  strokeWidth={1}
                />
                {bucket.count === 0 ? null : (
                  <rect
                    className="fill-primary"
                    x={0}
                    y={HEIGHT - h}
                    width={10}
                    height={h}
                    rx={1}
                  />
                )}
              </svg>
              <span
                className={`h-4 whitespace-nowrap font-mono text-[10px] text-faint sm:text-xs ${
                  labelled ? (alwaysLabelled ? "" : "invisible sm:visible") : "invisible"
                }`}
              >
                {labelled ? bucket.label : ""}
              </span>
            </div>
          )
        })}
      </div>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            <th scope="col">Resolved</th>
          </tr>
        </thead>
        <tbody>
          {series.map((bucket) => (
            <tr key={bucket.start}>
              <th scope="row">{bucket.label}</th>
              <td>{bucket.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
