import type { DesignDetail } from "../api/schemas"
import type { Load } from "../pages/approvals-page"
import { DesignReviewCard } from "./design-review-card"
import { EmptyState, ErrorBlock, LoadingBlock } from "./states"

/**
 * The designs that wait for the founder, on Approvals: `designs` is already only those (the
 * container filters with `waitsForFounder`, hq's own rule), so the count here is the badge's
 * contribution. Its own loading and error states: a failed design read leaves the proposals and
 * the pipeline above it alone. No card accepts anything: a version is accepted on the design page.
 */
export function DesignReviewSection({ load }: { load: Load<DesignDetail[]> }) {
  const designs = load.status === "ready" ? load.items : []
  return (
    <section aria-labelledby="design-reviews" className="flex min-w-0 flex-col gap-3">
      <h2
        id="design-reviews"
        className="m-0 flex items-center gap-2 text-base font-semibold text-solar"
      >
        Design reviews
        {designs.length > 0 ? (
          <span className="rounded-md bg-solar px-1.5 py-px font-mono text-[11px] font-medium text-primary-foreground">
            {designs.length}
          </span>
        ) : null}
      </h2>
      {load.status === "loading" ? <LoadingBlock label="the design reviews" /> : null}
      {load.status === "error" ? <ErrorBlock error={load.error} onRetry={load.onRetry} /> : null}
      {load.status === "ready" && designs.length === 0 ? (
        <EmptyState
          title="No design waits for you"
          description="A design in review, or an agent question about one, shows up here."
        />
      ) : null}
      {load.status === "ready" && designs.length > 0 ? (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-3 p-0">
          {designs.map((design) => (
            <li key={design.id} className="flex min-w-0 flex-col">
              <DesignReviewCard design={design} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
