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
import { desc, eq, gte, lt, sql } from "drizzle-orm"

import {
  autonomyPolicies,
  experiments,
  readinessAttestations,
  readinessResults,
} from "../db/schema"
import {
  ATTEMPT_BOUNDS,
  DEFAULT_AFTER_MINUTES_BOUNDS,
  GUARDRAIL_LIMIT_BOUNDS,
  HEADROOM_RESERVE_BOUNDS,
  MAX_DIFF_LINES_BOUNDS,
  MAX_NOTE_CHARS,
  SYSTEM_SAVE_MAX_PATHS,
} from "../policy/constants"
import { DEFAULT_POLICY } from "../policy/defaults"
import { diffPolicy } from "../policy/diff"
import { DEFAULT_GUARDRAILS, GUARDRAIL_IDS } from "../policy/guardrails"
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
import { guardrailLimitInRange, parsePolicyShape, validatePolicy } from "../policy/validate"
import { classifyChange, isSystemSavePath, valuesEqual } from "../policy/widening"
import { LIVE_EXPERIMENT_STATUSES } from "../tuning/constants"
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
 * Keys a later phase added to the policy, with the value a config saved before it holds. Explicit on
 * purpose: a generic fill from the defaults would turn a stored `{}` into the defaults, which is the
 * fall-back this file forbids. A key is filled only when it is ABSENT: a stored `null` or a partial
 * `guardrails` stays unreadable. Only reading fills a key; a save's input must carry it (the shape
 * requires it), so a body from an older client can never reset a founder-tightened limit.
 */
const ADDED_KEYS: readonly { path: readonly string[]; value: () => unknown }[] = [
  { path: ["guardrails"], value: () => structuredClone(DEFAULT_GUARDRAILS) },
]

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
    whole(p.flags.defaultAfterMinutes, DEFAULT_AFTER_MINUTES_BOUNDS) &&
    GUARDRAIL_IDS.every((id) =>
      guardrailLimitInRange(p.guardrails[id].limit, GUARDRAIL_LIMIT_BOUNDS[id]),
    )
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

/**
 * The tuning sweep's save: it narrows, or restores the paths of an experiment it ended. It carries no
 * `founderId`, `baseVersion` or `policy`: inside the policy lock it builds the new config itself (the
 * current one with only the listed leaves replaced), so a caller cannot widen by handing in a config.
 * No operation builds one (`update_autonomy_policy` forwards no actor or system field), and only the
 * sweep's data file may (a source scan pins it).
 */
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

/** The advisory lock every policy save takes first; the race tests name it to hold it. */
export const POLICY_LOCK_KEY = "hq.autonomy_policy"
const POLICY_LOCK = sql`select pg_advisory_xact_lock(hashtext(${POLICY_LOCK_KEY}))`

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
 * Save a policy as a new version. The founder form (`FounderSave`): one transaction under the policy
 * advisory lock: a stale `baseVersion` is CONFLICT (nothing else is written), the input is judged by
 * `validatePolicy` against `decisions` and the current readiness, nothing changed is BAD_REQUEST, and
 * the VALIDATED policy (never the input) is inserted as `current + 1` with a `policy_saved` row. A
 * refusal throws `PolicyRefused`; without `tx` this function audits it after its own rollback
 * (`auditPolicyRefusal`, which throws BAD_REQUEST); with `tx` the caller does, after its rollback.
 *
 * The system form (`SystemSave`) is `saveAsSystem`: it can only narrow or restore, it never audits
 * a refusal (the caller does, after its own commit), and a founder input that carries an `actor` or
 * `system` key is refused rather than read as a founder's.
 */
