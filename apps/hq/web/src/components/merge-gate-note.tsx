import type { MergeVerdictView } from "../api/schemas"

const TIER_LABEL: Record<MergeVerdictView["tier"], string> = {
  tier1: "Tier 1 · Irreversible",
  tier2: "Tier 2 · Core journeys",
  tier3: "Tier 3 · Everything else",
}

/**
 * What hq's `get_merge_verdict` says about this pull request, as text: who merges it, hq's reasons
 * (a sentence or ids; both are plain text), the tier, and that a founder decides. hq builds the
 * verdict from agent-written rows, so it never says a policy merges (and nothing here merges: the
 * founder merges on GitHub). A verdict that did name policy is shown as a plain fact and is never
 * repeated as a promise.
 */
export function MergeGateNote({ verdict }: { verdict: MergeVerdictView }) {
  const reasons = verdict.reasons.join("; ")
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-1 rounded-control border border-border bg-muted p-2.5">
      <legend className="sr-only">Merge gate</legend>
      {verdict.requires === "founder" ? (
        <p className="m-0 text-xs leading-normal font-medium text-foreground wrap-anywhere">
          {reasons === "" ? "A founder merges this." : `A founder merges this: ${reasons}`}
        </p>
      ) : (
        <>
          <p className="m-0 text-xs leading-normal font-medium text-foreground wrap-anywhere">
            hq's merge verdict names policy, not a founder. This app merges nothing: a founder
            merges on GitHub.
          </p>
          {reasons === "" ? null : (
            <p className="m-0 text-xs leading-normal text-soft wrap-anywhere">{`hq's reasons: ${reasons}`}</p>
          )}
        </>
      )}
      <p className="m-0 font-mono text-[11px] text-muted-foreground">{TIER_LABEL[verdict.tier]}</p>
      <p className="m-0 text-xs text-soft">Founder decides.</p>
      {verdict.autoMergeEnabled ? null : (
        <p className="m-0 text-xs text-soft">
          Auto-merge by policy is off: hq merges nothing on its own.
        </p>
      )}
      {verdict.pathsKnown ? null : (
        <p className="m-0 text-xs text-soft">
          The changed files are not fully known; hq treats such a pull request as Tier 1.
        </p>
      )}
    </fieldset>
  )
}
