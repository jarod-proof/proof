import { Button } from "@proof/ui/components/ui/button"
import { Label } from "@proof/ui/components/ui/label"
import { Textarea } from "@proof/ui/components/ui/textarea"
import { Link } from "@tanstack/react-router"
import { useId, useState } from "react"

import { RISK_TIER_LABELS } from "../../../src/intent/constants"
import type { SpecDetail } from "../api/schemas"
import { whenText } from "../lib/relative-time"
import { CheckList } from "./check-list"
import { ConfirmInline } from "./confirm-inline"
import { StepList } from "./step-list"

/** What the spec pane can write, and what is in flight. */
export interface IntentActions {
  onCreateItems(): void
  onRefine(instructions: string): void
  /** The key of the write on its way, or null; while it is not null nothing here is clickable. */
  pending: string | null
  error: string | null
}

/** hq stores 2 000 characters of instructions (INSTRUCTIONS_MAX). */
const INSTRUCTIONS_MAX = 2000

const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`

const HEADING = "m-0 text-xs font-semibold tracking-wide text-soft uppercase"

/** What happens to a refinement request, by how hq picks requests up. */
const PICKUP_TEXT = {
  ask: "Nothing picks it up until you start the agent.",
  dispatch: "The agent picks it up on its next run.",
} as const

/**
 * One spec, whole. Every field is a founder's or an agent's text: it is shown in full (never cut,
 * clamped or previewed, because a founder decides on all of it) and rendered as text only.
 */
export function SpecPane({
  spec,
  actions,
  pickup = "ask",
}: {
  spec: SpecDetail
  actions: IntentActions
  pickup?: "dispatch" | "ask"
}) {
  const id = useId()
  const [instructions, setInstructions] = useState("")
  const busy = actions.pending !== null
  const fields = spec.fields
  const who = spec.refinedByAgent ? "you, refined by an agent" : "you"
  const unlinked = spec.steps.filter((step) => step.item === null).length
  const refinement = spec.refinement

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-mono text-[11px] text-faint wrap-anywhere">
            {`Goal: ${spec.goal.name}`}
          </span>
          <h2 id={`${id}-title`} className="m-0 text-base font-semibold wrap-anywhere">
            {`Spec: ${spec.title}`}
          </h2>
        </div>
        {spec.readable ? (
          <span className="text-xs font-medium text-primary">{`Drafted by ${who}`}</span>
        ) : null}
      </div>

      {!spec.readable || fields === null ? (
        <p className="m-0 text-sm text-soft">This spec cannot be read</p>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <h3 className={HEADING}>Outcome</h3>
            <p className="m-0 text-sm leading-relaxed whitespace-pre-wrap text-foreground wrap-anywhere">
              {fields.outcome}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <h3 className={HEADING}>Acceptance checks</h3>
            <CheckList checks={fields.checks} />
          </div>

          <div className="flex flex-wrap gap-4">
            <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1">
              <h3 className={HEADING}>Risk tier</h3>
              <span className="text-sm font-medium text-foreground">
                {RISK_TIER_LABELS[fields.riskTier]}
              </span>
              <span className="text-sm text-soft wrap-anywhere">{fields.riskNote}</span>
              <p className="m-0 text-xs text-faint">
                The merge gate follows the paths a pull request changes; see{" "}
                <Link
                  to="/runner"
                  className="relative inline min-h-touch text-primary after:absolute after:inset-x-0 after:-inset-y-3.5 after:content-[''] hover:underline"
                >
                  Runner and policy
                </Link>
                .
              </p>
            </div>
            <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1">
              <h3 className={HEADING}>Out of scope</h3>
              {fields.outOfScope.length === 0 ? (
                <span className="text-sm text-soft">Nothing listed</span>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-sm text-soft">
                  {fields.outOfScope.map((line, index) => (
                    <li key={`${index}-${line}`} className="wrap-anywhere">
                      {line}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h3 className="m-0 text-sm font-semibold">Proposed breakdown</h3>
              <span className="text-xs text-faint">
                {spec.itemsCreated === 0
                  ? `Drafted by ${who}, nothing created yet`
                  : `${spec.itemsCreated} of ${spec.itemsPlanned} items created`}
              </span>
            </div>
            <StepList steps={spec.steps} />
            {spec.removedLinks.length === 0 ? null : (
              <p className="m-0 text-xs text-soft wrap-anywhere">
                {`No longer in the spec: ${spec.removedLinks.map((l) => l.displayId).join(", ")}`}
              </p>
            )}

            <div className="flex flex-wrap items-start gap-2 pt-1">
              {unlinked === 0 ? (
                <Button type="button" className="min-h-touch px-4" disabled>
                  All items created
                </Button>
              ) : (
                <ConfirmInline
                  label={`Create ${items(unlinked)}`}
                  confirmLabel={`Yes, create ${items(unlinked)}`}
                  pending={busy}
                  onConfirm={actions.onCreateItems}
                >
                  This click starts nothing: it makes {items(unlinked)} that wait in Triage, as
                  ordinary manual items. No agent run, label or comment follows from it.
                </ConfirmInline>
              )}
              {refinement?.status === "requested" ? (
                <Button type="button" variant="outline" className="min-h-touch px-4" disabled>
                  Ask the agent to refine
                </Button>
              ) : (
                <ConfirmInline
                  label="Ask the agent to refine"
                  confirmLabel="Send request"
                  pending={busy}
                  onConfirm={() => actions.onRefine(instructions.trim())}
                >
                  <span className="flex flex-col gap-1.5">
                    <span>
                      This sends one request. The agent drafts a proposal for you to decide in
                      Approvals; nothing changes until you approve it.
                    </span>
                    <Label htmlFor={`${id}-instructions`} className="text-xs">
                      What should the agent change?
                    </Label>
                    <Textarea
                      id={`${id}-instructions`}
                      className="min-h-touch"
                      maxLength={INSTRUCTIONS_MAX}
                      value={instructions}
                      disabled={busy}
                      onChange={(event) => setInstructions(event.target.value)}
                    />
                  </span>
                </ConfirmInline>
              )}
            </div>

            {refinement?.status === "requested" ? (
              <p className="m-0 text-xs text-soft wrap-anywhere">
                {`Waiting for the agent. ${PICKUP_TEXT[pickup]} Requested ${whenText(refinement.requestedAt, null)}.`}
              </p>
            ) : null}
            {refinement?.status === "drafted" ? (
              <Link
                to="/approvals"
                className="inline-flex min-h-touch w-fit items-center text-sm text-primary hover:underline"
              >
                Drafted: review it in Approvals
              </Link>
            ) : null}
            {actions.error ? (
              <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
                {actions.error}
              </p>
            ) : null}
          </div>
        </>
      )}
    </section>
  )
}