export async function savePolicy(
  db: Database,
  input: FounderSave | SystemSave,
): Promise<{ version: number; changes: PolicyChange[] }> {
  // Decided on the keys, not on a value inside them: types are erased, so a malformed system form
  // is refused by saveAsSystem and can never fall through to the founder path (and its audit).
  const raw: Record<string, unknown> = { ...input }
  if (raw.actor !== undefined || raw.system !== undefined) {
    return saveAsSystem(db, input as SystemSave)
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

// ---- reading a path at a version ---------------------------------------------------------------

const SYSTEM_ACTOR = { type: "system", id: "system:tuning" } as const

function readAt(config: unknown, path: string): unknown {
  let at: unknown = config
  for (const key of path.split(".")) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return at
}

/** `config` with the leaf at `path` replaced; false when the path does not lead to a leaf. */
function setAt(config: Record<string, unknown>, path: string, value: unknown): boolean {
  const keys = path.split(".")
  const last = keys.pop()
  let at: unknown = config
  for (const key of keys) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return false
    at = at[key]
  }
  if (last === undefined || !isObject(at) || !Object.hasOwn(at, last)) return false
  at[last] = value
  return true
}

async function versionRow(db: Db, version: number): Promise<StoredVersion | null> {
  const [row] = await db
    .select()
    .from(autonomyPolicies)
    .where(eq(autonomyPolicies.version, version))
    .limit(1)
  return row ?? null
}

/** A stored version's config as it reads (a key added later filled), version 0 as the defaults. */
const configOfVersion = (row: StoredVersion | null, version: number): unknown =>
  version === 0 ? DEFAULT_POLICY : row ? fillAddedKeys(row.config) : undefined

/**
 * The value of the leaf `path` in version `version` (0 is the defaults, a stored version lacking a
 * later key reads as the defaults for it); undefined when that version or that path does not exist.
 */
export async function policyValueAt(db: Db, version: number, path: string): Promise<unknown> {
  if (!Number.isInteger(version) || version < 0) return undefined
  const config = configOfVersion(version === 0 ? null : await versionRow(db, version), version)
  return config === undefined ? undefined : readAt(config, path)
}

/** A change at `changed` touches `path` when it is that leaf or one on the way to it (the root "" is every path). */
const touches = (changed: string, path: string): boolean =>
  changed === "" ||
  changed === path ||
  changed.startsWith(`${path}.`) ||
  path.startsWith(`${changed}.`)

/**
 * The versions after `afterVersion` whose diff (against the version just before them) contains the
 * path, oldest first, with who saved each. A path changed and changed back appears twice.
 */
export async function policyPathHistory(
  db: Db,
  path: string,
  afterVersion: number,
): Promise<{ version: number; by: string }[]> {
  const from = Math.max(Number.isInteger(afterVersion) ? afterVersion : 0, 0)
  // The version at `from` is only the baseline of the first row after it.
  const rows = await db
    .select()
    .from(autonomyPolicies)
    .where(gte(autonomyPolicies.version, Math.max(from, 1)))
    .orderBy(autonomyPolicies.version)
  const out: { version: number; by: string }[] = []
  let prior: unknown
  const first = rows[0]
  if (first && first.version > from) {
    prior = configOfVersion(
      first.version - 1 > 0 ? await versionRow(db, first.version - 1) : null,
      first.version - 1,
    )
  }
  for (const row of rows) {
    const config = fillAddedKeys(row.config)
    if (row.version > from) {
      // A version or a predecessor that is missing or is not an object (a stored string or number,
      // which a founder repairs with `replaceUnreadable`) cannot be compared leaf by leaf: it counts
      // as touching EVERY path, as does the repair after it. `diffPolicy` records such a change at
      // the root path "", which `touches` also treats as every path.
      const opaque = !isObject(prior) || !isObject(config)
      const [before, after] = [prior as PolicyConfig, config as PolicyConfig]
      if (opaque || diffPolicy(before, after).some((c) => touches(c.path, path))) {
        out.push({ version: row.version, by: row.createdBy })
      }
    }
    prior = config
  }
  return out
}

// ---- the system form ---------------------------------------------------------------------------

/** One invalid_shape violation naming the failed condition: no new refusal vocabulary exists. */
const systemRefusal = (version: number | null, path: string, message: string): PolicyRefused =>
  new PolicyRefused({
    reason: null,
    violations: [{ path, rule: "invalid_shape", message }],
    ...(version === null ? {} : { version }),
  })

const SYSTEM_KEYS = new Set(["actor", "note", "decisions", "now", "tx", "system"])

/** Checks the form at run time (types are erased): exactly what `SystemSave` declares, nothing else. */
function checkSystemForm(input: SystemSave): { note: string } {
  const raw: Record<string, unknown> = { ...input }
  const refuse = (message: string) => systemRefusal(null, "system", message)
  for (const key of Object.keys(raw)) {
    if (raw[key] !== undefined && !SYSTEM_KEYS.has(key)) {
      throw refuse(`A system save has no ${key} (it builds the policy itself)`)
    }
  }
  const actor = raw.actor
  if (
    !isObject(actor) ||
    Object.keys(actor).length !== 2 ||
    actor.type !== SYSTEM_ACTOR.type ||
    actor.id !== SYSTEM_ACTOR.id
  ) {
    throw refuse("A system save is made by system:tuning and nobody else")
  }
  if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime())) {
    throw refuse("A system save carries the time it is made")
  }
  const note = typeof input.note === "string" ? input.note.trim() : ""
  if (note === "" || note.length > MAX_NOTE_CHARS) {
    throw refuse(`A system save carries a note of 1 to ${MAX_NOTE_CHARS} characters`)
  }
  const system: unknown = raw.system
  if (!isObject(system) || (system.kind !== "narrow" && system.kind !== "restore")) {
    throw refuse("A system save is a narrow or a restore")
  }
  return { note }
}

