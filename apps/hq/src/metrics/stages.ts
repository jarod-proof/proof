// Stage bars (I26): the median minutes each item spent in triage, plan, attempt and review, over
// items whose FIRST merge is in the window. Only events up to that first merge are read, so a
// second cycle (a reopen, then another fix) never adds time. Pure.
import { inWindow } from "./range"
import { medianOf, roundTo } from "./stats"
import { eventsByItem, firstMerge, scopedItems, type Scope } from "./time"
import type { SdlcFacts } from "./types"

export const STAGES = ["triage", "plan", "attempt", "review"] as const
export type StageName = (typeof STAGES)[number]

export interface StageValue {
  stage: StageName
  medianMinutes: number | null
  n: number
}

const MINUTE = 60_000

// `signal` is time before triage finishes, so it belongs to the triage bar.
const STAGE_OF: Partial<Record<string, StageName>> = {
  signal: "triage",
  triage: "triage",
  plan: "plan",
  attempt: "attempt",
  review: "review",
}

/**
 * Each stage's median is taken over its own column, and the median of a sum is not the sum of the
 * medians: here 3.5 + 4.5 + 32.5 + 23.5 = 64, while the median of the per-item totals (which on
 * the fixture equal each item's signal to merged) is 68.5.
 */
export function computeStages(
  facts: SdlcFacts,
  window: { from: Date; to: Date },
  scope?: Scope,
): StageValue[] {
  const events = eventsByItem(facts)
  const columns: Record<StageName, number[]> = { triage: [], plan: [], attempt: [], review: [] }

  for (const item of scopedItems(facts, scope)) {
    const list = events.get(item.id)
    const merge = firstMerge(list)
    if (!list || !merge || !inWindow(merge.at, window)) continue

    const minutes: Record<StageName, number> = { triage: 0, plan: 0, attempt: 0, review: 0 }
    let state: string = "signal"
    let since = item.createdAt.getTime()
    for (const e of list) {
      if (e.at.getTime() > merge.at.getTime()) break
      if (e.kind !== "transition" || !e.toState) continue
      const stage = STAGE_OF[state]
      if (stage) minutes[stage] += Math.max(0, e.at.getTime() - since) / MINUTE
      state = e.toState
      since = e.at.getTime()
      if (e === merge) break
    }
    for (const s of STAGES) columns[s].push(minutes[s])
  }

  return STAGES.map((stage) => {
    const m = medianOf(columns[stage])
    return {
      stage,
      medianMinutes: m === null ? null : roundTo(m, 1),
      n: columns[stage].length,
    }
  })
}
