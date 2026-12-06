import { SDLC_RANGES } from "../../../src/metrics/constants"
import { METRIC_GROUPS } from "../../../src/metrics/constants"
import { sdlcViewSchema } from "../api/schemas"
import { strictOf } from "./strict"

/**
 * hq's `get_sdlc` answer as the fake holds a fixture to it: the output schema, the exact key set,
 * and the shape hq always builds (four groups in order, each with its fixed tiles, the four stages,
 * all five sources, the four roles, a bucket count that matches the range).
 */
export const sdlcStrict = strictOf(sdlcViewSchema).superRefine((view, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message })
  if (view.groups.length !== METRIC_GROUPS.length) fail("four groups")
  METRIC_GROUPS.forEach((group, i) => {
    const got = view.groups[i]
    if (got?.id !== group.id || got.title !== group.title) fail(`group ${group.id} is out of order`)
    if (JSON.stringify(got?.tiles.map((t) => t.id)) !== JSON.stringify(group.tiles)) {
      fail(`group ${group.id} does not hold its tiles in order`)
    }
  })
  for (const tile of view.groups.flatMap((g) => g.tiles)) {
    if (tile.state !== "value" && (tile.value !== null || tile.trend !== null)) {
      fail(`${tile.id} carries a value without having one`)
    }
    if (tile.state === "value" && tile.value === null) fail(`${tile.id} has no value`)
  }
  if (view.stages.map((s) => s.stage).join() !== "triage,plan,attempt,review") fail("four stages")
  if (view.sources.length !== 5) fail("five sources")
  if (view.roles.map((r) => r.role).join() !== "triager,fixer,reviewer,verifier") fail("four roles")
  const buckets = view.range === "24h" ? 24 : view.range === "7d" ? 7 : 30
  if (view.series.length !== buckets) fail("a bucket per hour or day")
})

export const isSdlcRange = (value: string | null): value is (typeof SDLC_RANGES)[number] =>
  value !== null && (SDLC_RANGES as readonly string[]).includes(value)
