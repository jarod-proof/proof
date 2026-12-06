// Judges a running experiment against its guardrails and baseline. Pure: the clock is `now`.
import { GUARDRAIL_MIN_SAMPLE } from "../metrics/constants"
import { ITEMS_WINDOW_MAX_DAYS, REGRESSION_TOLERANCE } from "./constants"
import type { EvalInput, EvalResult } from "./types"

const DAY_MS = 86_400_000

const within = (value: number, limit: number, direction: "max" | "min"): boolean =>
  direction === "max" ? value < limit : value > limit

export function evaluateExperiment(i: EvalInput): EvalResult {
  const { exp, measured, now } = i
  const elapsedMs = Math.max(0, now.getTime() - exp.startedAt.getTime())
  const elapsedDays = Math.floor(elapsedMs / DAY_MS)

  let done: number
  let complete: boolean
  let label: string
  if (exp.windowKind === "days") {
    done = Math.min(elapsedDays, exp.windowN)
    complete = done >= exp.windowN
    label = `${done} of ${exp.windowN} days`
  } else {
    done = Math.min(measured.concluded, exp.windowN)
    const byItems = measured.concluded >= exp.windowN
    const expired = elapsedMs >= ITEMS_WINDOW_MAX_DAYS * DAY_MS
    complete = byItems || expired
    label =
      !byItems && expired
        ? `window ended after ${ITEMS_WINDOW_MAX_DAYS} days: ${done} of ${exp.windowN} items`
        : `${done} of ${exp.windowN} items`
  }
  const progress = {
    done,
    of: exp.windowN,
    pct: exp.windowN > 0 ? Math.round((done / exp.windowN) * 100) : 0,
    label,
  }

  const tripped: EvalResult["tripped"] = []
  for (const g of exp.guardrails) {
    const m = measured.metrics[g.id]
    if (m.state !== "value" || m.value === null || m.n === null) continue
    if (m.n < GUARDRAIL_MIN_SAMPLE) continue
    if (!within(m.value, g.limit, g.direction))
      tripped.push({ id: g.id, value: m.value, limit: g.limit })
  }

  const primary = measured.metrics[exp.primaryMetric]
  const pv = primary.state === "value" ? primary.value : null
  const sofar =
    pv === null
      ? `${exp.primaryMetric}: no data yet`
      : `${exp.primaryMetric} ${pv}${exp.baselinePrimary === null ? "" : ` against a baseline of ${exp.baselinePrimary}`}`

  const result = (verdict: EvalResult["verdict"], reason: string): EvalResult => ({
    progress,
    tripped,
    verdict,
    reason,
    sofar,
  })

  const first = tripped[0]
  if (first) {
    return result(
      "revert_guardrail",
      `${first.id} is ${first.value} against its limit of ${first.limit}`,
    )
  }
  if (!complete) return result("continue", `${label}: the window is still open`)

  const baseline = exp.baselinePrimary
  if (baseline === null) return result("await_founder", "no baseline to compare against")
  if (pv === null) return result("await_founder", `no data for ${exp.primaryMetric}`)

  const lower = exp.primaryDirection === "lower"
  const regressed = lower
    ? pv > baseline * (1 + REGRESSION_TOLERANCE)
    : pv < baseline * (1 - REGRESSION_TOLERANCE)
  if (regressed) {
    return result(
      "revert_regressed",
      `${exp.primaryMetric} is ${pv}, worse than its baseline of ${baseline} by more than ${REGRESSION_TOLERANCE * 100}%`,
    )
  }
  const improved = lower ? pv <= baseline : pv >= baseline
  if (exp.widening) return result("await_founder", "a widening is kept only by a founder")
  if (!exp.autoKeep) return result("await_founder", "auto-keep is off")
  // Fail closed: worse than the baseline but inside the tolerance is neither a regression (revert)
  // nor an improvement (keep), so a founder decides. The reason reads "slightly worse than".
  if (!improved) {
    return result("await_founder", `${exp.primaryMetric} is ${pv}, slightly worse than ${baseline}`)
  }
  return result("keep", `${exp.primaryMetric} is ${pv}, no worse than its baseline of ${baseline}`)
}
