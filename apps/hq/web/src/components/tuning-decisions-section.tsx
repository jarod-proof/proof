import { Button } from "@proof/ui/components/ui/button"
import { useId } from "react"

import type { HqError } from "../api/errors"
import type { ExperimentView, LadderEntryView, TunerProposalView } from "../api/schemas"
import { WAITING_FOR_DECISION } from "../lib/policy-draft"
import { ConfirmInline } from "./confirm-inline"
import { SOURCE_LABELS } from "./source-table"
import { EmptyState, ErrorBlock, LoadingBlock } from "./states"

const BUTTON = "min-h-touch max-w-full px-4 text-sm font-bold"
const PRIMARY = "border-2 border-solar bg-solar text-primary-foreground hover:bg-solar/85"

export interface TuningDecisionsProps {
  /** Only those that wait for a founder: awaiting_founder and revert_failed. */
  experiments: ExperimentView[]
  /** Only pending promotions. */
  proposals: TunerProposalView[]
  onKeep(experimentId: string): void
  onRevert(experimentId: string): void
  onApprove(proposalId: string): void
  onDecline(proposalId: string): void
  /** The ladder rows, to hold a promotion the ladder blocks and to say when levels are only recorded. */
  ladder?: LadderEntryView[]
  /** The id of the card whose write is on its way, or null. While set nothing can be clicked. */
  pending: string | null
  /** hq's answer to each refused write, by card id. */
  errors?: Record<string, string>
  /** The line the last successful write returned. */
  notice?: string | null
  /** The section's own read: loading or failed. Absent means ready. */
  load?:
    | { status: "loading" }
    | { status: "error"; error: HqError; onRetry(): void }
    | { status: "ready" }
}

