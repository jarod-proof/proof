import { Button } from "@proof/ui/components/ui/button"
import { useId } from "react"

import { LEVELS, type Level } from "../../../src/policy/constants"
import { LEVEL_LABELS } from "../lib/policy-draft"

export interface LevelButtonsProps {
  /** The row's name, for the group's accessible name ("Level for Sentry error"). */
  name: string
  value: Level
  /** Called with the level pressed, once per press of a level that is not already the value. */
  onChange(level: Level): void
  /** A level with reasons is disabled, and the reasons say why (each distinct one is said once for the row). */
  blockers: Partial<Record<Level, readonly string[]>>
}

/**
 * Observe, Open PR and Auto-merge for one row. A blocked level cannot be pressed: the screen can
 * narrow a policy and never offer a level the founders have not decided (hq refuses the same at the
 * save). The reasons are said once per row, in words, and each blocked button points at them.
 */
export function LevelButtons({ name, value, onChange, blockers }: LevelButtonsProps) {
  const why = useId()
  const reasons = [...new Set(Object.values(blockers).flat())]
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <fieldset className="m-0 flex min-w-0 gap-1 border-0 p-0">
        <legend className="sr-only">Level for {name}</legend>
        {LEVELS.map((level) => {
          const blocked = blockers[level] !== undefined
          return (
            <Button
              key={level}
              type="button"
              variant={value === level ? "default" : "outline"}
              aria-pressed={value === level}
              aria-describedby={blocked ? why : undefined}
              disabled={blocked}
              data-level={level}
              className="min-h-touch min-w-0 flex-1 px-1.5 text-xs"
              onClick={() => {
                if (level !== value) onChange(level)
              }}
            >
              {LEVEL_LABELS[level]}
            </Button>
          )
        })}
      </fieldset>
      {reasons.length > 0 ? (
        <div id={why} className="flex flex-col gap-0.5">
          {reasons.map((reason) => (
            <p key={reason} className="m-0 text-xs text-faint">
              {reason}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  )
}
