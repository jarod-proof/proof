import type { ReadinessCheckView, RepoReadinessView } from "../api/schemas"
import { repoReadinessFixture, WORK_NOW } from "./fixtures"

/** hq's clock in every readiness test: the status the fake serves says this. */
export const NOW = WORK_NOW

const HOUR = 3_600_000
/** An instant `hours` before hq's clock. */
export const hoursAgo = (hours: number): string =>
  new Date(Date.parse(NOW) - hours * HOUR).toISOString()
export const daysAgo = (days: number): string => hoursAgo(days * 24)
/** An instant `days` after hq's clock. */
export const daysAhead = (days: number): string => hoursAgo(-days * 24)

/**
 * The fresh repo (acme/web, every check unknown) with some checks changed, and everything hq
 * derives from them kept coherent: `passing` counts the checks that read pass, `probedAt` is the
 * newest probe time. The unlock rows are the fixture's unless `overrides` replaces them.
 */
export function readinessWith(
  checks: Record<string, Partial<ReadinessCheckView>>,
  overrides: Partial<RepoReadinessView> = {},
): RepoReadinessView {
  const base = repoReadinessFixture()
  const known = new Set(base.groups.flatMap((g) => g.checks.map((c) => c.id)))
  for (const id of Object.keys(checks)) {
    if (!known.has(id)) throw new Error(`readinessWith: ${id} is not a readiness check`)
  }
  const groups = base.groups.map((group) => ({
    ...group,
    checks: group.checks.map((check) => ({ ...check, ...checks[check.id] })),
  }))
  const all = groups.flatMap((g) => g.checks)
  const probed = all.map((c) => c.probedAt).filter((t): t is string => t !== null)
  return {
    ...base,
    groups,
    passing: all.filter((c) => c.status === "pass").length,
    probedAt: probed.length === 0 ? null : (probed.sort().at(-1) ?? null),
    ...overrides,
  }
}
