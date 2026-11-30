import { agentEnv } from "@proof/env/agent"
import { FACTORY_REPO } from "../constants.js"
import { mintScopedToken } from "../github/lease.js"
import { createHqClient, HqError, type HqClient, type ReadinessRepoRow } from "../hq/client.js"
import { log } from "../log.js"
import { createReadinessGitHub, type ReadinessGitHub } from "./github.js"
import { probeRepo, READINESS_CHECK_IDS } from "./probes.js"

/**
 * Running the readiness probes and recording what they found.
 *
 * @remarks
 * The only write a probe run makes is ONE `record_readiness_result` call per full probe: evidence
 * about a repo, which hq can only use to lower what an agent may do. Everything else is a GitHub
 * GET (`github.ts`) and an hq read.
 *
 * The schedule decides on each CHECK's own age, not only on the founder's request: a single
 * recording of one check fulfils the request, so a request flag that has cleared says nothing about whether the
 * other nine checks are stale. Probes run while agents are paused: they start no attempt, make no
 * model call and spend nothing, and the kill switch does not block reads or recording evidence
 * (Phase 5 Review Focus 6); so nothing here asks the policy gate.
 *
 * Only the factory repository is probed: the probe token is minted for that repository alone.
 */

/** A check older than this is probed again. */
export const PROBE_MAX_AGE_MS = 24 * 3_600_000

/** Per hq call; a probe run is not on a turn's clock. */
const HQ_TIMEOUT_MS = 15_000

/** Whether a full probe is due: a founder asked, or any of the ten checks is unprobed or stale. */
export function probeDue(row: ReadinessRepoRow, now: Date): boolean {
  if (row.probeRequestedAt !== null) {
    return true
  }
  const probed = new Map(row.groups.flatMap((g) => g.checks).map((c) => [c.id, c.probedAt]))
  return READINESS_CHECK_IDS.some((id) => {
    const at = probed.get(id)
    const time = at === null || at === undefined ? Number.NaN : Date.parse(at)
    return !Number.isFinite(time) || now.getTime() - time >= PROBE_MAX_AGE_MS
  })
}

export interface RunDeps {
  hq: Pick<HqClient, "recordReadinessResults">
  gh: ReadinessGitHub
  /** `owner/name`; hq compares repos lower-cased and refuses any other form. */
  repo: string
  now: Date
}

/**
 * One full probe and one record call.
 *
 * @throws What hq's record call throws (the scheduled caller catches it). The probes themselves
 * never throw.
 */
export async function runReadinessProbes(
  deps: RunDeps,
): Promise<{ recorded: number; tokenFailed?: true }> {
  const repo = deps.repo.toLowerCase()
  const { results, tokenFailed } = await probeRepo(deps.gh, repo, deps.now)
  if (tokenFailed) {
    // The factory could not read GitHub at all. Seven `unknown` results would only replace the
    // earlier evidence (a fresh `missing` that clamps, say) with nothing about the repo, so record
    // none and keep what hq has; the next fire tries again.
    return { recorded: 0, tokenFailed: true }
  }
  return deps.hq.recordReadinessResults({ repo, results })
}

export interface DueDeps {
  hq: Pick<HqClient, "getReadiness" | "recordReadinessResults">
  /** Built only when a probe is due: a fresh repo costs no token. */
  createGh: () => ReadinessGitHub
  repo: string
  now: () => Date
}

export type DueReason =
  | "requested"
  | "stale"
  | "fresh"
  | "unknown_repo"
  | "hq_unavailable"
  | "token_failed"
  | "record_failed"
  | "probe_failed"

export interface DueOutcome {
  ran: boolean
  recorded: number
  reason: DueReason
}

/** A warning that carries a status and a code at most: hq's and GitHub's texts are not logged. */
function warn(message: string, error?: unknown): void {
  try {
    log.warn(message, {
      status: error instanceof HqError ? error.status : undefined,
      code: error instanceof HqError ? error.code : undefined,
    })
  } catch {
    // Logging is best effort here.
  }
}

/**
 * Reads hq's view of the repo, and runs and records a full probe when one is due.
 *
 * @returns Why it did or did not run. Never throws.
 */
export async function runDueProbes(deps: DueDeps): Promise<DueOutcome> {
  const repo = deps.repo.toLowerCase()
  let row: ReadinessRepoRow | undefined
  try {
    row = (await deps.hq.getReadiness({ repo })).repos.find((r) => r.repo === repo)
  } catch (error) {
    warn("readiness_probes_unavailable", error)
    return { ran: false, recorded: 0, reason: "hq_unavailable" }
  }
  if (row === undefined) {
    // hq refuses results for a repo it does not know (no item of it, no founder request).
    return { ran: false, recorded: 0, reason: "unknown_repo" }
  }
  const now = deps.now()
  if (!probeDue(row, now)) {
    return { ran: false, recorded: 0, reason: "fresh" }
  }
  const reason = row.probeRequestedAt !== null ? "requested" : "stale"
  let gh: ReadinessGitHub
  try {
    gh = deps.createGh()
  } catch {
    warn("readiness_probes_failed")
    return { ran: false, recorded: 0, reason: "probe_failed" }
  }
  try {
    const outcome = await runReadinessProbes({ hq: deps.hq, gh, repo, now })
    if (outcome.tokenFailed) {
      return { ran: true, recorded: 0, reason: "token_failed" }
    }
    return { ran: true, recorded: outcome.recorded, reason }
  } catch (error) {
    warn("readiness_probes_record_failed", error)
    return { ran: true, recorded: 0, reason: "record_failed" }
  }
}

/** The clients for the factory repository, or null when HQ_BASE_URL or HQ_AGENT_API_KEY is unset. */
export function defaultReadinessDeps(): DueDeps | null {
  const baseUrl = agentEnv("HQ_BASE_URL")?.trim()
  const apiKey = agentEnv("HQ_AGENT_API_KEY")?.trim()
  if (!baseUrl || !apiKey) {
    return null
  }
  const repo = FACTORY_REPO.toLowerCase()
  return {
    hq: createHqClient({ baseUrl, apiKey, timeoutMs: HQ_TIMEOUT_MS }),
    createGh: () => createReadinessGitHub({ fetch, mint: mintScopedToken, repo: FACTORY_REPO }),
    repo,
    now: () => new Date(),
  }
}

/**
 * What one schedule fire does: build the clients, probe if due. Every failure is logged and
 * swallowed (the schedule has nowhere to report one; the next fire is the retry).
 */
export async function runScheduledReadinessProbes(
  make: () => DueDeps | null = defaultReadinessDeps,
): Promise<void> {
  try {
    const deps = make()
    if (!deps) {
      warn("readiness_probes_skipped")
      return
    }
    await runDueProbes(deps)
  } catch {
    warn("readiness_probes_failed")
  }
}
