// The policy store: what a founder saved, version by version, forever (a trigger refuses UPDATE and
// DELETE). The current policy is the highest version; none stored reads as DEFAULT_POLICY at
// version 0. Every query about the policy is here; the operations hold none.
//
// Reading never falls back: a stored config that does not parse is `PolicyUnreadable`, which every
// guard turns into a refusal (fail closed). A config saved under an older ceiling is not unreadable:
// it reads as saved and `effectiveLevel` clamps it.
//
// `decisions` is a parameter of every function that needs it. Nothing in this directory imports the
// founders' constant: the operations pass it in, and a test proves nothing else can.
import { createHash } from "node:crypto"

import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { desc, eq, lt, sql } from "drizzle-orm"

import { autonomyPolicies, readinessAttestations, readinessResults } from "../db/schema"
import {
  ATTEMPT_BOUNDS,
  DEFAULT_AFTER_MINUTES_BOUNDS,
  HEADROOM_RESERVE_BOUNDS,
  MAX_DIFF_LINES_BOUNDS,
  MAX_NOTE_CHARS,
} from "../policy/constants"
import { DEFAULT_POLICY } from "../policy/defaults"
import { diffPolicy } from "../policy/diff"
import {
  computeUnlocks,
  effectiveStatus,
  READINESS_CHECKS,
  unlockStatuses,
} from "../policy/readiness"
import type {
  AttestationFacts,
  EffectiveStatus,
  FounderDecisions,
  PolicyChange,
  PolicyConfig,
  ReadinessCheckId,
  RefusalReason,
  UnlockRow,
  Violation,
} from "../policy/types"
import { parsePolicyShape, validatePolicy } from "../policy/validate"
import { auditPolicyRefusal, insertAuditRow, parseCursor } from "./policy-audit"
import type { Tx } from "./work-items"

type Db = Database | Tx

/** The stored policy cannot be read: it never reads as the defaults. */
export class PolicyUnreadable extends Error {
  /** The stored version that does not read: what a founder names in `replaceUnreadable`. */
  readonly version: number | null
  constructor(detail: string, version?: number) {
    super(`The stored policy is unreadable: ${detail}`)
    this.name = "PolicyUnreadable"
    this.version = version ?? null
  }
}

/**
 * A save was refused: `violations` say why (a validation refusal; `reason` is null, which is also how
 * Phase 7's refusals leave it), or `reason` names a refusal that is not a violation, such as
 * `policy_unreadable`. `version` is the stored version the save met. It is thrown out of
 * `savePolicy({ tx })` for the caller to audit after its own rollback (`auditPolicyRefusal`).
 */
export class PolicyRefused extends Error {
  readonly reason: RefusalReason | null
  readonly violations: Violation[]
  readonly version: number | null
  constructor(input: { reason: RefusalReason | null; violations: Violation[]; version?: number }) {
    super(`Policy refused: ${input.reason ?? input.violations[0]?.path ?? "refused"}`)
    this.name = "PolicyRefused"
    this.reason = input.reason
    this.violations = input.violations
    this.version = input.version ?? null
  }
}

// ---- reading -----------------------------------------------------------------------------------

/**
 * Keys a later phase added to the policy, with the value a config saved before it holds. EMPTY today
 * (the policy has the keys it was born with), and explicit on purpose: a generic fill from the
 * defaults would turn a stored `{}` into the defaults, which is the fall-back this file forbids.
 */
const ADDED_KEYS: readonly { path: readonly string[]; value: () => unknown }[] = []

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function fillAddedKeys(config: unknown): unknown {
  if (!isObject(config)) return config
  const out = structuredClone(config)
  for (const { path, value } of ADDED_KEYS) {
    let at: unknown = out
    for (const key of path.slice(0, -1)) at = isObject(at) ? at[key] : undefined
    const last = path.at(-1)
    if (isObject(at) && last !== undefined && at[last] === undefined) at[last] = value()
  }
  return out
}

const whole = (n: unknown, [lo, hi]: readonly [number, number] | readonly number[]): boolean =>
  typeof n === "number" && Number.isInteger(n) && n >= (lo ?? 0) && n <= (hi ?? 0)

