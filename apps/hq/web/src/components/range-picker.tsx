import { Link } from "@tanstack/react-router"

import { SDLC_RANGES, type SdlcRange } from "../../../src/metrics/constants"

const LABELS: Record<SdlcRange, string> = { "24h": "24 h", "7d": "7 d", "30d": "30 d" }

/**
 * The range choice as a set of links (the URL is the state, so Back and a shared link work):
 * `aria-current="page"` marks the range on screen. A plain click is handed to `onRange`, which
 * navigates; a modified click (new tab) keeps the link's own address.
 */
export function RangePicker({
  range,
  onRange,
}: {
  range: SdlcRange
  onRange(range: SdlcRange): void
}) {
  return (
    <nav aria-label="Range" className="flex items-center gap-1 rounded-lg border border-border p-1">
      {SDLC_RANGES.map((r) => (
        <Link
          key={r}
          to="/sdlc"
          search={{ range: r }}
          aria-current={r === range ? "page" : undefined}
          onClick={(event) => {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            ) {
              return
            }
            event.preventDefault()
            onRange(r)
          }}
          className={`inline-flex min-h-touch min-w-12 items-center justify-center rounded-md px-3 text-sm ${
            r === range ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {LABELS[r]}
        </Link>
      ))}
    </nav>
  )
}
