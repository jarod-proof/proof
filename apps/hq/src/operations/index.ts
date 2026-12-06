import { defineRegistry } from "@proof/api"
import { z } from "zod"

import { autonomyOperations } from "./autonomy"
import { designOperations } from "./designs"
import { digestOperations } from "./digest"
import { enforceOperations } from "./enforce"
import { entryOperations } from "./entries"
import { intentOperations } from "./intent"
import { policyOperations } from "./policy"
import { proposalOperations } from "./proposals"
import { readinessOperations } from "./readiness"
import { runOperations } from "./runs"
import { sdlcOperations } from "./sdlc"
import { defineOperation, type HqDeps } from "./shared"
import { spendOperations } from "./spend"
import { statusOperations } from "./status"
import { tuningOperations } from "./tuning"
import { workAttemptOperations } from "./work-attempts"
import { workFounderOperations } from "./work-founder"
import { workReadOperations } from "./work-read"
import { workSignalOperations } from "./work-signals"

export type { HqDeps } from "./shared"

/** hq's version: reported by `hq_status`, the OpenAPI document and the MCP server. */
export const HQ_VERSION = "0.0.0"

const hq_status = defineOperation({
  name: "hq_status",
  method: "GET",
  path: "/v1/status",
  summary: "Check that hq answers for this credential",
  description:
    "Returns { ok: true } and hq's version when the credential may read the brain. Call it first " +
    "to check a credential against hq.",
  permissions: { hq_entry: ["read"] },
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    version: z.string().describe("hq's version"),
  }),
  hints: { readOnly: true },
  examples: [{ input: {}, output: { ok: true, version: "0.0.0" } }],
  handler: () => ({ ok: true as const, version: HQ_VERSION }),
})

/** Every operation hq serves: one registry for REST, MCP, OpenAPI and llms.txt. */
export function createHqOperations(deps: HqDeps) {
  // One answer to "does a registered operation enforce the autonomy levels?" for every operation that
  // reports or relies on it. the policy-dispatch operation is conditional and no production boot registers
  // it, so the levels are recorded, not enforced.
  const policyDispatchRegistered = false
  return defineRegistry([
    hq_status,
    ...autonomyOperations(deps, undefined, { policyDispatchRegistered }),
    ...designOperations(deps),
    ...digestOperations(deps),
    ...enforceOperations(deps),
    ...entryOperations(deps),
    ...intentOperations(deps),
    ...policyOperations(deps),
    ...proposalOperations(deps),
    ...readinessOperations(deps),
    ...runOperations(deps),
    ...sdlcOperations(deps),
    ...spendOperations(deps),
    ...statusOperations(deps),
    ...tuningOperations(deps, undefined, { policyDispatchRegistered }),
    ...workAttemptOperations(deps),
    ...workFounderOperations(deps),
    ...workReadOperations(deps),
    ...workSignalOperations(deps),
  ])
}