/**
 * The counts the shape parse leaves to the rules (whole numbers in range). Not the ceiling rules: a
 * lowered ceiling clamps, it does not make a config unreadable.
 */
function budgetsReadable(p: PolicyConfig): boolean {
  return (
    whole(p.attempts.perItem, ATTEMPT_BOUNDS.perItem) &&
    whole(p.attempts.perDay, ATTEMPT_BOUNDS.perDay) &&
    whole(p.attempts.turnLimit, ATTEMPT_BOUNDS.turnLimit) &&
    whole(p.attempts.timeoutMinutes, ATTEMPT_BOUNDS.timeoutMinutes) &&
    whole(p.headroomReservePercent, HEADROOM_RESERVE_BOUNDS) &&
    whole(p.autoMerge.maxDiffLines, MAX_DIFF_LINES_BOUNDS) &&
    whole(p.flags.defaultAfterMinutes, DEFAULT_AFTER_MINUTES_BOUNDS)
  )
}

/** A stored config as a policy, or null when it is not one. */
function readableConfig(config: unknown): PolicyConfig | null {
  const parsed = parsePolicyShape(fillAddedKeys(config))
  return parsed.ok && budgetsReadable(parsed.policy) ? parsed.policy : null
}

interface StoredVersion {
  version: number
  config: unknown
  createdAt: Date
  createdBy: string
  note: string | null
}

async function newestVersion(db: Db): Promise<StoredVersion | null> {
  const [row] = await db
    .select()
    .from(autonomyPolicies)
    .orderBy(desc(autonomyPolicies.version))
    .limit(1)
  return row ?? null
}

/** The current policy, or `DEFAULT_POLICY` (a fresh copy a caller may change) at version 0. Throws `PolicyUnreadable`. */
export async function readPolicy(db: Db): Promise<{
  version: number
  policy: PolicyConfig
  updatedAt: Date | null
  updatedBy: string | null
}> {
  const row = await newestVersion(db)
  if (!row) {
    return { version: 0, policy: structuredClone(DEFAULT_POLICY), updatedAt: null, updatedBy: null }
  }
  // No row at version <= 0 is ever written; one found there is not trusted.
  if (!Number.isInteger(row.version) || row.version <= 0) {
    throw new PolicyUnreadable(`it is stored at version ${row.version}`, row.version)
  }
  const policy = readableConfig(row.config)
  if (!policy) {
    throw new PolicyUnreadable(
      `version ${row.version} does not match the policy shape`,
      row.version,
    )
  }
  return { version: row.version, policy, updatedAt: row.createdAt, updatedBy: row.createdBy }
}

// ---- the decisions' hash -----------------------------------------------------------------------

const canonical = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonical)
  if (isObject(v)) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical(v[k])]),
    )
  }
  return v
}

/** SHA-256 (hex) of the decisions as JSON with every object's keys sorted and arrays in order, so a flip shows. */
export function decisionsHash(decisions: FounderDecisions): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(decisions)))
    .digest("hex")
}

// ---- readiness unlocks -------------------------------------------------------------------------

/**
 * The unlock list a save is validated against and `get_autonomy_policy` shows: that of the repo (of
 * those that have results) with the fewest `reached` rows, ties by repo name. `repo` asks for one
 * (lower-cased). Null when no repo has results: every level above Open PR is locked. Newest result
 * per (repo, check) by `probed_at` then id, newest attestation by `attested_at` then id.
 */
