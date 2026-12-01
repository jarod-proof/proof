import { z } from "zod"

import {
  CHECK_METHODS,
  RISK_TIER_LABELS,
  SPEC_LIMITS,
  STEP_ROLES,
  type CheckMethod,
  type RiskTier,
  type StepRole,
} from "./constants"
import { checkMethodLabel } from "./labels"

export interface SpecCheck {
  key: string
  text: string
  method: CheckMethod
  detail?: string
}
export interface SpecStep {
  key: string
  text: string
  role: StepRole
  detail?: string
}
export interface SpecFields {
  outcome: string
  outOfScope: string[]
  riskTier: RiskTier
  riskNote: string
  checks: SpecCheck[]
  steps: SpecStep[]
}

const key = z
  .string()
  .max(40)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
// The rule createManualItem applies to a title or body (data/work-items.ts), copied: no NUL, no lone
// surrogate, not blank. A step's text becomes an item title, so a spec must not hold what it refuses.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const storable = (s: string) =>
  s.trim().length > 0 && !s.includes("\u0000") && !LONE_SURROGATE.test(s)

// One line: the rendered layout is line based.
const line = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\r\n]+$/)
    .refine(storable, "must be text that can be stored")

const checkSchema = z
  .object({
    key,
    text: line(SPEC_LIMITS.line),
    method: z.enum(CHECK_METHODS),
    detail: line(SPEC_LIMITS.line).optional(),
  })
  .strict()
  // Only a metric check shows its detail in the rendered text, so no other method may carry one.
  .refine(
    (c) => c.detail === undefined || c.method === "metric",
    "only a metric check has a detail",
  )
const stepSchema = z
  .object({
    key,
    text: line(SPEC_LIMITS.line),
    role: z.enum(STEP_ROLES),
    detail: line(SPEC_LIMITS.line).optional(),
  })
  .strict()

const unique = (items: { key: string }[]) => new Set(items.map((i) => i.key)).size === items.length

export const specFieldsSchema: z.ZodType<SpecFields> = z
  .object({
    outcome: z
      .string()
      .max(SPEC_LIMITS.outcome)
      .refine((s) => !s.includes("\r") && !s.includes("\n\n"), "no blank lines in the outcome")
      .refine(storable, "must be text that can be stored"),
    outOfScope: z.array(line(SPEC_LIMITS.line)).max(SPEC_LIMITS.outOfScope),
    riskTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    riskNote: line(SPEC_LIMITS.note),
    checks: z
      .array(checkSchema)
      .min(1)
      .max(SPEC_LIMITS.checks)
      .refine(unique, "duplicate check keys"),
    steps: z.array(stepSchema).min(1).max(SPEC_LIMITS.steps).refine(unique, "duplicate step keys"),
  })
  .strict()

/** The pinned text layout: blocks separated by one blank line. */
export function renderSpecText(f: SpecFields): string {
  const blocks = [
    `Outcome: ${f.outcome}`,
    [
      "Acceptance checks:",
      ...f.checks.map((c, i) => `${i + 1}. ${c.text} (${checkMethodLabel(c.method, c.detail)})`),
    ].join("\n"),
    `Risk tier: ${RISK_TIER_LABELS[f.riskTier]}. ${f.riskNote}`,
  ]
  if (f.outOfScope.length > 0) blocks.push(`Out of scope: ${f.outOfScope.join("; ")}`)
  blocks.push(
    [
      "Planned steps:",
      ...f.steps.map((s, i) => `${i + 1}. ${s.text} (${s.role}${s.detail ? `, ${s.detail}` : ""})`),
    ].join("\n"),
  )
  return blocks.join("\n\n")
}

export function specBodyOf(f: SpecFields): { text: string } & SpecFields {
  return { text: renderSpecText(f), ...f }
}

/** Ok only when `body.text` is exactly the rendering of the fields it carries. */
export function parseSpecBody(
  body: unknown,
): { ok: true; fields: SpecFields } | { ok: false; reason: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, reason: "The spec body is not an object." }
  }
  const { text, ...rest } = body as Record<string, unknown>
  if (typeof text !== "string") return { ok: false, reason: "The spec body has no text." }
  const parsed = specFieldsSchema.safeParse(rest)
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues[0]?.message ?? "The spec fields are invalid." }
  }
  if (text !== renderSpecText(parsed.data)) {
    return { ok: false, reason: "The spec text does not match its fields." }
  }
  return { ok: true, fields: parsed.data }
}
