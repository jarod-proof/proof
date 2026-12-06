import type { LadderEntryView } from "../api/schemas"
import { LEVEL_LABELS, WAITING_FOR_DECISION } from "../lib/policy-draft"

const BAR =
  "h-2 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"

/**
 * The earned-autonomy ladder, one row per signal class: its level, the rule for the next level, how
 * far along it is and, when something other than evidence holds it, what. Everything is hq's text.
 */
export function LadderList({ entries }: { entries: LadderEntryView[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
      {entries.map((entry) => (
        <li
          key={entry.cls}
          data-testid={`ladder-${entry.cls}`}
          className="flex min-w-0 flex-col gap-1.5 rounded-card border border-border bg-muted p-3.5"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="text-sm font-medium text-foreground wrap-anywhere">{entry.label}</span>
            <span className="font-mono text-xs text-soft">{LEVEL_LABELS[entry.level]}</span>
          </div>
          {entry.connected ? (
            <>
              <span className="text-xs text-soft wrap-anywhere">{entry.rule}</span>
              <progress
                aria-label={`${entry.label}: progress to the next level`}
                className={BAR}
                max={entry.progress.need}
                value={Math.min(entry.progress.have, entry.progress.need)}
              />
              <span className="font-mono text-xs text-faint">{entry.progress.label}</span>
              {entry.blockedBy === "founder_decision" ? (
                <span className="text-xs text-solar">{WAITING_FOR_DECISION}</span>
              ) : null}
              {entry.blockedBy === "readiness" ? (
                <span className="text-xs text-solar">Waiting for the repo's readiness checks</span>
              ) : null}
              {entry.demotionDue ? (
                <span className="text-xs text-destructive">Due to come down a level</span>
              ) : null}
            </>
          ) : (
            <span className="text-xs text-muted-foreground">
              Not connected: {entry.label} sends no signals to this hq yet.
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}