export async function loadUnlocks(
  db: Db,
  decisions: FounderDecisions,
  now: Date,
  repo?: string,
): Promise<UnlockRow[] | null> {
  const only = repo?.toLowerCase()
  const results = await db
    .selectDistinctOn([readinessResults.repo, readinessResults.checkId])
    .from(readinessResults)
    .where(only === undefined ? undefined : eq(readinessResults.repo, only))
    .orderBy(
      readinessResults.repo,
      readinessResults.checkId,
      desc(readinessResults.probedAt),
      desc(readinessResults.id),
    )
  if (results.length === 0) return null
  const attestations = await db
    .selectDistinctOn([readinessAttestations.repo, readinessAttestations.checkId])
    .from(readinessAttestations)
    .where(only === undefined ? undefined : eq(readinessAttestations.repo, only))
    .orderBy(
      readinessAttestations.repo,
      readinessAttestations.checkId,
      desc(readinessAttestations.attestedAt),
      desc(readinessAttestations.id),
    )
  const repos = [...new Set(results.map((r) => r.repo))].sort()
  const lists = repos.map((name) => {
    const effective = {} as Record<ReadinessCheckId, EffectiveStatus>
    const attested = {} as Record<ReadinessCheckId, AttestationFacts | null>
    let journeys: { id: string; covered: boolean }[] = []
    for (const { id } of READINESS_CHECKS) {
      const probe = results.find((r) => r.repo === name && r.checkId === id)
      const attestation = attestations.find((a) => a.repo === name && a.checkId === id)
      const facts = attestation
        ? { attestedAt: attestation.attestedAt, expiresAt: attestation.expiresAt }
        : null
      attested[id] = facts
      effective[id] = effectiveStatus(
        id,
        probe ? { status: probe.status, probedAt: probe.probedAt } : null,
        facts,
        now,
      )
      if (id === "e2e_core_journeys" && probe?.data) journeys = probe.data.journeys
    }
    return computeUnlocks(unlockStatuses(effective, attested, now), journeys, decisions)
  })
  const reached = (rows: UnlockRow[]) => rows.filter((r) => r.state === "reached").length
  let best = lists[0]
  for (const list of lists) if (best && reached(list) < reached(best)) best = list
  return best ?? null
}

// ---- saving ------------------------------------------------------------------------------------

/** A founder's save: the one form Phase 5 builds. The input carries no actor and no system field. */
export interface FounderSave {
  baseVersion: number
  /**
   * An explicit opt-in to save over a stored version that does not read (`readPolicy` throws
   * `PolicyUnreadable`): it must equal that stored version, which `baseVersion` must equal too.
   * Without it a save over an unreadable version is refused as `policy_unreadable`. It is never a
   * way past validation: the policy is judged exactly as every other save's is.
   */
  replaceUnreadable?: number
  /** Whatever the caller sent: it is judged by `validatePolicy`, never by a shape check before it. */
  policy: unknown
  note?: string
  founderId: string
  decisions: FounderDecisions
  now: Date
  /** The caller's transaction: the policy lock is taken inside it and a refusal throws `PolicyRefused`. */
  tx?: Tx
  actor?: never
  system?: never
}

/** The sweep's save (Phase 7 Task 1 builds it; no operation can build one). Named here, refused until then. */
export interface SystemSave {
  actor: { type: "system"; id: "system:tuning" }
  note: string
  decisions: FounderDecisions
  now: Date
  tx?: Tx
  system:
    | { kind: "narrow"; changes: { path: string; before: unknown; after: unknown }[] }
    | {
        kind: "restore"
        experimentId: string
        fromVersion: number
        appliedVersion: number
        paths: string[]
      }
}

const POLICY_LOCK = sql`select pg_advisory_xact_lock(hashtext('hq.autonomy_policy'))`

const hasConstraint = (error: unknown, name: string): boolean => {
  for (let e: unknown = error, depth = 0; e && depth < 4; depth += 1) {
    if (!isObject(e)) return false
    const code = e.code
    const constraint = e.constraint ?? e.constraint_name
    if (code === "23505" && (constraint === name || String(e.message).includes(`"${name}"`))) {
      return true
    }
    e = e.cause
  }
  return false
}

/**
 * Insert one stored version. A primary-key conflict on the version (`autonomy_policies_pkey`: two
 * saves met the same version) is CONFLICT, whoever got there second. No row is written at a version
 * that is not a positive whole number.
 */
