import type { MetricValue } from "../api/schemas"

/** A metric's number with its unit: `6%`, `38 min`, `1.5`, `$2.40`. Only for a tile that has a value. */
export function metricValueText(tile: Pick<MetricValue, "unit" | "value">): string {
  const value = tile.value
  if (value === null) return ""
  switch (tile.unit) {
    case "percent":
      return `${value}%`
    case "minutes":
      return `${value} min`
    case "usd":
      return `$${value.toFixed(2)}`
    default:
      return String(value)
  }
}

/** Minutes the way a table reads them: `38 min`, `1 h 12 m`, `1 d 3 h`. */
export function minutesText(minutes: number): string {
  const whole = Math.round(minutes)
  if (whole < 60) return `${minutes} min`
  if (whole < 24 * 60) return `${Math.floor(whole / 60)} h ${whole % 60} m`
  return `${Math.floor(whole / 1440)} d ${Math.floor((whole % 1440) / 60)} h`
}
