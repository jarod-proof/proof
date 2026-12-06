import { z } from "zod"

import { PolicyUnreadable } from "../data/policy"
import { getSdlc } from "../data/sdlc"
import { METRIC_IDS, SDLC_RANGES } from "../metrics/constants"
import type { SdlcView } from "../metrics/types"
import { SIGNAL_SOURCES } from "../work/machine"
import { unreadable } from "./autonomy"
import { defineOperation, type HqDeps, isoDate } from "./shared"

const range = z.enum(SDLC_RANGES)
const nullableNumber = z.number().nullable()

const tile = z.object({
  id: z.enum(METRIC_IDS),
  label: z.string(),
  state: z.enum(["value", "no_data", "not_connected"]),
  value: nullableNumber.describe("Null unless state is value"),
  unit: z.enum(["percent", "minutes", "count", "ratio", "usd"]),
  n: z.number().int().nullable().describe("The sample the value rests on"),
  lowSample: z.boolean().describe("Fewer than 5 behind the value"),
  previous: nullableNumber.describe("The same metric over the period before, when it had a value"),
  trend: z.enum(["better", "worse", "same"]).nullable(),
  guardrail: z
    .object({
      state: z.enum(["within", "watch", "breached", "no_data"]),
      kind: z.enum(["guardrail", "target"]),
      direction: z.enum(["max", "min"]),
      limit: z.number(),
    })
    .nullable()
    .describe("From the stored policy's guardrails; null for a metric with none"),
  note: z.string(),
})

/** `SdlcView` (metrics/types.ts) as the operation's output; the web's schema mirrors it. */
export const sdlcViewSchema = z.object({
  range,
  from: isoDate,
  to: isoDate,
  generatedAt: isoDate,
  groups: z.array(
    z.object({
      id: z.enum(["instability", "throughput", "efficiency", "outcome"]),
      title: z.string(),
      sub: z.string(),
      tiles: z.array(tile),
    }),
  ),
  goals: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      label: z.string(),
      unit: z.string(),
      current: nullableNumber,
      target: z.number(),
      progressPct: nullableNumber,
    }),
  ),
  stages: z.array(
    z.object({
      stage: z.enum(["triage", "plan", "attempt", "review"]),
      medianMinutes: nullableNumber,
      n: z.number().int(),
    }),
  ),
  deploy: z.object({ connected: z.literal(false) }),
  series: z.array(z.object({ start: isoDate, label: z.string(), count: z.number().int() })),
  sources: z.array(
    z.object({
      source: z.enum(SIGNAL_SOURCES),
      connected: z.boolean(),
      items: z.number().int().nullable(),
      autoResolvedPct: nullableNumber,
      medianMinutes: nullableNumber,
      reopened: z.number().int().nullable(),
    }),
  ),
  roles: z.array(
    z.object({
      role: z.enum(["triager", "fixer", "reviewer", "verifier"]),
      count: z.number().int(),
      detail: z.array(z.object({ label: z.string(), count: z.number().int() })),
    }),
  ),
}) satisfies z.ZodType<SdlcView>

export function sdlcOperations(deps: HqDeps) {
  const { db, now } = deps

  const get_sdlc = defineOperation({
    name: "get_sdlc",
    method: "GET",
    path: "/v1/sdlc",
    summary: "The factory's delivery and efficiency metrics over 24 hours, 7 days or 30 days",
    description:
      "Returns fourteen metrics in four groups (instability, throughput, efficiency, outcome), " +
      "each over the range [from, to) with to = hq's clock, computed from the work items' own " +
      "events, attempts and spend. A tile with nothing behind it is no_data, never 0; a source " +
      "that is not connected (deploys, Sentry, PostHog) is not_connected. Each tile carries the " +
      "sample n, the previous period's value and a guardrail state against the limits of the " +
      "stored autonomy policy. Also the active goals, the median minutes per stage, items " +
      "resolved per bucket, the five signal sources and the four agent roles. Cost is the sum of " +
      "each attempt's run's spend rows. Reads only: it changes nothing.",
    permissions: { hq_run: ["read"], hq_spend: ["read"] },
    input: z.object({
      range: range.describe("24h (hourly buckets), 7d or 30d (daily buckets, UTC)"),
    }),
    output: sdlcViewSchema,
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { range: "7d" } }],
    handler: async (input) => {
      try {
        return await getSdlc(db, { range: input.range, now: now() })
      } catch (error) {
        if (error instanceof PolicyUnreadable) {
          throw unreadable(error, "A founder has to repair the stored policy on the Runner screen.")
        }
        throw error
      }
    },
  })

  return [get_sdlc] as const
}
