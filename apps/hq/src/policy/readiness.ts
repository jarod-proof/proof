// Readiness: can the factory safely work in this repo? Pure maths over probe results and founder
// attestations, with `now` injected. Readiness is evidence, never authority: it can only lower what
// an agent may do, and every auto_merge unlock needs a founder's attestation for the undo checks.
import { AppError } from "@proof/errors"

import { deepFreeze, JOURNEY_ID_PATTERN, PROBE_FRESH_DAYS, SECRET_BEARING_GLOBS } from "./constants"
import { isCleanPath, matchesGlob } from "./glob"
import type {
  AttestationFacts,
  EffectiveStatus,
  FounderDecisions,
  ProbeKind,
  ProbeStatus,
  ReadinessCheckId,
  ReadinessGroup,
  ResultFacts,
  UnlockRow,
} from "./types"

export type {
  AttestationFacts,
  ProbeKind,
  ProbeStatus,
  ReadinessCheckId,
  ReadinessGroup,
  ResultFacts,
  ResultInput,
  UnlockRow,
} from "./types"

export const READINESS_GROUPS = ["reproduce", "detect", "verify", "undo"] as const

interface ReadinessCheck {
  id: ReadinessCheckId
  group: ReadinessGroup
  name: string
  detail: string
  probe: ProbeKind | null
  attestable: boolean
}

// Names are the mock's. A detail is the static line under the name; what a probe found goes in the
// result's own capped detail.
export const READINESS_CHECKS: readonly ReadinessCheck[] = deepFreeze([
  {
    id: "preview_deploys",
    group: "reproduce",
    name: "Preview deploy for every PR",
    detail: "A preview URL is posted on each pull request",
    probe: "github_deployments",
    attestable: true,
  },
  {
    id: "seeded_data",
    group: "reproduce",
    name: "Seeded test data and accounts",
    detail: "A reset script gives every run the same data",
    probe: "repo_files",
    attestable: true,
  },
  {
    id: "one_command",
    group: "reproduce",
    name: "One-command run and test",
    detail: "One command runs the app and one runs the tests",
    probe: "repo_files",
    attestable: true,
  },
  {
    id: "source_maps",
    group: "detect",
    name: "Source maps uploaded to Sentry",
    detail: "Stack traces show the original files",
    probe: "sentry",
    attestable: true,
  },
  {
    id: "release_tracking",
    group: "detect",
    name: "Release tracking on every deploy",
    detail: "Each error ties back to a commit",
    probe: "sentry",
    attestable: true,
  },
  {
    id: "session_replay",
    group: "detect",
    name: "Session replay in PostHog",
    detail: "Rage clicks link to a recording",
    probe: "posthog",
    attestable: true,
  },
  {
    id: "e2e_core_journeys",
    group: "verify",
    name: "e2e tests on core journeys",
    detail: "Every core journey has an end-to-end test",
    probe: "repo_files",
    attestable: false,
  },
  {
    id: "e2e_on_production",
    group: "verify",
    name: "e2e suite run against production on a schedule",
    detail: "Without it, silent failures after a deploy go uncaught.",
    probe: "github_actions",
    attestable: true,
  },
  {
    id: "feature_flags",
    group: "undo",
    name: "Feature flags for risky changes",
    detail: "The flag provider is wired in and new flags default to off",
    probe: "repo_files",
    attestable: true,
  },
  {
    id: "revert_rollback",
    group: "undo",
    name: "One-command revert and rollback",
    detail: "A bad change can be undone with one command",
    probe: "github_actions",
    attestable: true,
  },
] satisfies ReadinessCheck[])

const DAY_MS = 86_400_000
const UNDO_CHECKS: readonly ReadinessCheckId[] = ["feature_flags", "revert_rollback"]

const timeOf = (d: Date): number => (d instanceof Date ? d.getTime() : Number.NaN)