/** What a verified system save will change: the leaves to set, each with the value it must hold now. */
interface SystemPlan {
  kind: "narrow" | "restore"
  experimentId?: string
  set: { path: string; current: unknown; value: unknown; applied?: unknown; original?: unknown }[]
}

function planNarrow(
  system: Extract<SystemSave["system"], { kind: "narrow" }>,
  readable: PolicyConfig,
  version: number,
): SystemPlan {
  const changes: unknown = system.changes
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > SYSTEM_SAVE_MAX_PATHS) {
    throw systemRefusal(
      version,
      "system.changes",
      `A narrow names 1 to ${SYSTEM_SAVE_MAX_PATHS} paths`,
    )
  }
  const seen = new Set<string>()
  const set: SystemPlan["set"] = []
  for (const change of changes as unknown[]) {
    if (!isObject(change) || typeof change.path !== "string") {
      throw systemRefusal(version, "system.changes", "A change is { path, before, after }")
    }
    const { path } = change
    if (seen.has(path)) throw systemRefusal(version, path, `${path} is named twice`)
    seen.add(path)
    if (!isSystemSavePath(path)) {
      throw systemRefusal(version, path, `${path} is not a setting the system may change`)
    }
    const current = readAt(readable, path)
    if (!valuesEqual(current, change.before)) {
      throw systemRefusal(version, path, `${path} is no longer what the change started from`)
    }
    if (classifyChange({ path, before: change.before, after: change.after }) !== "narrows") {
      throw systemRefusal(version, path, `${path} would not be narrower: only a founder widens`)
    }
    set.push({ path, current, value: change.after })
  }
  return { kind: "narrow", set }
}

async function planRestore(
  tx: Tx,
  system: Extract<SystemSave["system"], { kind: "restore" }>,
  readable: PolicyConfig,
  version: number,
): Promise<SystemPlan> {
  const { experimentId, fromVersion, appliedVersion, paths } = system
  const refuse = (path: string, message: string) => systemRefusal(version, path, message)
  if (typeof experimentId !== "string" || experimentId.length < 1 || experimentId.length > 200) {
    throw refuse("system.experimentId", "A restore names the experiment it ends")
  }
  if (
    !Number.isInteger(fromVersion) ||
    fromVersion < 0 ||
    !Number.isInteger(appliedVersion) ||
    appliedVersion !== fromVersion + 1
  ) {
    throw refuse("system.appliedVersion", "The applied version must be the one after fromVersion")
  }
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > SYSTEM_SAVE_MAX_PATHS) {
    throw refuse("system.paths", `A restore names 1 to ${SYSTEM_SAVE_MAX_PATHS} paths`)
  }
  const appliedRow = await versionRow(tx, appliedVersion)
  const fromRow = fromVersion === 0 ? null : await versionRow(tx, fromVersion)
  if (!appliedRow || (fromVersion > 0 && !fromRow)) {
    throw refuse("system.appliedVersion", "The versions a restore names are not both stored")
  }
  if (appliedRow.createdBy.startsWith("system:")) {
    throw refuse("system.appliedVersion", "The applied version was not made by a founder")
  }
  const fromConfig = configOfVersion(fromRow, fromVersion)
  const appliedConfig = configOfVersion(appliedRow, appliedVersion)
  const seen = new Set<string>()
  const set: SystemPlan["set"] = []
  for (const path of paths as unknown[]) {
    if (typeof path !== "string" || !isSystemSavePath(path)) {
      throw refuse("system.paths", `${String(path)} is not a setting the system may change`)
    }
    if (seen.has(path)) throw refuse(path, `${path} is named twice`)
    seen.add(path)
    const original = readAt(fromConfig, path)
    const applied = readAt(appliedConfig, path)
    if (original === undefined || applied === undefined || valuesEqual(original, applied)) {
      throw refuse(path, `${path} did not change in the applied version`)
    }
    // A version after the applied one that touches the path, a founder's or a restore's and back
    // again, means the current value is no longer what the experiment set.
    const later = await policyPathHistory(tx, path, appliedVersion)
    if (later.length > 0) {
      throw refuse(path, `${path} was changed again in version ${later[0]?.version}`)
    }
    const current = readAt(readable, path)
    if (!valuesEqual(current, applied)) {
      throw refuse(path, `${path} is not what the applied version set`)
    }
    set.push({ path, current, value: original, applied, original })
  }

  // The versions alone cannot tell an experiment's save from any other founder save, so the restore
  // also needs the live row the sweep says it is ending: the experiment's own status, versions,
  // paths and stored values. Last, so every refusal above keeps its own message.
  const [exp] = await tx.select().from(experiments).where(eq(experiments.id, experimentId))
  if (!exp) throw refuse("system.experimentId", "No experiment has that id")
  if (!LIVE_EXPERIMENT_STATUSES.some((s) => s === exp.status)) {
    throw refuse(
      "system.experimentId",
      `That experiment is ${exp.status}: only a live one can be restored`,
    )
  }
  if (exp.baseVersion !== fromVersion || exp.appliedVersion !== appliedVersion) {
    throw refuse(
      "system.appliedVersion",
      "The experiment's versions are not the ones named by the restore",
    )
  }
  for (const { path, applied, original } of set) {
    const change = exp.changes.find((c) => c.path === path)
    if (!change) throw refuse(path, `${path} is not one of the experiment's paths`)
    if (!valuesEqual(change.after, applied)) {
      throw refuse(path, `${path}: the experiment's stored after differs from the applied version`)
    }
    if (!valuesEqual(change.before, original)) {
      throw refuse(
        path,
        `${path}: the experiment's stored before differs from the version it restores to`,
      )
    }
  }
  return { kind: "restore", experimentId, set }
}

