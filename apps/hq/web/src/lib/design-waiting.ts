import type { DesignDetail } from "../api/schemas"

/**
 * Whether a design waits for the founder: hq's own rule for `designs.waitingForYou`, read from the
 * design as `get_design` answers it, so the Design reviews section lists what the badge counts.
 *
 * A design `in_review` waits, except one whose NEWEST version was merged without acceptance: its
 * status still reads in review (nothing was accepted), but no pull request is left to accept. It
 * waits only while an open thread the agent asked about does. A design in review with no pull
 * request recorded yet, a closed one or a moved version, still waits: the founder can comment or ask for a new
 * version (an accepted limit). `src/design-waiting-contract.test.ts` holds this to hq's count.
 */
export function waitsForFounder(design: DesignDetail): boolean {
  if (design.status.state !== "in_review") return false
  const newest = design.versions.find((v) => v.number === design.newestVersion)
  const mergedUnaccepted = newest?.pullRequest?.mergedAt != null && newest.accepted === null
  return !mergedUnaccepted || design.comments.some((c) => c.state === "waiting_for_you")
}
