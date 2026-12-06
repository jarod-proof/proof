import type { QueryClient } from "@tanstack/react-query"

import type { SdlcRange } from "../../../src/metrics/constants"
import type { ProposalStatus } from "./schemas"

/** Every TanStack Query key the app uses. Screens invalidate by prefix. */
export const hqKeys = {
  session: () => ["session"] as const,
  status: () => ["status"] as const,
  proposals: (status?: ProposalStatus) => ["proposals", status ?? "all"] as const,
  factoryStatus: () => ["factory-status"] as const,
  digest: (since?: string) => ["digest", since ?? "default"] as const,
  policy: () => ["policy"] as const,
  // Every work key sits under ["work"], so one invalidation refreshes the board and every item.
  work: () => ["work"] as const,
  workBoard: () => ["work", "board"] as const,
  workItems: (query?: string) => ["work", "items", query ?? ""] as const,
  workItem: (ref: string) => ["work", "item", ref] as const,
  // Every autonomy key sits under ["autonomy"], so one invalidation refreshes the policy, its log,
  // the audit and the merge verdicts; readiness has its own prefix.
  autonomy: () => ["autonomy"] as const,
  autonomyPolicy: (repo?: string) => ["autonomy", "policy", repo ?? ""] as const,
  policyChanges: () => ["autonomy", "changes"] as const,
  policyAudit: () => ["autonomy", "audit"] as const,
  mergeVerdict: (itemId: string) => ["autonomy", "merge-verdict", itemId] as const,
  // Intent: every key sits under ["intent"], so one invalidation refreshes the goals and every spec.
  intent: () => ["intent"] as const,
  goals: () => ["intent", "goals"] as const,
  spec: (ref: string) => ["intent", "spec", ref] as const,
  // Designs: every key sits under ["designs"]; a version's file has its own key.
  designsAll: () => ["designs"] as const,
  designs: () => ["designs", "list"] as const,
  design: (ref: string) => ["designs", "design", ref] as const,
  designVersion: (ref: string, number: number) => ["designs", "version", ref, number] as const,
  // SDLC: every key sits under ["sdlc"]; a range has its own.
  sdlcAll: () => ["sdlc"] as const,
  sdlc: (range: SdlcRange) => ["sdlc", range] as const,
  // Tuning: every key sits under ["tuning"].
  tuning: () => ["tuning"] as const,
  readiness: (repo?: string) =>
    (repo === undefined ? ["readiness"] : ["readiness", repo]) as readonly string[],
}

/**
 * What a Tuning write changes: the Tuning read itself, the policy it saves and its log and audit
 * (everything under ["autonomy"]) and the status counts the badge reads. `status()` is Phase 3's gate
 * probe, not the status counts, so it is not here.
 */
export const tuningMutationKeys = () =>
  [hqKeys.tuning(), hqKeys.autonomy(), hqKeys.factoryStatus()] as const

/** Called by a Tuning screen after any of its writes settles (a refused one too: the screen reads again). */
export function invalidateAfterTuningMutation(queryClient: QueryClient): Promise<void[]> {
  return Promise.all(
    tuningMutationKeys().map((queryKey) => queryClient.invalidateQueries({ queryKey })),
  )
}
