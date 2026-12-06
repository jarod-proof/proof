import type { SdlcView } from "../api/schemas"
import { valueText } from "./goal-card"

/** The active goals beside the Outcome metrics: where each stands, or "Not reported". */
export function GoalTiles({ goals }: { goals: SdlcView["goals"] }) {
  if (goals.length === 0) return null
  return (
    <ul
      aria-label="Active goals"
      className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3"
    >
      {goals.map((g) => (
        <li
          key={g.id}
          className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-muted p-3.5"
        >
          <span className="text-sm font-medium text-foreground wrap-anywhere">{g.name}</span>
          <span className="text-xs text-muted-foreground wrap-anywhere">{g.label}</span>
          <span className="font-mono text-xl font-medium text-foreground">
            {g.current === null ? "Not reported" : valueText(g.current, g.unit)}
          </span>
          <span className="text-xs text-faint">Target {valueText(g.target, g.unit)}</span>
          {g.progressPct === null ? null : (
            <progress
              aria-label={`${g.name}, progress to target`}
              max={100}
              value={Math.max(0, Math.min(100, g.progressPct))}
              className="h-2 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-border [&::-webkit-progress-value]:bg-primary"
            />
          )}
        </li>
      ))}
    </ul>
  )
}
