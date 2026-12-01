import type { EntryBody } from "../db/schema"
import { SPEC_LIMITS } from "../intent/constants"
import { type SpecFields, specBodyOf } from "../intent/spec-body"

/** A small valid spec. */
export const specFields: SpecFields = {
  outcome: "A new workspace sees a short checklist on first load.",
  outOfScope: ["Email nudges"],
  riskTier: 2,
  riskNote: "Core journey.",
  checks: [{ key: "first-load", text: "The checklist shows on first load", method: "e2e" }],
  steps: [{ key: "build", text: "Build the checklist", role: "builder" }],
}

/** The largest spec the limits allow: every check and step line is present in its text. */
export const maximalSpecFields: SpecFields = {
  ...specFields,
  checks: Array.from({ length: SPEC_LIMITS.checks }, (_, i) => ({
    key: `check-${i + 1}`,
    text: `Acceptance check number ${i + 1} of the maximal spec`,
    method: "e2e" as const,
  })),
  steps: Array.from({ length: SPEC_LIMITS.steps }, (_, i) => ({
    key: `step-${i + 1}`,
    text: `Planned step number ${i + 1} of the maximal spec`,
    role: "builder" as const,
  })),
}

export const specBody = (fields: SpecFields = specFields): EntryBody =>
  ({ ...specBodyOf(fields) }) as unknown as EntryBody
/** Fields that parse but whose text was changed afterwards: refused by the strict parse. */
export const mismatchedBody = (): EntryBody => ({
  ...specBody(),
  text: "Edited by hand.",
})
