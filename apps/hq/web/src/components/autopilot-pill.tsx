export interface AutopilotPillProps {
  /** What `get_autonomy_policy` says; null while hq has not answered (or could not be asked). */
  autopilot: { on: boolean; reason: string } | null
  /** The kill switch holds: nothing starts, whatever the policy says. */
  paused: boolean
}

const BASE =
  "inline-flex min-h-touch items-center gap-2 rounded-control border px-3.5 text-sm font-medium"

/**
 * The header's autopilot pill. `Autopilot on` appears only when hq says it is on: this component
 * has no other source and no default, so a missing or failed answer reads "not reported", never on.
 */
export function AutopilotPill({ autopilot, paused }: AutopilotPillProps) {
  if (paused) {
    return (
      <span
        title={autopilot?.reason ?? "Agents are paused"}
        className={`${BASE} border-destructive bg-background text-destructive`}
      >
        <span aria-hidden="true" className="size-2 rounded-full bg-destructive" />
        Paused
      </span>
    )
  }
  if (autopilot === null) {
    return (
      <span
        title="hq did not say whether agents start work on their own"
        className={`${BASE} border-border bg-muted text-muted-foreground`}
      >
        <span aria-hidden="true" className="size-2 rounded-full bg-faint" />
        Autopilot not reported
      </span>
    )
  }
  if (autopilot.on) {
    return (
      <span
        title={autopilot.reason}
        className={`${BASE} border-success bg-background text-success`}
      >
        <span aria-hidden="true" className="size-2 rounded-full bg-success" />
        Autopilot on
      </span>
    )
  }
  return (
    <span
      title={autopilot.reason}
      className={`${BASE} border-border bg-muted text-muted-foreground`}
    >
      <span aria-hidden="true" className="size-2 rounded-full bg-faint" />
      Autopilot off
    </span>
  )
}
