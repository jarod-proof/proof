import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { Link } from "@tanstack/react-router"
import { type FormEvent, type ReactNode, useId, useState } from "react"

import type { GoalView } from "../api/schemas"

/** A value with its unit: `41%`, and a space before any other unit (`14 tickets`). */
export function valueText(value: number, unit: string): string {
  return unit === "%" ? `${value}%` : `${value} ${unit}`
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export interface GoalCardProps {
  goal: GoalView
  /** The goal of the open spec (or the first active goal). */
  active: boolean
  /** The founder enters a value (a goal whose source is `founder`); omitted: no input. */
  onSetValue?(value: number): void
  /** Another write is on its way. */
  busy?: boolean
  error?: string | null
  /** The card's footer: the New spec button and form. */
  children?: ReactNode
}

/**
 * One goal, as the mock's card: name, metric line, progress, the current value (or "Not reported")
 * and the counts. Every text is a founder's own and rendered as text.
 */
export function GoalCard({
  goal,
  active,
  onSetValue,
  busy = false,
  error,
  children,
}: GoalCardProps) {
  const id = useId()
  const [text, setText] = useState("")
  const [problem, setProblem] = useState<string | null>(null)
  const { metric } = goal

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (busy || !onSetValue) return
    const value = text.trim() === "" ? Number.NaN : Number(text.trim())
    if (!Number.isFinite(value)) return setProblem("Enter a number.")
    setProblem(null)
    onSetValue(value)
    setText("")
  }

  return (
    <article
      aria-labelledby={`${id}-name`}
      className={`flex min-w-0 flex-col gap-2 rounded-card border p-3.5 ${
        active ? "border-input bg-accent" : "border-border bg-muted"
      }`}
    >
      <h3 id={`${id}-name`} className="m-0 text-sm font-medium text-foreground wrap-anywhere">
        {goal.name}
      </h3>
      <span className="text-xs text-soft wrap-anywhere">
        {`${metric.label}, ${valueText(metric.baseline, metric.unit)} to ${valueText(metric.target, metric.unit)}`}
      </span>
      {goal.progressPct === null ? null : (
        <progress
          max={100}
          value={goal.progressPct}
          aria-label={`Progress toward ${goal.name}`}
          className="h-1.5 w-full appearance-none overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-secondary [&::-webkit-progress-value]:bg-primary"
        />
      )}
      <span className="flex flex-wrap justify-between gap-x-3 font-mono text-[11px] text-faint">
        <span>
          {metric.current === null
            ? "Not reported"
            : `now ${valueText(metric.current, metric.unit)}`}
        </span>
        <span>
          {`${plural(goal.specs.length, "spec", "specs")} · ${plural(goal.items.linked, "item", "items")}`}
        </span>
      </span>
      {goal.specs.length === 0 ? null : (
        <ul aria-label={`Specs of ${goal.name}`} className="m-0 flex list-none flex-col p-0">
          {goal.specs.map((spec) => (
            <li key={spec.slug} className="min-w-0">
              <Link
                to="/intent/$specSlug"
                params={{ specSlug: spec.slug }}
                className="inline-flex min-h-touch min-w-0 items-center text-xs text-foreground wrap-anywhere hover:underline"
              >
                {spec.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {onSetValue && metric.source === "founder" ? (
        <form onSubmit={submit} noValidate className="flex min-w-0 flex-wrap items-end gap-2">
          <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1">
            <Label htmlFor={`${id}-value`} className="text-xs">
              Enter value
            </Label>
            <Input
              id={`${id}-value`}
              className="min-h-touch"
              inputMode="decimal"
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
          </div>
          <Button type="submit" variant="outline" className="min-h-touch px-4" disabled={busy}>
            Save value
          </Button>
        </form>
      ) : null}
      {problem || error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {problem ?? error}
        </p>
      ) : null}
      {children}
    </article>
  )
}
