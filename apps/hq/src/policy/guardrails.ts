// The guardrails of the SDLC metrics, as policy config: a limit a founder tunes, and the kind and
// direction that say what the limit means. Pure, imports only the vocabulary constants (never
// `metrics/`, which imports this file).
import { deepFreeze } from "./constants"

export const GUARDRAIL_IDS = [
  "changeFailRate",
  "reworkRate",
  "failedRecovery",
  "attemptsPerFix",
  "stillResolved24h",
] as const
export type GuardrailId = (typeof GUARDRAIL_IDS)[number]

/**
 * `guardrail` breaches, `target` only watches. `max` is within below the limit, `min` within above.
 * Only `limit` is tunable: the policy shape pins each id's `kind` and `direction` to its default.
 */
export interface GuardrailConfig {
  kind: "guardrail" | "target"
  direction: "max" | "min"
  limit: number
}

export const DEFAULT_GUARDRAILS: Readonly<Record<GuardrailId, GuardrailConfig>> = deepFreeze({
  changeFailRate: { kind: "guardrail", direction: "max", limit: 10 },
  reworkRate: { kind: "guardrail", direction: "max", limit: 10 },
  failedRecovery: { kind: "target", direction: "max", limit: 15 },
  attemptsPerFix: { kind: "target", direction: "max", limit: 1.5 },
  stillResolved24h: { kind: "guardrail", direction: "min", limit: 85 },
})

/** The policy's guardrails, or a fresh copy of the defaults when a (stored) policy lacks the key. */
export function guardrailsOf(policy: {
  guardrails?: Record<GuardrailId, GuardrailConfig>
}): Record<GuardrailId, GuardrailConfig> {
  return structuredClone(policy.guardrails ?? DEFAULT_GUARDRAILS)
}