/** A non-expired attestation made no later than `now`. An unreadable date is no attestation. */
function attestationLive(a: AttestationFacts | null | undefined, now: Date): boolean {
  if (!a) return false
  const at = timeOf(a.attestedAt)
  const until = timeOf(a.expiresAt)
  const t = timeOf(now)
  return at <= t && t < until
}

/**
 * A probe `pass` or `missing` at most PROBE_FRESH_DAYS old wins; else a non-expired attestation of an
 * attestable check is `pass` (attested); else the probe as is, except that a stale `pass` reads
 * `partial`; no probe and no attestation is `unknown` from `none`.
 */
export function effectiveStatus(
  check: ReadinessCheckId,
  probe: ResultFacts | null,
  attestation: AttestationFacts | null,
  now: Date,
): EffectiveStatus {
  const age = probe ? timeOf(now) - timeOf(probe.probedAt) : Number.NaN
  const fresh = age <= PROBE_FRESH_DAYS * DAY_MS
  if (probe && fresh && (probe.status === "pass" || probe.status === "missing")) {
    return { status: probe.status, source: "probe" }
  }
  const attestable = READINESS_CHECKS.find((c) => c.id === check)?.attestable === true
  if (attestable && attestationLive(attestation, now)) return { status: "pass", source: "attested" }
  if (probe) return { status: probe.status === "pass" ? "partial" : probe.status, source: "probe" }
  return { status: "unknown", source: "none" }
}

/**
 * What the unlocks may count. Every check but the two undo checks reads `effective` as is. An undo
 * check reads the attestation directly, never through `effective`: `missing` when `effective` is
 * `missing` (a fresh probe that finds nothing still clamps: readiness only clamps down); else `pass`
 * exactly when a non-expired founder attestation exists, whatever a fresh probe or an agent-written
 * pass says; else `partial` when `effective` is `pass` (a probe or agent pass alone reads partial),
 * else `effective`. A display keeps the real status.
 */
export function unlockStatuses(
  effective: Record<ReadinessCheckId, EffectiveStatus>,
  attestations: Record<ReadinessCheckId, AttestationFacts | null>,
  now: Date,
): Record<ReadinessCheckId, ProbeStatus> {
  const out = {} as Record<ReadinessCheckId, ProbeStatus>
  for (const { id } of READINESS_CHECKS) {
    const status: ProbeStatus = effective[id]?.status ?? "unknown"
    if (!UNDO_CHECKS.includes(id)) out[id] = status
    else if (status === "missing") out[id] = "missing"
    else if (attestationLive(attestations[id], now)) out[id] = "pass"
    else out[id] = status === "pass" ? "partial" : status
  }
  return out
}

/** True when the list holds a row for `level` that is reached. A null list or an absent row is locked. */
export function unlockReached(unlocks: UnlockRow[] | null, level: UnlockRow["level"]): boolean {
  return unlocks?.find((r) => r.level === level)?.state === "reached"
}

const pass = (s: ProbeStatus | undefined) => s === "pass"

/** Callers pass `unlockStatuses(...)`. Tier 2 is always blocked by decision in this phase. */
export function computeUnlocks(
  statuses: Record<ReadinessCheckId, ProbeStatus>,
  journeys: { id: string; covered: boolean }[],
  decisions: FounderDecisions,
): UnlockRow[] {
  const undoMissing = UNDO_CHECKS.filter((id) => !pass(statuses[id]))
  const tier3Reached = undoMissing.length === 0
  const total = journeys.length
  const covered = journeys.filter((j) => j.covered).length
  const journeyStatus = statuses.e2e_core_journeys

  let tier2: UnlockRow["state"] = "locked"
  if (tier3Reached && journeyStatus !== "missing" && journeyStatus !== "unknown" && covered > 0) {
    tier2 = covered === total && pass(journeyStatus) ? "reached" : "partial"
  }
  const tier2Missing: ReadinessCheckId[] = [...undoMissing]
  if (!pass(journeyStatus) || covered < total || total === 0) tier2Missing.push("e2e_core_journeys")

  const tier3Decided = decisions.autoMerge.allowed && decisions.autoMerge.tiers.includes("tier3")

  return [
    {
      level: "observe",
      state: "reached",
      needs: "Always on.",
      missing: [],
      journeys: null,
      blockedByDecision: false,
    },
    {
      level: "open_pr",
      state: "reached",
      needs: "No readiness check: a founder starts it and approves the merge.",
      missing: [],
      journeys: null,
      blockedByDecision: false,
    },
    {
      level: "auto_merge_tier3",
      state: tier3Reached ? "reached" : "locked",
      needs: "Feature flags and one-command revert both pass, each with a founder's attestation.",
      missing: undoMissing,
      journeys: null,
      blockedByDecision: !tier3Decided,
    },
    {
      level: "auto_merge_tier2",
      state: tier2,
      needs: "Tier 3, plus e2e covers that journey. Uncovered journeys stay at Open PR.",
      missing: tier2Missing,
      journeys: total > 0 ? { covered, total } : null,
      blockedByDecision: true,
    },
  ]
}

