// The blast radius of a change, from the paths it touches. Pure.
import { NEVER_AUTO_MERGE_GLOBS } from "./constants"
import { isCleanPath, matchesGlob } from "./glob"
import type { PolicyConfig, TierId } from "./types"

export const matchesAny = (path: string, globs: readonly string[]): boolean =>
  globs.some((g) => matchesGlob(path, g))

/**
 * True when the paths are a complete list for `fileCount` files: known, whole and cleanly spelled.
 * "Whole" counts DISTINCT paths: a list that repeats one path is as long as the count says and tells
 * nothing about the other files, so duplicates never make it complete.
 */
export function filesKnown(input: { paths: string[] | null; fileCount: number | null }): boolean {
  const { paths, fileCount } = input
  if (paths === null || !Array.isArray(paths) || paths.length === 0) return false
  if (typeof fileCount !== "number" || !Number.isInteger(fileCount) || fileCount < 0) return false
  if (!paths.every(isCleanPath)) return false
  return new Set(paths).size >= fileCount
}

/**
 * Null, empty or incomplete file lists, an unknown count and an oddly spelled path are tier 1. A
 * path in the never-auto-merge set or a tier 1 entry is tier 1; under a tier 2 path or a journey's
 * path is tier 2; everything else is tier 3. The most restrictive match wins, so a wide tier 2 glob
 * can never lower a path the never-auto-merge set holds.
 */
export function tierOf(
  input: { paths: string[] | null; fileCount: number | null },
  policy: PolicyConfig,
): TierId {
  if (!filesKnown(input)) return "tier1"
  const paths = input.paths ?? []
  const tier1 = [...NEVER_AUTO_MERGE_GLOBS, ...policy.tiers.tier1.paths]
  if (paths.some((p) => matchesAny(p, tier1))) return "tier1"
  const tier2 = [
    ...policy.tiers.tier2.paths,
    ...policy.tiers.tier2.journeys.flatMap((j) => j.paths),
  ]
  if (paths.some((p) => matchesAny(p, tier2))) return "tier2"
  return "tier3"
}
