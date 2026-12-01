import { Button } from "@proof/ui/components/ui/button"
import { type ReactNode, useEffect, useRef, useState } from "react"

import type { GoalView, SpecDetail } from "../api/schemas"
import { GoalCard } from "../components/goal-card"
import { type CreateGoalInput, NewGoalForm } from "../components/new-goal-form"
import { type CreateSpecInput, NewSpecForm } from "../components/new-spec-form"
import { PageHeader } from "../components/page-header"
import { Section } from "../components/section"
import { SpecPane, type IntentActions } from "../components/spec-pane"
import { EmptyState } from "../components/states"

export type { IntentActions }

export interface IntentPageProps {
  /** hq's goals exactly as it answered. */
  goals: GoalView[]
  /** The open spec; null: none is open (see `specNotice`). */
  spec: SpecDetail | null
  actions: IntentActions
  onCreateGoal(input: CreateGoalInput): void
  onCreateSpec(goalId: string, input: CreateSpecInput): void
  onSetValue(goalId: string, value: number): void
  /** A goal or a spec is being created. */
  creating: boolean
  createError: string | null
  /** hq's way of picking up refinement requests (`PICKUP_MODE`). */
  pickup: "dispatch" | "ask"
  /** What the last write did, in one line. */
  notice?: string | null
  /** Shown instead of the spec pane while there is no spec (loading, error, not found). */
  specNotice?: ReactNode
  /** The error of the last value entered. */
  valueError?: string | null
}

type Open = { kind: "goal" } | { kind: "spec"; goalId: string } | null

/**
 * The Intent screen: goals on one side, the open spec whole on the other (the mock's layout; the
 * columns wrap on a phone). Nothing here is counted or derived again: it shows what hq answered.
 */
export function IntentPage({
  goals,
  spec,
  actions,
  onCreateGoal,
  onCreateSpec,
  onSetValue,
  creating,
  createError,
  pickup,
  notice = null,
  specNotice = null,
  valueError = null,
}: IntentPageProps) {
  const [open, setOpen] = useState<Open>(null)
  // The form closes when its own write finished without an error.
  const submitted = useRef(false)
  const wasCreating = useRef(false)
  useEffect(() => {
    if (wasCreating.current && !creating && submitted.current && createError === null) {
      submitted.current = false
      setOpen(null)
    }
    wasCreating.current = creating
  }, [creating, createError])

  const blocked = actions.pending !== null && !creating
  const activeId = spec?.goal.id ?? goals.find((g) => g.state === "active")?.id
  const defaultRepo = spec?.repo ?? ""

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader
        title="Intent"
        subtitle="what you want built, in your words, and how it will be checked"
        actions={
          <Button
            type="button"
            className="min-h-touch px-4"
            disabled={open?.kind === "goal"}
            onClick={() => setOpen({ kind: "goal" })}
          >
            New goal
          </Button>
        }
      />
      {open?.kind === "goal" ? (
        <NewGoalForm
          creating={creating}
          blocked={blocked}
          error={createError}
          onCancel={() => setOpen(null)}
          onCreate={(input) => {
            submitted.current = true
            onCreateGoal(input)
          }}
        />
      ) : null}
      {notice ? <output className="block text-sm text-soft wrap-anywhere">{notice}</output> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="flex min-w-0 grow basis-[300px] flex-col gap-3">
          {goals.length === 0 ? (
            <EmptyState
              title="No goals yet"
              description="A goal says what you want built and how its progress is measured."
            />
          ) : (
            <Section id="goals" title="Goals">
              <div className="flex flex-col gap-2.5">
                {goals.map((goal) => (
                  <GoalCard
                    key={goal.id}
                    goal={goal}
                    active={goal.id === activeId}
                    busy={actions.pending !== null}
                    onSetValue={(value) => onSetValue(goal.id, value)}
                  >
                    {open?.kind === "spec" && open.goalId === goal.id ? (
                      <NewSpecForm
                        goalName={goal.name}
                        defaultRepo={defaultRepo}
                        creating={creating}
                        blocked={blocked}
                        error={createError}
                        onCancel={() => setOpen(null)}
                        onCreate={(input) => {
                          submitted.current = true
                          onCreateSpec(goal.id, input)
                        }}
                      />
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-touch w-fit px-4"
                        onClick={() => setOpen({ kind: "spec", goalId: goal.id })}
                      >
                        New spec
                      </Button>
                    )}
                  </GoalCard>
                ))}
              </div>
              {valueError ? (
                <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
                  {valueError}
                </p>
              ) : null}
            </Section>
          )}
        </div>

        <div className="min-w-0 grow-[2] basis-[520px]">
          {spec ? (
            <SpecPane key={spec.id} spec={spec} actions={actions} pickup={pickup} />
          ) : goals.length === 0 ? null : (
            (specNotice ?? <EmptyState title="Select a spec, or add one to a goal." />)
          )}
        </div>
      </div>
    </div>
  )
}
