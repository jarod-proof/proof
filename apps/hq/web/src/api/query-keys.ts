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
  readiness: (repo?: string) =>
    (repo === undefined ? ["readiness"] : ["readiness", repo]) as readonly string[],
}
