import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { type ReactNode, useEffect, useId, useState } from "react"

import type { AutonomyPolicyView, PolicyConfigView, ViolationView } from "../api/schemas"
import { EnforcementLabel, type Enforcement } from "./enforcement-label"
import { ViolationList } from "./violation-list"

type Attempts = PolicyConfigView["attempts"]

const sameNumber = (text: string, value: number) =>
  text.trim() === "" ? Number.isNaN(value) : Number(text) === value

/**
 * One whole-number field. It keeps what was typed (an empty box, "2.5") so typing is never rewritten
 * under the cursor, reports a number (NaN for an empty box) and follows the value when its owner
 * changes it (Discard, a reload). It judges nothing: the screen's bounds and hq's validator do.
 */
function NumberField({
  label,
  unit,
  value,
  onChange,
  enforcement,
  violations,
  children,
}: {
  label: string
  unit?: string
  value: number
  onChange(next: number): void
  enforcement: Enforcement
  violations: readonly ViolationView[]
  children?: ReactNode
}) {
  const id = useId()
  const [text, setText] = useState(Number.isNaN(value) ? "" : String(value))
  useEffect(() => {
    setText((current) =>
      sameNumber(current, value) ? current : Number.isNaN(value) ? "" : String(value),
    )
  }, [value])
  const invalid = violations.length > 0
  return (
    <div data-field className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Label htmlFor={id} className="text-[13px] text-muted-foreground">
          {label}
        </Label>
        <span className="flex items-center gap-2">
          <Input
            id={id}
            type="number"
            inputMode="numeric"
            step={1}
            value={text}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${id}-why` : undefined}
            className="min-h-touch w-24 text-right font-mono"
            onChange={(event) => {
              setText(event.target.value)
              const typed = event.target.value.trim()
              onChange(typed === "" ? Number.NaN : Number(typed))
            }}
          />
          {unit ? <span className="text-xs text-faint">{unit}</span> : null}
        </span>
      </div>
      <EnforcementLabel value={enforcement} />
      {children}
      <ViolationList id={`${id}-why`} violations={violations} />
    </div>
  )
}

export interface BudgetFieldsProps {
  value: Attempts
  /** The saved attempts per item: the effective limit today, and what a lowering narrows. */
  savedPerItem: number
  onChange(next: Attempts): void
  enforcement: AutonomyPolicyView["enforcement"]
  violations: readonly ViolationView[]
}

/**
 * The four budgets of an attempt. Each says whether hq enforces it, from hq's own answer. Attempts
 * per item states its effective limit (a stored limit counts only up to it, plus a founder's
 * Retry grants) and warns when it is lowered: a lowered number narrows every stored limit at once.
 */
export function BudgetFields({
  value,
  savedPerItem,
  onChange,
  enforcement,
  violations,
}: BudgetFieldsProps) {
  const at = (path: string) => violations.filter((v) => v.path === path)
  const set = (key: keyof Attempts) => (next: number) => onChange({ ...value, [key]: next })
  const lowered = Number.isFinite(value.perItem) && value.perItem < savedPerItem
  const changed = Number.isFinite(value.perItem) && value.perItem !== savedPerItem
  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      <NumberField
        label="Attempts per item"
        value={value.perItem}
        onChange={set("perItem")}
        enforcement={enforcement.attemptsPerItem}
        violations={at("attempts.perItem")}
      >
        <p className="m-0 text-xs leading-normal text-soft">
          {changed
            ? `Effective limit: ${savedPerItem} attempts per item today, ${value.perItem} after you save.`
            : `Effective limit: ${savedPerItem} attempts per item.`}
        </p>
        <p className="m-0 text-xs leading-normal text-muted-foreground">
          An item&apos;s stored limit counts only up to this, plus one for each Retry a founder
          pressed.
        </p>
        {lowered ? (
          <p
            role="note"
            className="m-0 rounded-control border border-attention-border bg-attention-surface px-3 py-2 text-xs leading-normal text-solar"
          >
            {`Lowering attempts per item from ${savedPerItem} to ${value.perItem} narrows every stored limit at once, so an item may be stranded: one that has already used ${value.perItem} attempts can no longer start another, and it is not marked exhausted until it reaches its stored limit. Check Work before you save.`}
          </p>
        ) : null}
      </NumberField>
      <NumberField
        label="Attempts per day"
        value={value.perDay}
        onChange={set("perDay")}
        enforcement={enforcement.attemptsPerDay}
        violations={at("attempts.perDay")}
      />
      <NumberField
        label="Turn limit"
        value={value.turnLimit}
        onChange={set("turnLimit")}
        enforcement={enforcement.turnLimit}
        violations={at("attempts.turnLimit")}
      />
      <NumberField
        label="Timeout"
        unit="minutes"
        value={value.timeoutMinutes}
        onChange={set("timeoutMinutes")}
        enforcement={enforcement.timeoutMinutes}
        violations={at("attempts.timeoutMinutes")}
      />
      <p className="m-0 text-xs text-faint">Money per station is set by the plan gate, not here</p>
    </div>
  )
}

/** The headroom reserve: a percent of the Eve spend cap kept back. Counts against the cap, never a plan quota. */
export function ReserveField({
  value,
  onChange,
  enforcement,
  violations,
}: {
  value: number
  onChange(next: number): void
  enforcement: Enforcement
  violations: readonly ViolationView[]
}) {
  return (
    <NumberField
      label="Reserve"
      unit="%"
      value={value}
      onChange={onChange}
      enforcement={enforcement}
      violations={violations.filter((v) => v.path === "headroomReservePercent")}
    >
      <p className="m-0 text-xs leading-normal text-muted-foreground">
        A share of the daily cap kept back: counts against the Eve spend cap, not your Claude plan.
      </p>
    </NumberField>
  )
}
