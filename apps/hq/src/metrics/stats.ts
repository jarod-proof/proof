// Small pure statistics. No clock, no I/O.

/** The median: sorted, an even count is the mean of the two middle values, empty is null. */
export function medianOf(xs: number[]): number | null {
  if (xs.length === 0) return null
  const sorted = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid] ?? null
  const lo = sorted[mid - 1]
  const hi = sorted[mid]
  return lo === undefined || hi === undefined ? null : (lo + hi) / 2
}

/** The mean, or null for an empty list. */
export function meanOf(xs: number[]): number | null {
  if (xs.length === 0) return null
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

/** Rounds to `places` decimals (1 for percent and minutes, 2 for ratio and usd). */
export function roundTo(x: number, places: number): number {
  const f = 10 ** places
  return Math.round((x + Number.EPSILON) * f) / f
}
