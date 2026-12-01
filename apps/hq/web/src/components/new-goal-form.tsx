import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { type FormEvent, useId, useState } from "react"

import type { GoalMetricInput } from "../api/client"
import { BUSY_MESSAGE } from "../lib/use-one-write"

export interface CreateGoalInput {
  name: string
  metric: GoalMetricInput
}

/** The select's look, from the Input's (a native select keeps the keyboard and phone pickers). */
export const SELECT_CLASS =
  "min-h-touch w-full min-w-0 rounded-lg border-[1.5px] border-input bg-background px-3 py-1 text-base text-foreground md:text-sm"

const SOURCES = [
  { value: "founder", label: "You enter it" },
  { value: "items_done", label: "Linked items done" },
] as const

/** A number as typed: blank or text is not one. */
const numberOf = (text: string) => (text.trim() === "" ? Number.NaN : Number(text.trim()))

export function NewGoalForm({
  creating,
  blocked,
  error,
  onCreate,
  onCancel,
}: {
  creating: boolean
  /** Another write is on its way: this one waits (one write at a time). */
  blocked: boolean
  error: string | null
  onCreate(input: CreateGoalInput): void
  onCancel(): void
}) {
  const id = useId()
  const [name, setName] = useState("")
  const [label, setLabel] = useState("")
  const [source, setSource] = useState<(typeof SOURCES)[number]["value"]>("founder")
  const [unit, setUnit] = useState("")
  const [baseline, setBaseline] = useState("")
  const [target, setTarget] = useState("")
  const [problem, setProblem] = useState<string | null>(null)
  const disabled = creating || blocked

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (disabled) return
    const cleanName = name.trim()
    const cleanLabel = label.trim()
    if (cleanName === "") return setProblem("Give the goal a name.")
    if (cleanLabel === "") return setProblem("Give the metric a label.")
    if (source === "items_done") {
      setProblem(null)
      return onCreate({ name: cleanName, metric: { source: "items_done", label: cleanLabel } })
    }
    const cleanUnit = unit.trim()
    if (cleanUnit === "") return setProblem("Give the unit, for example %, tickets or emails.")
    const from = numberOf(baseline)
    const to = numberOf(target)
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      return setProblem("Baseline and target must be numbers.")
    }
    if (from === to) return setProblem("Baseline and target must differ.")
    setProblem(null)
    onCreate({
      name: cleanName,
      metric: { source: "founder", label: cleanLabel, unit: cleanUnit, baseline: from, target: to },
    })
  }

  return (
    <form
      aria-label="New goal"
      onSubmit={submit}
      noValidate
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-muted p-3.5"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input
          id={`${id}-name`}
          className="min-h-touch"
          maxLength={120}
          value={name}
          disabled={disabled}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-label`}>Metric label</Label>
        <Input
          id={`${id}-label`}
          className="min-h-touch"
          maxLength={120}
          value={label}
          disabled={disabled}
          onChange={(event) => setLabel(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-source`}>Source</Label>
        <select
          id={`${id}-source`}
          className={SELECT_CLASS}
          value={source}
          disabled={disabled}
          onChange={(event) => setSource(event.target.value as typeof source)}
        >
          {SOURCES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      {source === "founder" ? (
        <div className="flex flex-wrap gap-3">
          <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1.5">
            <Label htmlFor={`${id}-unit`}>Unit</Label>
            <Input
              id={`${id}-unit`}
              className="min-h-touch"
              maxLength={20}
              value={unit}
              disabled={disabled}
              onChange={(event) => setUnit(event.target.value)}
            />
          </div>
          <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1.5">
            <Label htmlFor={`${id}-baseline`}>Baseline</Label>
            <Input
              id={`${id}-baseline`}
              className="min-h-touch"
              inputMode="decimal"
              value={baseline}
              disabled={disabled}
              onChange={(event) => setBaseline(event.target.value)}
            />
          </div>
          <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1.5">
            <Label htmlFor={`${id}-target`}>Target</Label>
            <Input
              id={`${id}-target`}
              className="min-h-touch"
              inputMode="decimal"
              value={target}
              disabled={disabled}
              onChange={(event) => setTarget(event.target.value)}
            />
          </div>
        </div>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">
          Progress is the share of the goal's linked items that are done.
        </p>
      )}
      {problem || error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {problem ?? error}
        </p>
      ) : null}
      {blocked ? (
        <output className="block text-xs text-muted-foreground wrap-anywhere">
          {BUSY_MESSAGE}
        </output>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-touch px-4" disabled={disabled}>
          Create goal
        </Button>
        <Button type="button" variant="outline" className="min-h-touch px-4" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