export function suggestSetups(
  statuses: Record<ReadinessCheckId, ProbeStatus>,
  journeys: { id: string; covered: boolean }[],
): { checkId: ReadinessCheckId; journeyId: string | null; title: string }[] {
  const out: { checkId: ReadinessCheckId; journeyId: string | null; title: string }[] = []
  for (const j of journeys) {
    if (j.covered || !JOURNEY_ID_PATTERN.test(j.id)) continue
    out.push({
      checkId: "e2e_core_journeys",
      journeyId: j.id,
      title: `Add an e2e test for the ${j.id} journey`,
    })
  }
  if (statuses.e2e_on_production !== "pass") {
    out.push({
      checkId: "e2e_on_production",
      journeyId: null,
      title: "Run the e2e suite against production on a schedule",
    })
  }
  return out
}

const nameOf = (id: ReadinessCheckId) => READINESS_CHECKS.find((c) => c.id === id)?.name ?? id

/**
 * Static text, never model output. A journey id is a slug (JOURNEY_ID_PATTERN), checked at record
 * time and again here. A brief that involves a workflow delivers its text in the pull request
 * description and never asks for a write under the workflows directory.
 */
export const SETUP_BRIEFS: Partial<Record<ReadinessCheckId, (journeyId: string | null) => string>> =
  {
    e2e_core_journeys: (journeyId) => {
      if (journeyId === null || !JOURNEY_ID_PATTERN.test(journeyId)) {
        throw new AppError(
          "BAD_REQUEST",
          "A journey id is a lowercase slug of at most 40 characters",
        )
      }
      return [
        "Open a pull request only. Do not merge it and do not push to the default branch.",
        `Close the readiness gap "${nameOf("e2e_core_journeys")}" for the journey "${journeyId}":`,
        "add an end-to-end test that drives the journey from start to finish and passes in CI.",
        "Change test files and test support only. Do not change a workflow file, an environment file, a key or a secret.",
      ].join("\n")
    },
    e2e_on_production: () =>
      [
        "Open a pull request only. Do not merge it and do not push to the default branch.",
        `Close the readiness gap "${nameOf("e2e_on_production")}":`,
        "prepare a scheduled run of the existing end-to-end suite against production.",
        "Do not write any file under the workflows directory. Put the full text of the workflow file in the pull request description, and a founder will place it.",
      ].join("\n"),
  }

/**
 * A readiness setup item may record none of SECRET_BEARING_GLOBS; other Tier 1 paths are allowed in a
 * pull request and gated at merge. Returns the first offending path's message, or null. A path spelled
 * to dodge a glob is refused too.
 */
export function setupPathRefusal(paths: string[]): string | null {
  for (const path of paths) {
    if (!isCleanPath(path)) {
      return `${JSON.stringify(path)} is not a clean repo-relative path, so a setup pull request may not change it`
    }
    if (SECRET_BEARING_GLOBS.some((g) => matchesGlob(path, g))) {
      return `${path} runs with or holds secrets, so a setup pull request may not change it`
    }
  }
  return null
}