/**
 * The system form of `savePolicy`: one transaction under the policy lock, the config built here
 * from the current one with only the listed leaves replaced (never from the caller), then judged by
 * `validatePolicy` like a founder's save. A refusal is a `PolicyRefused` thrown before any write and
 * never audited here (with or without `tx`): the caller audits it after its own commit or rollback.
 * A narrow needs every path in `SYSTEM_SAVE_PATHS`, `classifyChange` saying `narrows` and the current
 * value equal to `before`. A restore needs the policy versions to say that the path was last set by
 * the founder version `appliedVersion` (= `fromVersion + 1`) and not touched since, then sets it
 * back to its value at `fromVersion`. The restore also reads the live `experiments` row it names
 * (status, base and applied version, paths, each `before` and `after`), because versions alone cannot
 * tell an experiment's save from any other founder save: a founder's own newest save is never undone.
 */
async function saveAsSystem(
  db: Database,
  input: SystemSave,
): Promise<{ version: number; changes: PolicyChange[] }> {
  const { note } = checkSystemForm(input)
  const system = input.system

  const run = async (tx: Tx) => {
    await tx.execute(POLICY_LOCK)
    const current = await newestVersion(tx)
    const version = current?.version ?? 0
    const readable = !current
      ? structuredClone(DEFAULT_POLICY)
      : current.version > 0
        ? readableConfig(current.config)
        : null
    if (!readable) {
      throw systemRefusal(
        version,
        "system",
        "The stored policy does not read: a founder repairs it",
      )
    }
    const plan =
      system.kind === "narrow"
        ? planNarrow(system, readable, version)
        : await planRestore(tx, system, readable, version)

    const next: Record<string, unknown> = { ...structuredClone(readable) }
    for (const { path, value } of plan.set) {
      if (!setAt(next, path, structuredClone(value))) {
        throw systemRefusal(version, path, `${path} is not a setting of the policy`)
      }
    }
    const unlocks = await loadUnlocks(tx, input.decisions, input.now)
    const checked = validatePolicy(next, { decisions: input.decisions, unlocks })
    if (!checked.ok) {
      throw new PolicyRefused({ reason: null, violations: checked.violations, version })
    }
    // The diff is exactly the listed leaves, each really changed: nothing else moved, nothing is a no-op.
    const changes = diffPolicy(readable, checked.policy)
    const named = plan.set.map((s) => s.path).sort()
    if (
      changes.length !== named.length ||
      !changes.every((c, i) => c.path === named[i]) ||
      changes.some(
        (c) => !plan.set.some((s) => s.path === c.path && valuesEqual(s.current, c.before)),
      )
    ) {
      throw systemRefusal(version, "system", "The save would change more or less than it names")
    }
    const nextVersion = Math.max(version + 1, 1)
    await insertPolicyVersion(tx, {
      version: nextVersion,
      config: checked.policy,
      createdAt: input.now,
      createdBy: SYSTEM_ACTOR.id,
      note,
    })
    await insertAuditRow(tx, {
      kind: "policy_saved",
      actorType: "system",
      actorId: SYSTEM_ACTOR.id,
      message: note,
      detail: {
        system: plan.kind,
        ...(plan.experimentId === undefined ? {} : { experimentId: plan.experimentId }),
        paths: changes.map((c) => c.path),
      },
      policyVersion: nextVersion,
      now: input.now,
    })
    return { version: nextVersion, changes }
  }

  return input.tx ? run(input.tx) : db.transaction(run)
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
