import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { useId, useState } from "react"

import { ATTESTATION_DAYS } from "../../../src/policy/constants"
import type { ReadinessCheckView } from "../api/schemas"
import { freshMissing } from "../lib/readiness-view"
import { ago } from "../lib/relative-time"
import { ClampedText } from "./clamped-text"
import { ConfirmInline } from "./confirm-inline"

const STATUS: Record<ReadinessCheckView["status"], { label: string; tone: string }> = {
  pass: { label: "Pass", tone: "text-success" },
  partial: { label: "Partial", tone: "text-solar" },
  missing: { label: "Missing", tone: "text-destructive" },
  unknown: { label: "Unknown", tone: "text-faint" },
}

/** hq's note limit (`NOTE_MAX_CHARS` of data/readiness.ts). */
const NOTE_MAX = 300
const date = (iso: string) => new Date(iso).toISOString().slice(0, 10)

/** What the status stands on, in one line: a probe and how long ago, or a founder and until when. */
function sourceLine(check: ReadinessCheckView, now: string): string {
  if (check.source === "probe" && check.probedAt) return `Probe, ${ago(check.probedAt, now)}`
  if (check.source === "attested" && check.expiresAt) {
    const until = `Founder attested until ${date(check.expiresAt)}`
    return check.probedAt ? `${until}; last probe ${ago(check.probedAt, now)}` : until
  }
  return "No probe result yet"
}

/**
 * One founder attestation: asked twice (the first click sends nothing), and it needs a note, the
 * founder's own words about what was checked. The note is sent trimmed, once, on the confirming
 * click; an empty one sends nothing and says so. Whatever it sends, the page's one-write lock sends
 * once.
 */
function AttestControl({ busy, onAttest }: { busy: boolean; onAttest(note: string): void }) {
  const id = useId()
  const [note, setNote] = useState("")
  const [missing, setMissing] = useState(false)
  return (
    <ConfirmInline
      label="Attest"
      confirmLabel="Attest now"
      pending={busy}
      onConfirm={() => {
        const text = note.trim()
        if (text === "") {
          setMissing(true)
          return
        }
        setMissing(false)
        onAttest(text)
      }}
    >
      <span className="mb-2 block">
        Your attestation counts for {ATTESTATION_DAYS} days, as your own word that this check holds.
        A fresh probe that finds it missing still wins.
      </span>
      <Label htmlFor={`${id}-note`} className="mb-1 block">
        Note: what you checked
      </Label>
      <Input
        id={`${id}-note`}
        className="min-h-touch"
        maxLength={NOTE_MAX}
        value={note}
        disabled={busy}
        onChange={(event) => {
          setNote(event.target.value)
          if (missing) setMissing(false)
        }}
      />
      {missing ? (
        <span role="alert" className="mt-1 block text-destructive">
          Add a note saying what you checked.
        </span>
      ) : null}
    </ConfirmInline>
  )
}

/**
 * One readiness check. Everything hq says about it (the detail, the probe's finding, each evidence
 * line) is untrusted plain text and is rendered as text: a node of text, never markup, a link or an
 * image. The status comes from hq as it stands now; the line under the name says whether a probe or
 * a founder's attestation stands behind it. A founder can attest an attestable check that is not
 * passing, except while a fresh probe that found it missing still wins over an attestation: then
 * the row says so instead of offering a button that would change nothing.
 */
export function CheckRow({
  check,
  now,
  busy,
  error,
  onAttest,
}: {
  check: ReadinessCheckView
  /** hq's clock, so ages never depend on the browser's. */
  now: string
  /** A write is on its way: nothing here can be clicked. */
  busy: boolean
  /** hq's refusal of this check's last write, in its own words. */
  error: string | null
  onAttest(note: string): void
}) {
  const status = STATUS[check.status]
  const blocked = check.attestable && freshMissing(check, now)
  const canAttest = check.attestable && check.status !== "pass" && !blocked
  return (
    <li
      data-check={check.id}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-card p-3.5"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 text-sm font-semibold wrap-anywhere">{check.name}</span>
        <span className={`shrink-0 text-xs font-bold ${status.tone}`}>{status.label}</span>
      </div>
      <p className="m-0 text-xs text-muted-foreground wrap-anywhere">{check.detail}</p>
      {check.finding ? (
        <div className="flex min-w-0 flex-col gap-0.5">
          {/* Under a founder's attestation the probe's line is the older, weaker word: say whose it is. */}
          {check.source === "probe" ? null : (
            <span className="text-[11px] text-faint">Last probe found:</span>
          )}
          <ClampedText
            text={check.finding}
            what="what the probe found"
            className="text-xs leading-normal text-soft"
          />
        </div>
      ) : null}
      <p className="m-0 font-mono text-[11px] text-faint wrap-anywhere">{sourceLine(check, now)}</p>
      {check.evidence.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {check.evidence.map((line, index) => (
            <li
              // Evidence is a plain list of lines in the order the probe saw them.
              key={`${index}-${line}`}
              className="font-mono text-[11px] leading-normal text-muted-foreground wrap-anywhere"
            >
              {line}
            </li>
          ))}
        </ul>
      ) : null}
      {blocked && check.probedAt ? (
        <p className="m-0 text-xs text-solar wrap-anywhere">
          A probe found this missing on {date(check.probedAt)}; an attestation counts once a probe
          stops finding it missing
        </p>
      ) : null}
      {canAttest ? (
        <div className="flex min-w-0 flex-wrap">
          <AttestControl busy={busy} onAttest={onAttest} />
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
    </li>
  )
}
