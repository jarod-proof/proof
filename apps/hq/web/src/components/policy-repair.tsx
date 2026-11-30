import { DEFAULT_POLICY } from "../../../src/policy/defaults"
import { ConfirmInline } from "./confirm-inline"

export interface PolicyRepairProps {
  /** hq's own words for why the stored policy cannot be read (plain text). */
  message: string
  /** The stored version hq named: what the repair names twice. `null` when hq named none. */
  version: number | null
  pending: boolean
  /** hq's refusal of the repair, in its own words. */
  error: string | null
  /** Called once per click on the confirmation, nowhere else. */
  onRepair(): void
}

/**
 * The stored policy does not read: hq fails closed and refuses every agent start. The way back is
 * one explicit, confirmed act: save the built-in defaults over the unreadable version (hq judges
 * them as it judges every save, and the unreadable version stays stored). Nothing here is a normal
 * save, and the first click only asks.
 */
export function PolicyRepair({ message, version, pending, error, onRepair }: PolicyRepairProps) {
  const d = DEFAULT_POLICY
  const pushed = Object.values(d.notifications).filter((channel) => channel === "push").length
  return (
    <section
      aria-labelledby="policy-repair"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-attention-border bg-attention-surface p-4"
    >
      <h2 id="policy-repair" className="m-0 text-base font-semibold text-solar">
        The stored policy cannot be read
      </h2>
      <p className="m-0 text-sm wrap-anywhere text-foreground">{message}</p>
      <p className="m-0 text-[13px] text-soft">
        Agents are refused until it reads again. Pause all agents still works: it reads hq&apos;s
        status, not the stored policy.
      </p>
      {version === null ? (
        <p className="m-0 text-[13px] text-soft">
          hq did not name the stored version, so it cannot be repaired from here.
        </p>
      ) : (
        <div className="flex min-w-0 flex-col items-start gap-2">
          <ConfirmInline
            label="Repair the stored policy"
            confirmLabel="Replace with the defaults"
            pending={pending}
            onConfirm={onRepair}
          >
            <span className="block font-medium text-foreground">
              {`Nothing in version ${version} carries over. Every setting becomes the default.`}
            </span>
            <span className="mt-1.5 block">
              {`This is saved as version ${version + 1}: every class on Observe; ${d.attempts.perItem} attempts per item and ${d.attempts.perDay} per day, which can be higher than what was stored; a turn limit of ${d.attempts.turnLimit} and a timeout of ${d.attempts.timeoutMinutes} minutes; reserve ${d.headroomReservePercent}; all ${d.sandboxTools.length} sandbox tools back on; no extra Tier 1 paths, no Tier 2 paths or journeys, and the default checks texts; notifications push for ${pushed} events and digest for the rest.`}
            </span>
            <span className="mt-1.5 block">Review the policy after the repair.</span>
            <span className="mt-1.5 block">
              {`Version ${version} stays in the history but is not applied.`}
            </span>
            <span className="block">hq checks it like any other save.</span>
          </ConfirmInline>
        </div>
      )}
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
    </section>
  )
}
