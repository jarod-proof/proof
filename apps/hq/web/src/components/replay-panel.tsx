import type { ReplayReport } from "../api/schemas"

const show = (v: unknown): string =>
  v === undefined ? "none" : typeof v === "string" ? v : (JSON.stringify(v) ?? "none")

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/**
 * A dry run of a change on past incidents. Every line is a counterfactual and says "would have";
 * nothing here is a measurement. Titles, notes and reasons are text hq stored (item titles come from
 * outside), so they are only ever rendered as text.
 */
export function ReplayPanel({ report }: { report: ReplayReport }) {
  const tiers = Object.entries(report.mergeStaysFounder.tiers)
  const reasons = Object.entries(report.mergeStaysFounder.reasons)
  return (
    <section
      aria-label="Replay on past incidents"
      className="flex min-w-0 flex-col gap-2.5 rounded-card border border-border bg-background p-3.5 text-xs text-soft"
    >
      <h4 className="m-0 text-sm font-semibold text-foreground">What would have happened</h4>
      <p className="m-0 text-foreground wrap-anywhere">{report.headline}</p>
      {report.blocked ? (
        <div className="flex flex-col gap-1">
          <p className="m-0 font-medium text-destructive wrap-anywhere">
            {`Blocked by ${report.blocked.message}`}
          </p>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {report.blocked.violations.map((v) => (
              <li key={`${v.path}:${v.rule}:${v.message}`} className="wrap-anywhere">
                {`${v.path}: ${v.message}`}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        <li>{`Replayed ${report.evaluated} ${plural(report.evaluated, "item", "items")} from the last ${report.days} days (a dry run, not a measurement).`}</li>
        <li>{`${report.startsRefused} ${plural(report.startsRefused, "start", "starts")} would have been refused.`}</li>
        <li>{`${report.startsNewlyAllowed} ${plural(report.startsNewlyAllowed, "start", "starts")} would have been newly allowed.`}</li>
        <li>{`Dispatch: ${report.dispatch.allowedBefore} would have been allowed before, ${report.dispatch.allowedAfter} after.`}</li>
        <li>{`Merges by policy: ${report.mergeByPolicyBefore} before (re-checked under today's policy), ${report.mergeByPolicy} would have merged by policy, ${report.mergeByPolicyLaterReopened} of them ${report.mergeByPolicyLaterReopened === 1 ? "was" : "were"} later reopened.`}</li>
        <li>{`${report.mergeStaysFounder.total} merges would have stayed with a founder${
          tiers.length > 0 ? ` (${tiers.map(([k, n]) => `${k}: ${n}`).join(", ")})` : ""
        }.`}</li>
        {reasons.map(([reason, n]) => (
          <li key={reason} className="wrap-anywhere">{`${n} because ${reason}`}</li>
        ))}
      </ul>
      {report.changes.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono">
          {report.changes.map((c) => (
            <li key={c.path} className="wrap-anywhere">
              {`${c.path}: ${show(c.before)} -> ${show(c.after)}`}
            </li>
          ))}
        </ul>
      ) : null}
      {report.rows.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="m-0 font-medium text-foreground">
            {`Showing ${report.rows.length} of ${report.rowsTotal}`}
          </p>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {report.rows.map((row) => (
              <li
                key={row.itemId}
                className="flex min-w-0 flex-col gap-0.5 border-t border-border pt-1.5 wrap-anywhere"
              >
                <span>
                  <span className="font-mono text-faint">{row.displayId}</span>{" "}
                  <span className="text-foreground">{row.title}</span>
                </span>
                <span>{`${row.outcome}: ${row.what}`}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report.notes.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {report.notes.map((note) => (
            <li key={note} className="wrap-anywhere">
              {note}
            </li>
          ))}
        </ul>
      ) : null}
      {report.cannotReplay.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="m-0 font-medium text-foreground">What replay cannot show</p>
          <ul
            aria-label="What replay cannot show"
            className="m-0 flex list-disc flex-col gap-0.5 pl-4"
          >
            {report.cannotReplay.map((c) => (
              <li key={c} className="wrap-anywhere">
                {c}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report.limits ? <p className="m-0 text-faint wrap-anywhere">{report.limits}</p> : null}
    </section>
  )
}
