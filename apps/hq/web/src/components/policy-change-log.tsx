import { Link } from "@tanstack/react-router"

import type { PolicyChangeView } from "../api/schemas"
import { whenText } from "../lib/relative-time"

/** The experiment a policy version belongs to, by version number (Tuning's change log). */
export type ExperimentByVersion = Record<number, { number: number; title: string; status: string }>

const SHOWN = 20
const VALUE_MAX = 300

/** A before or after of any type as one line of text: JSON for lists and objects, "none" for nothing. */
function show(value: unknown): string {
  if (value === null || value === undefined) return "none"
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : (JSON.stringify(value) ?? "none")
  return text.length > VALUE_MAX ? `${text.slice(0, VALUE_MAX)}…` : text
}

/**
 * The saved versions of the policy, newest first (the newest 20): who saved, when, the note and each
 * leaf that changed as `path: before -> after`. All of it is text hq stored (a note is a founder's
 * words), shown as text.
 */
export function PolicyChangeLog({
  changes,
  now,
  failed = false,
  experimentByVersion,
}: {
  /** `null` while the log is loading (or when it could not be read, with `failed`). */
  changes: PolicyChangeView[] | null
  /** hq's own clock, so "3h ago" never depends on the browser's. */
  now: string | null
  failed?: boolean
  /**
   * Optional: the experiment each version belongs to. A version in it shows a link to Tuning, as
   * text hq stored (a title is a founder's words). Absent, the log reads exactly as before.
   */
  experimentByVersion?: ExperimentByVersion
}) {
  if (changes === null) {
    return failed ? (
      <p className="m-0 text-xs text-destructive">
        Could not read the change log. Reload the page to try again.
      </p>
    ) : (
      <p aria-busy="true" className="m-0 text-xs text-faint">
        Loading the change log
      </p>
    )
  }
  if (changes.length === 0) {
    return (
      <p className="m-0 text-xs text-muted-foreground">
        No saved versions yet. hq runs on the defaults until a founder saves.
      </p>
    )
  }
  return (
    <ol className="m-0 flex list-none flex-col gap-3 p-0">
      {changes.slice(0, SHOWN).map((entry) => (
        <li
          key={entry.version}
          className="flex min-w-0 flex-col gap-1 border-t border-border pt-2.5 text-[13px] wrap-anywhere"
        >
          <h3 className="m-0 flex flex-wrap items-baseline gap-x-2 text-[13px] font-semibold text-foreground">
            <span>Version {entry.version}</span>
            <span className="font-mono text-xs font-normal text-faint">{entry.by}</span>
            <time dateTime={entry.at} className="text-xs font-normal text-faint">
              {whenText(entry.at, now)}
            </time>
          </h3>
          {entry.note ? <p className="m-0 text-xs text-soft">{entry.note}</p> : null}
          {experimentByVersion?.[entry.version] ? (
            <p className="m-0 text-xs text-soft">
              <Link to="/tuning" className="underline">
                {`Experiment #${experimentByVersion[entry.version]?.number}: ${experimentByVersion[entry.version]?.title}`}
              </Link>
              {` (${experimentByVersion[entry.version]?.status})`}
            </p>
          ) : null}
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {entry.changes.map((change) => (
              <li key={change.path} className="font-mono text-xs text-soft wrap-anywhere">
                {`${change.path}: ${show(change.before)} -> ${show(change.after)}`}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  )
}
