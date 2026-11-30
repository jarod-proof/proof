const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Relative to hq's own clock (`now`), so the text never depends on the browser's. */
export function ago(from: string, now: string): string {
  const ms = Math.max(0, Date.parse(now) - Date.parse(from))
  if (ms < MINUTE) return "just now"
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m ago`
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ago`
  return `${Math.floor(ms / DAY)}d ago`
}

/** `5m ago` against hq's clock; with no clock, the time itself in a fixed zone (`2026-11-17 08:00 UTC`). */
export function whenText(from: string, now: string | null | undefined): string {
  if (!now) return `${from.slice(0, 16).replace("T", " ")} UTC`
  return ago(from, now)
}