function ExperimentDecision({ e, props }: { e: ExperimentView; props: TuningDecisionsProps }) {
  const titleId = useId()
  const failed = e.status === "revert_failed"
  const locked = props.pending !== null
  const error = props.errors?.[e.id]
  // The sweep also parks trials that do not widen, that were not measured or that tripped: only a
  // widening whose guardrails all held earns the sentence.
  const held = e.widening && e.guardrails.every((g) => g.state === "within" || g.state === "watch")
  return (
    <article
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-attention-border bg-attention-surface p-3.5"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3
          id={titleId}
          className="m-0 text-sm leading-snug font-medium text-foreground wrap-anywhere"
        >
          {e.title} · keep or revert
        </h3>
        <p className="m-0 text-xs leading-snug text-muted-foreground wrap-anywhere">
          {failed
            ? "The automatic revert did not apply and needs you. The change is still live."
            : held
              ? "Trial finished, guardrails held, this widens what agents may do without you"
              : "Waiting for a founder: keep it or revert it."}
        </p>
        <p className="m-0 font-mono text-[11px] text-faint wrap-anywhere">{e.changeText}</p>
        {e.expiresAt ? (
          <p className="m-0 text-xs text-muted-foreground">
            Reverts on {e.expiresAt.slice(0, 10)} unless you keep it
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {failed ? null : e.widening ? (
          <ConfirmInline
            label="Keep"
            confirmLabel="Keep the widening"
            pending={locked}
            describedBy={titleId}
            onConfirm={() => props.onKeep(e.id)}
          >
            Keeping this widens what agents may do without you, and it stays that way.
          </ConfirmInline>
        ) : (
          <Button
            type="button"
            className={`${BUTTON} ${PRIMARY}`}
            disabled={locked}
            aria-describedby={titleId}
            onClick={() => props.onKeep(e.id)}
          >
            Keep
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          className={`${BUTTON} border-input`}
          disabled={locked}
          aria-describedby={titleId}
          onClick={() => props.onRevert(e.id)}
        >
          Revert
        </Button>
      </div>
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
    </article>
  )
}

function classLabel(p: TunerProposalView): string {
  const path = p.changes[0]?.path ?? ""
  const cls = path.startsWith("autonomy.") ? path.slice("autonomy.".length) : path
  return (SOURCE_LABELS as Record<string, string>)[cls] ?? cls
}

function PromotionDecision({ p, props }: { p: TunerProposalView; props: TuningDecisionsProps }) {
  const titleId = useId()
  const locked = props.pending !== null
  const error = props.errors?.[p.id]
  const cls = p.changes[0]?.path.split(".")[1]
  const ladder = props.ladder?.find((l) => l.cls === cls)
  const blockedBy = ladder?.blockedBy ?? null
  return (
    <article
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-attention-border bg-attention-surface p-3.5"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3
          id={titleId}
          className="m-0 text-sm leading-snug font-medium text-foreground wrap-anywhere"
        >
          {classLabel(p)} · earned autonomy
        </h3>
        <p className="m-0 text-xs leading-snug text-muted-foreground wrap-anywhere">{p.title}</p>
        <p className="m-0 text-xs leading-snug text-muted-foreground wrap-anywhere">{p.evidence}</p>
        {ladder && !ladder.enforced ? (
          <p className="m-0 text-xs text-muted-foreground">
            Recorded: applies when the founders decide autonomous starts
          </p>
        ) : null}
        {blockedBy === "founder_decision" ? (
          <p className="m-0 text-xs text-solar">{WAITING_FOR_DECISION}</p>
        ) : null}
        {blockedBy === "readiness" ? (
          <p className="m-0 text-xs text-solar">Waiting for the repo's readiness checks</p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {blockedBy !== null ? (
          <Button type="button" className={`${BUTTON} ${PRIMARY}`} disabled>
            Approve promotion
          </Button>
        ) : (
          <ConfirmInline
            label="Approve promotion"
            confirmLabel="Promote"
            pending={locked}
            describedBy={titleId}
            onConfirm={() => props.onApprove(p.id)}
          >
            This widens what agents may do without you. It stays until you or the ladder lowers it.
          </ConfirmInline>
        )}
        <Button
          type="button"
          variant="outline"
          className={`${BUTTON} border-input`}
          disabled={locked}
          aria-describedby={titleId}
          onClick={() => props.onDecline(p.id)}
        >
          Decline
        </Button>
      </div>
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
    </article>
  )
}

/**
 * What Tuning waits on a founder for, on Approvals: a finished trial to keep or revert, a revert
 * that failed, an earned promotion to approve. Its count is the badge's contribution. Own loading
 * and error states, so a failed Tuning read leaves the sections above it alone. Decisions are
 * hq's: every control calls up once and the card leaves when the screen reads again. Titles and
 * evidence are outside text and render as text nodes only.
 */
export function TuningDecisionsSection(props: TuningDecisionsProps) {
  const { experiments, proposals, load, notice } = props
  const ready = load === undefined || load.status === "ready"
  const count = ready ? experiments.length + proposals.length : 0
  return (
    <section aria-labelledby="tuning" className="flex min-w-0 flex-col gap-3">
      <h2 id="tuning" className="m-0 flex items-center gap-2 text-base font-semibold text-solar">
        Tuning decisions
        {count > 0 ? (
          <span className="rounded-md bg-solar px-1.5 py-px font-mono text-[11px] font-medium text-primary-foreground">
            {count}
          </span>
        ) : null}
      </h2>
      {notice ? (
        <output
          aria-label="Last action"
          className="block rounded-card border border-border bg-card p-3 text-sm text-soft wrap-anywhere"
        >
          {notice}
        </output>
      ) : null}
      {load?.status === "loading" ? <LoadingBlock label="the tuning decisions" /> : null}
      {load?.status === "error" ? <ErrorBlock error={load.error} onRetry={load.onRetry} /> : null}
      {ready && count === 0 ? (
        <EmptyState
          title="Nothing from Tuning waits for you"
          description="A finished trial that widens autonomy and an earned promotion show up here."
        />
      ) : null}
      {ready && count > 0 ? (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-3 p-0">
          {experiments.map((e) => (
            <li key={e.id} className="flex min-w-0 flex-col">
              <ExperimentDecision e={e} props={props} />
            </li>
          ))}
          {proposals.map((p) => (
            <li key={p.id} className="flex min-w-0 flex-col">
              <PromotionDecision p={p} props={props} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