export async function insertPolicyVersion(
  tx: Db,
  row: {
    version: number
    config: PolicyConfig
    createdAt: Date
    createdBy: string
    note: string | null
  },
): Promise<void> {
  if (!Number.isInteger(row.version) || row.version <= 0) {
    throw new Error(`A policy version is a positive whole number, not ${row.version}`)
  }
  try {
    await tx.insert(autonomyPolicies).values(row)
  } catch (error) {
    if (hasConstraint(error, "autonomy_policies_pkey")) throw staleError(row.version - 1, error)
    throw error
  }
}

const staleError = (version: number, cause?: unknown) =>
  new AppError("CONFLICT", "The policy changed since you loaded it", {
    cause,
    hint: `It is at version ${version} now. Reload it and apply your change to that.`,
  })

/**
 * Save a policy as a new version (the founder form). One transaction under the policy advisory lock:
 * a stale `baseVersion` is CONFLICT (nothing else is written), the input is judged by
 * `validatePolicy` against `decisions` and the current readiness, nothing changed is BAD_REQUEST, and
 * the VALIDATED policy (never the input) is inserted as `current + 1` with a `policy_saved` row. A
 * refusal throws `PolicyRefused`; without `tx` this function audits it after its own rollback
 * (`auditPolicyRefusal`, which throws BAD_REQUEST); with `tx` the caller does, after its rollback.
 */
export async function savePolicy(
  db: Database,
  input: FounderSave | SystemSave,
): Promise<{ version: number; changes: PolicyChange[] }> {
  if (input.actor?.type === "system") {
    throw new AppError("BAD_REQUEST", "The system form of a policy save is not built yet", {
      hint: "Phase 7 adds it; no operation can reach it.",
    })
  }
  const save = input as FounderSave
  if (!Number.isInteger(save.baseVersion) || save.baseVersion < 0) {
    throw new AppError(
      "BAD_REQUEST",
      "baseVersion is the version you loaded: a whole number from 0",
    )
  }
  if (
    save.replaceUnreadable !== undefined &&
    (!Number.isInteger(save.replaceUnreadable) || save.replaceUnreadable < 0)
  ) {
    throw new AppError(
      "BAD_REQUEST",
      "replaceUnreadable is the stored version that does not read: a whole number from 0",
    )
  }
  const note = save.note?.trim() || null
  if (note !== null && note.length > MAX_NOTE_CHARS) {
    throw new AppError("BAD_REQUEST", `A note is at most ${MAX_NOTE_CHARS} characters`)
  }

  const run = async (tx: Tx) => {
    await tx.execute(POLICY_LOCK)
    const current = await newestVersion(tx)
    const version = current?.version ?? 0
    if (save.baseVersion !== version) throw staleError(version)
    // The stored version reads as `readPolicy` reads it: a row at version 0 or below is never trusted.
    const readable = !current
      ? structuredClone(DEFAULT_POLICY)
      : current.version > 0
        ? readableConfig(current.config)
        : null
    // Replacing an unreadable version is the founder's explicit act and names that very version; a
    // value naming any other version means the founder's picture is stale.
    if (save.replaceUnreadable !== undefined) {
      const unreadableVersion = readable ? null : version
      if (save.replaceUnreadable !== unreadableVersion) throw staleError(version)
    }
    if (!readable && save.replaceUnreadable === undefined) {
      throw new PolicyRefused({ reason: "policy_unreadable", violations: [], version })
    }
    const replacedUnreadable = readable ? null : version
    const unlocks = await loadUnlocks(tx, save.decisions, save.now)
    const checked = validatePolicy(save.policy, { decisions: save.decisions, unlocks })
    if (!checked.ok)
      throw new PolicyRefused({ reason: null, violations: checked.violations, version })
    // Over an unreadable version the change log's own baseline is the stored config as it is.
    const before = readable ?? (fillAddedKeys(current?.config) as PolicyConfig)
    const changes = diffPolicy(before, checked.policy)
    if (changes.length === 0 && replacedUnreadable === null) {
      throw new AppError("BAD_REQUEST", "Nothing changed: that is the policy already saved", {
        hint: `Version ${version} holds exactly this.`,
      })
    }
    // The next version is the one read under the lock, never baseVersion + 1.
    // (A version stored at 0 or below is never trusted and never counted from: the next is 1.)
    const next = Math.max(version + 1, 1)
    await insertPolicyVersion(tx, {
      version: next,
      config: checked.policy,
      createdAt: save.now,
      createdBy: save.founderId,
      note,
    })
    await insertAuditRow(tx, {
      kind: "policy_saved",
      actorType: "founder",
      actorId: save.founderId,
      message: note ?? undefined,
      detail: {
        decisionsHash: decisionsHash(save.decisions),
        paths: changes.slice(0, 50).map((c) => c.path),
        total: changes.length,
        ...(replacedUnreadable === null ? {} : { replacedUnreadable }),
      },
      policyVersion: next,
      now: save.now,
    })
    return { version: next, changes }
  }

  if (save.tx) return run(save.tx)
  try {
    return await db.transaction(run)
  } catch (error) {
    if (error instanceof PolicyRefused) {
      return auditPolicyRefusal(
        db,
        error,
        { type: "founder", id: save.founderId },
        { now: save.now },
      )
    }
    throw error
  }
}

