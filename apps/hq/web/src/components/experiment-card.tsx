import { Button } from "@proof/ui/components/ui/button"
import { useId } from "react"

import { LIVE_EXPERIMENT_STATUSES } from "../../../src/tuning/constants"
import type { ExperimentView } from "../api/schemas"
import { ConfirmInline } from "./confirm-inline"

/** What a widening trial asks of a founder, in one sentence (the form and a proposal's Start show it). */
export const WIDENING_NOTE =
  "This widens what agents may do without you for the trial. It reverts on its own after the trial unless you keep it."

const CHIP_TONE = {
  ok: "text-success",
  attention: "text-solar",
  bad: "text-destructive",
} as const

const GUARDRAIL_STATE = {
  within: "holding",
  watch: "close to its limit",
  breached: "tripped",
  no_data: "no data yet",
} as const

/** hq's reasons for a decided experiment, in the words a founder reads. */
const DECISION_TEXT = {
  kept_auto: "Kept: no worse than before",
  kept_founder: "Kept by a founder",
  reverted_guardrail: "Reverted: a guardrail tripped",
  reverted_regressed: "Reverted: the measure got worse",
  reverted_expired: "Reverted: nobody kept the widening in time",
  reverted_founder: "Reverted by a founder",
  superseded: "Superseded by a founder's edit",
  revert_failed: "Revert failed: a founder has to act",
} as const

export const decisionText = (decision: NonNullable<ExperimentView["decision"]>): string =>
  DECISION_TEXT[decision]

const dayOf = (iso: string) => iso.slice(0, 10)

/**
 * One experiment: what it changes, what it expects, how far along it is, what it has measured and
 * what guards it. `onDecide` is a founder's Keep or Revert; without it the card only reads. Server
 * text (title, hypothesis, guardrail lines) is rendered as text.
 */
export function ExperimentCard({
  e,
  onDecide,
  pending = false,
}: {
  e: ExperimentView
  onDecide?(decision: "keep" | "revert"): void
  pending?: boolean
}) {
  const titleId = useId()
  const live = LIVE_EXPERIMENT_STATUSES.some((s) => s === e.status)
  const measured = e.progress.label !== "Not measured"
  return (
    <article
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-muted p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <h3
          id={titleId}
          className="m-0 min-w-0 text-sm font-semibold text-foreground wrap-anywhere"
        >
          {e.title}
        </h3>
        <span
          className={`rounded-full border border-border bg-background px-2 py-0.5 text-xs font-medium ${CHIP_TONE[e.tone]}`}
        >
          {e.label}
        </span>
      </div>
      <p className="m-0 font-mono text-xs text-soft wrap-anywhere">{e.changeText}</p>
      <p className="m-0 text-xs text-faint wrap-anywhere">{e.scopeText}</p>
      <p className="m-0 text-sm text-soft wrap-anywhere">{e.hypothesis}</p>
      {measured ? (
        <progress
          aria-label={`${e.title}: items measured`}
          className="h-2 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-background [&::-webkit-progress-value]:bg-primary"
          max={100}
          value={e.progress.pct}
        />
      ) : null}
      <p className="m-0 font-mono text-xs text-faint">{e.progress.label}</p>
      <p className="m-0 text-xs text-soft wrap-anywhere">
        <span className="font-medium text-foreground">So far:</span>{" "}
        {e.sofar === "" ? "not measured" : e.sofar}
      </p>
      <div className="flex flex-col gap-0.5 text-xs text-soft">
        <span className="font-medium text-foreground">Guardrail:</span>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {e.guardrails.map((g) => (
            <li key={g.id} className="wrap-anywhere">
              {`${g.text} (${GUARDRAIL_STATE[g.state]})`}
            </li>
          ))}
        </ul>
      </div>
      {e.decision !== null && !live ? (
        <p className="m-0 text-xs text-soft">{decisionText(e.decision)}</p>
      ) : null}
      {e.status === "revert_failed" ? (
        <p className="m-0 text-xs text-destructive">
          The revert needs you: hq could not put the old value back. Revert tries again, or edit the
          setting on the Runner screen.
        </p>
      ) : null}
      {e.status === "awaiting_founder" ? (
        <p className="m-0 text-xs text-solar">
          {e.widening && e.expiresAt
            ? `Reverts on ${dayOf(e.expiresAt)} unless you keep it`
            : "Waiting for a founder: keep it or revert it."}
        </p>
      ) : null}
      {onDecide && live ? (
        <div className="flex flex-wrap gap-2">
          {e.status === "awaiting_founder" ? (
            e.widening ? (
              <ConfirmInline
                label="Keep"
                confirmLabel="Keep the widening"
                pending={pending}
                describedBy={titleId}
                onConfirm={() => onDecide("keep")}
              >
                Keeping this widens what agents may do without you, and it stays that way.
              </ConfirmInline>
            ) : (
              <Button
                type="button"
                className="min-h-touch px-4"
                disabled={pending}
                aria-describedby={titleId}
                onClick={() => onDecide("keep")}
              >
                Keep
              </Button>
            )
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="min-h-touch border-input px-4"
            disabled={pending}
            aria-describedby={titleId}
            onClick={() => onDecide("revert")}
          >
            Revert
          </Button>
        </div>
      ) : null}
    </article>
  )
}
