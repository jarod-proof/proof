import type { ViolationView } from "../api/schemas"

/**
 * What hq will not accept in a policy, one line per field: the path and hq's own words, as text.
 * Nothing in a message is parsed or linked (it came from hq and may carry a founder's or an agent's
 * words). Not an alert: it follows each edit, so it must not interrupt a screen reader.
 */
export function ViolationList({
  violations,
  id,
}: {
  violations: readonly ViolationView[]
  id?: string
}) {
  if (violations.length === 0) return null
  return (
    <ul id={id} className="m-0 flex list-none flex-col gap-0.5 p-0 text-destructive">
      {violations.map((v) => (
        <li key={`${v.path}\u0000${v.message}`} className="font-mono text-xs wrap-anywhere">
          {v.path === "" ? v.message : `${v.path}: ${v.message}`}
        </li>
      ))}
    </ul>
  )
}