// ---- the change log ----------------------------------------------------------------------------

export interface PolicyChangeRow {
  version: number
  at: Date
  /** A founder id, or `system:tuning`. */
  by: string
  note: string | null
  changes: PolicyChange[]
}

/** Every version with who, when, the note and what changed from the one before it (the defaults before version 1), newest first. */
export async function listPolicyChanges(
  db: Db,
  input: { cursor?: string; limit?: number } = {},
): Promise<{ changes: PolicyChangeRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20), 1), 50)
  const before = parseCursor(input.cursor)
  const rows = await db
    .select()
    .from(autonomyPolicies)
    .where(before === null ? undefined : lt(autonomyPolicies.version, before))
    .orderBy(desc(autonomyPolicies.version))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  let beforeLast: StoredVersion | undefined = rows[limit]
  if (last && !beforeLast && last.version > 1) {
    ;[beforeLast] = await db
      .select()
      .from(autonomyPolicies)
      .where(eq(autonomyPolicies.version, last.version - 1))
      .limit(1)
  }
  const configOf = (row: StoredVersion | undefined) =>
    fillAddedKeys(row?.config ?? DEFAULT_POLICY) as PolicyConfig
  return {
    changes: page.map((row, i) => {
      const prior = i + 1 < page.length ? page[i + 1] : beforeLast
      return {
        version: row.version,
        at: row.createdAt,
        by: row.createdBy,
        note: row.note,
        // no earlier row (version 1) reads as the defaults
        changes: diffPolicy(configOf(prior), configOf(row)),
      }
    }),
    nextCursor: rows.length > limit && last ? String(last.version) : null,
  }
}

// ---- what is enforced --------------------------------------------------------------------------

export const ENFORCEMENT_KEYS = [
  "attemptsPerItem",
  "attemptsPerDay",
  "autonomy",
  "turnLimit",
  "timeoutMinutes",
  "headroomReserve",
  "notifications",
  "sandboxTools",
] as const
export type EnforcementKey = (typeof ENFORCEMENT_KEYS)[number]

/**
 * Which settings hq (or the agent) enforces and which it only records. The attempt counts are
 * enforced at every door that creates an attempt. The class levels and the headroom reserve limit
 * `run_policy_dispatch` only, so they read `enforced` while that operation is registered and
 * `recorded` otherwise (the caller states which). The turn limit and the timeout read `recorded`:
 * eve has no turn cap and its timeout is an idle one. Notification rules and the sandbox allowlist
 * are recorded.
 */
export function buildEnforcement(
  policyDispatchRegistered: boolean,
): Record<EnforcementKey, "enforced" | "recorded"> {
  const dispatch = policyDispatchRegistered ? "enforced" : "recorded"
  return {
    attemptsPerItem: "enforced",
    attemptsPerDay: "enforced",
    autonomy: dispatch,
    turnLimit: "recorded",
    timeoutMinutes: "recorded",
    headroomReserve: dispatch,
    notifications: "recorded",
    sandboxTools: "recorded",
  }
}
