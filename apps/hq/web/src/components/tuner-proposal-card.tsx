import { Button } from "@proof/ui/components/ui/button"
import { useId, useRef, useState } from "react"

import type { LadderEntryView, ReplayReport, TunerProposalView } from "../api/schemas"
import { isWidening } from "../../../src/policy/widening"
import { WAITING_FOR_DECISION } from "../lib/policy-draft"
import { writeMessage } from "../lib/use-one-write"
import { ConfirmInline } from "./confirm-inline"
import { WIDENING_NOTE } from "./experiment-card"
import { ReplayPanel } from "./replay-panel"

const show = (v: unknown): string =>
  v === undefined ? "none" : typeof v === "string" ? v : (JSON.stringify(v) ?? "none")

type Replay =
  | { state: "idle" }
  | { state: "running" }
  | { state: "done"; report: ReplayReport }
  | { state: "failed"; message: string }

/**
 * One proposal from the tuner agent: the evidence, the risk and the change, a dry run on past
 * incidents, and the founder's choices. An experiment can start once it was replayed; a promotion
 * can be approved at once. Anything that widens asks twice. All proposal text is text.
 */
export function TunerProposalCard({
  p,
  ladder,
  pending = false,
  onReplay,
  onStart,
  onPromote,
  onDecline,
}: {
  p: TunerProposalView
  /** The ladder row of the class a promotion is about. */
  ladder?: LadderEntryView
  /** A write is on its way: nothing here can be pressed. */
  pending?: boolean
  onReplay(): Promise<ReplayReport>
  onStart(): void
  onPromote(): void
  onDecline(): void
}) {
  const titleId = useId()
  const [replay, setReplay] = useState<Replay>({ state: "idle" })
  const replaying = useRef(false)
  const widens = isWidening(
    p.changes.map((c) => ({ path: c.path, before: c.before, after: c.after })),
  )
  const blockedBy = p.kind === "promotion" ? (ladder?.blockedBy ?? null) : null

  const runReplay = () => {
    if (replaying.current) return
    replaying.current = true
    setReplay({ state: "running" })
    onReplay().then(
      (report) => {
        replaying.current = false
        setReplay({ state: "done", report })
      },
      (error: unknown) => {
        replaying.current = false
        setReplay({ state: "failed", message: writeMessage(error) })
      },
    )
  }

  return (
    <article
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-muted p-3.5"
    >
      <h3 id={titleId} className="m-0 text-sm font-semibold text-foreground wrap-anywhere">
        {p.title}
      </h3>
      <p className="m-0 text-xs text-soft wrap-anywhere">
        <span className="font-medium text-foreground">Evidence:</span> {p.evidence}
      </p>
      <p className="m-0 text-xs text-soft wrap-anywhere">
        <span className="font-medium text-foreground">Risk:</span> {p.risk}
      </p>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono text-xs text-soft">
        {p.changes.map((c) => (
          <li key={c.path} className="wrap-anywhere">
            {`${c.path}: ${show(c.before)} -> ${show(c.after)}`}
          </li>
        ))}
      </ul>
      {p.kind === "promotion" && ladder && !ladder.enforced ? (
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
      {replay.state === "failed" ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {replay.message}
        </p>
      ) : null}
      {replay.state === "done" ? <ReplayPanel report={replay.report} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-touch border-input px-4"
          aria-describedby={titleId}
          disabled={pending || replay.state === "running"}
          onClick={runReplay}
        >
          Replay on past incidents
        </Button>
        {p.kind === "experiment" && replay.state === "done" ? (
          replay.report.blocked ? (
            // The replay says hq would refuse this change: there is nothing to start.
            <Button type="button" className="min-h-touch px-4" disabled>
              Start experiment
            </Button>
          ) : widens ? (
            <ConfirmInline
              label="Start experiment"
              confirmLabel="Start the widening trial"
              pending={pending}
              describedBy={titleId}
              onConfirm={onStart}
            >
              {WIDENING_NOTE}
            </ConfirmInline>
          ) : (
            <Button
              type="button"
              className="min-h-touch px-4"
              aria-describedby={titleId}
              disabled={pending}
              onClick={onStart}
            >
              Start experiment
            </Button>
          )
        ) : null}
        {p.kind === "promotion" ? (
          blockedBy !== null ? (
            <Button type="button" className="min-h-touch px-4" disabled>
              Approve promotion
            </Button>
          ) : (
            <ConfirmInline
              label="Approve promotion"
              confirmLabel="Promote"
              pending={pending}
              describedBy={titleId}
              onConfirm={onPromote}
            >
              This widens what agents may do without you. It stays until you or the ladder lowers
              it.
            </ConfirmInline>
          )
        ) : null}
        <Button
          type="button"
          variant="outline"
          className="min-h-touch border-input px-4"
          aria-describedby={titleId}
          disabled={pending}
          onClick={onDecline}
        >
          Decline
        </Button>
      </div>
    </article>
  )
}
