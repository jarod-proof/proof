import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { type ReactNode, useId, useState } from "react"

import { MAX_NOTE_CHARS } from "../../../src/policy/constants"

export interface PolicyBarProps {
  /** The save is on its way: nothing here can be pressed. */
  saving: boolean
  /** No problem is known, hq is not checking and the draft's base is current. */
  canSave: boolean
  /** hq is still looking at the latest edit. */
  checking: boolean
  /** How many fields hq (or the screen's own bounds) will not accept. */
  problems: number
  /** hq's refusal of the last save, in its own words (plain text). */
  error: string | null
  /** The last save met a policy that changed since the draft began. */
  conflict: boolean
  /** Called once per click on Save changes, with the trimmed note (none when empty). */
  onSave(note?: string): void
  onDiscard(): void
  /** Drops the draft and reads the saved policy again. */
  onReload(): void
  /** Anything the screen lists above the buttons (the problems no section owns). */
  children?: ReactNode
}

/**
 * Save changes and Discard, sticky while there is something to save. Save is off while hq is
 * checking the edit, while a problem stands and after a conflict (a draft whose base is stale would
 * be refused again). The one write lock is its owner's, not this component's.
 */
export function PolicyBar({
  saving,
  canSave,
  checking,
  problems,
  error,
  conflict,
  onSave,
  onDiscard,
  onReload,
  children,
}: PolicyBarProps) {
  const id = useId()
  const [note, setNote] = useState("")
  const trimmed = note.trim()
  return (
    <div className="sticky bottom-0 z-10 flex min-w-0 flex-col gap-2 rounded-card border border-border bg-card p-3">
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
      {children}
      {checking ? (
        <p className="m-0 text-xs text-faint">Checking with hq</p>
      ) : problems > 0 ? (
        <p className="m-0 text-xs text-destructive">
          {problems === 1
            ? "1 problem to fix before saving"
            : `${problems} problems to fix before saving`}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor={`${id}-note`} className="text-xs text-muted-foreground">
          Note for the change log (optional)
        </Label>
        <Input
          id={`${id}-note`}
          className="min-h-touch"
          maxLength={MAX_NOTE_CHARS}
          value={note}
          disabled={saving}
          onChange={(event) => setNote(event.target.value)}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className="min-h-touch px-4"
          disabled={!canSave || saving}
          onClick={() => onSave(trimmed === "" ? undefined : trimmed)}
        >
          {saving ? "Saving" : "Save changes"}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-touch px-4"
          disabled={saving}
          onClick={onDiscard}
        >
          Discard
        </Button>
        {conflict ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-touch px-4"
            disabled={saving}
            onClick={onReload}
          >
            Reload
          </Button>
        ) : null}
      </div>
    </div>
  )
}
