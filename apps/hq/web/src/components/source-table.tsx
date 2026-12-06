import type { SdlcView } from "../api/schemas"
import { minutesText } from "../lib/sdlc-format"
import { NotConnected } from "./states"

export const SOURCE_LABELS: Record<SdlcView["sources"][number]["source"], string> = {
  github_issue: "GitHub issues",
  ci_failure: "CI failures",
  manual: "Manual",
  sentry: "Sentry",
  posthog: "PostHog",
}

const NO_DATA = "No data"

/** The five signal sources. One that is not connected has no numbers, only Not connected. */
export function SourceTable({ sources }: { sources: SdlcView["sources"] }) {
  return (
    <div className="overflow-hidden rounded-card border border-border">
      <table className="w-full border-collapse text-left text-sm">
        <caption className="sr-only">By signal source</caption>
        <thead className="bg-muted text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="p-2 font-medium">
              Source
            </th>
            <th scope="col" className="p-2 font-medium">
              Items
            </th>
            <th scope="col" className="p-2 font-medium">
              Auto-resolved
            </th>
            <th scope="col" className="p-2 font-medium">
              Median time
            </th>
            <th scope="col" className="p-2 font-medium">
              Reopened
            </th>
          </tr>
        </thead>
        <tbody>
          {sources.map((s) => (
            <tr key={s.source} className="border-t border-border">
              <th scope="row" className="p-2 font-normal text-foreground">
                {SOURCE_LABELS[s.source]}
              </th>
              {s.connected ? (
                <>
                  <td className="p-2 font-mono text-xs">{s.items ?? NO_DATA}</td>
                  <td className="p-2 font-mono text-xs">
                    {s.autoResolvedPct === null ? NO_DATA : `${s.autoResolvedPct}%`}
                  </td>
                  <td className="p-2 font-mono text-xs">
                    {s.medianMinutes === null ? NO_DATA : minutesText(s.medianMinutes)}
                  </td>
                  <td className="p-2 font-mono text-xs">{s.reopened ?? NO_DATA}</td>
                </>
              ) : (
                <td colSpan={4} className="p-1.5">
                  <NotConnected source={SOURCE_LABELS[s.source]} what="Signals" />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
