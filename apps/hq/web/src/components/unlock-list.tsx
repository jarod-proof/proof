import type { UnlockView } from "../api/schemas"
import { UNLOCK_LABELS } from "../lib/readiness-view"

const STATE_TEXT: Record<UnlockView["state"], string> = {
  reached: "Reached",
  partial: "Partial",
  locked: "Locked",
}
const STATE_TONE: Record<UnlockView["state"], string> = {
  reached: "text-success",
  partial: "text-solar",
  locked: "text-faint",
}

/**
 * What each level of autonomy needs, as hq counts it. A row's state is what readiness says; a row
 * hq marks `blockedByDecision` is not available whatever readiness says, because the founders have
 * not decided it, and says so beside it. An auto-merge row that readiness has reached reads
 * "Readiness reached", never "unlocked": reaching it changes nothing an agent may do.
 */
export function UnlockList({
  unlocks,
  names,
}: {
  unlocks: UnlockView[]
  /** Check names by id, for the checks a row says are missing. */
  names: Record<string, string>
}) {
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0">
      {unlocks.map((row) => {
        const autoMerge = row.level.startsWith("auto_merge")
        const state =
          autoMerge && row.state === "reached" ? "Readiness reached" : STATE_TEXT[row.state]
        return (
          <li
            key={row.level}
            className="flex min-w-0 flex-col gap-1.5 rounded-card border border-border bg-card p-3.5"
          >
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="min-w-0 text-sm font-semibold wrap-anywhere">
                {UNLOCK_LABELS[row.level]}
              </span>
              <span className={`text-xs font-bold ${STATE_TONE[row.state]}`}>{state}</span>
              {row.blockedByDecision ? (
                <span className="text-xs font-bold text-solar">Blocked by founder decision</span>
              ) : null}
            </div>
            <p className="m-0 text-xs text-muted-foreground wrap-anywhere">{row.needs}</p>
            {row.journeys ? (
              <p className="m-0 font-mono text-[11px] text-faint">
                {row.journeys.covered} of {row.journeys.total} journeys
              </p>
            ) : null}
            {row.missing.length > 0 ? (
              <p className="m-0 text-xs text-soft wrap-anywhere">
                {`Missing: ${row.missing.map((id) => names[id] ?? id).join(", ")}`}
              </p>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
