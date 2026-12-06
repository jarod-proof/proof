import { z } from "zod"

import { POLICY_AUDIT_KINDS } from "../../../src/db/schema"
import {
  ATTESTATION_DAYS,
  JOURNEY_ID_PATTERN,
  LEVELS,
  MAX_NOTE_CHARS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  SIGNAL_CLASSES,
} from "../../../src/policy/constants"
import { diffPolicy } from "../../../src/policy/diff"
import { DEFAULT_GUARDRAILS, GUARDRAIL_IDS, type GuardrailId } from "../../../src/policy/guardrails"
import { autopilotOf, effectiveLevel, evaluateMerge } from "../../../src/policy/evaluate"
import {
  computeUnlocks,
  effectiveStatus,
  READINESS_CHECKS,
  READINESS_GROUPS,
  SETUP_BRIEFS,
  suggestSetups,
  unlockStatuses,
} from "../../../src/policy/readiness"
import type {
  AttestationFacts,
  FounderDecisions,
  MergeFacts,
  PolicyConfig,
  ProbeStatus,
  ReadinessCheckId,
  SignalClass,
  UnlockRow,
} from "../../../src/policy/types"
import { filesKnown } from "../../../src/policy/tiers"
import { validatePolicy } from "../../../src/policy/validate"
import { itemRef } from "../../../src/operations/work-schemas"
import { displayId, parseWorkRef } from "../../../src/work/machine"
import type {
  AuditEventView,
  AutonomyPolicyView,
  MergeVerdictView,
  RepoReadinessView,
  WorkItemDetail,
} from "../api/schemas"
import type { FakeHqState } from "./fake-hq"

// The autonomy half of the fake of hq: the twelve routes the app calls (the policy, its validation,
// its save, the change log, the audit, the kill switch, the merge verdict and the readiness reads and
// founder writes), with hq's own order of refusals, hq's own input checks (the same zod pieces), the
// real pure engine for everything it decides (`validatePolicy`, `diffPolicy`, `effectiveLevel`,
// `autopilotOf`, the readiness maths) and the coherent change each write makes to every place that
// shows it (the policy, the log, the audit, the status, the readiness, the board).
//
// It never names what the founders decided: the decisions it needs are rebuilt from the `decisions`
// of its own state (what get_autonomy_policy says), so no fake can be more generous than a reply.
// The agent's routes (check_attempt_start, record_readiness_result) are NOT here: the app has no
// client method for them, so a call to one is a 404 and a violation.

type Env = {
  state: FakeHqState
  json: (status: number, body: unknown) => Response
  appError: (status: number, code: string, message: string, hint?: string) => Response
  /** A fixture or a call hq would never see: a FakeHqError, recorded when `record` (a request in flight). */
  fail: (message: string, record: boolean) => never
  /** The work fake's own create route: a request for a setup makes a work item as a founder does. */
  createItem: (body: Record<string, unknown>) => Response
}

export interface AutonomyRoute {
  write: boolean
  run: (search: URLSearchParams, body: Record<string, unknown>) => Response
}

/** How many attempts an item's detail lists (hq's own `ATTEMPTS_SHOWN`, newest first). */
const ATTEMPTS_SHOWN = 50

/** Every path of the autonomy and readiness operations, the agent's included. */
const AUTONOMY_PREFIXES = ["/v1/autonomy/", "/v1/readiness"]
export const isAutonomyPath = (path: string): boolean =>
  AUTONOMY_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix)) ||
  /^\/v1\/work-items\/[^/]+\/merge-verdict$/.test(path)

// ---- the strict shapes hq answers, key for key -------------------------------------------------
const iso = z.string().datetime()
const level = z.enum(LEVELS)
const perClass = <T extends z.ZodType>(value: T) =>
  z.strictObject(
    Object.fromEntries(SIGNAL_CLASSES.map((c) => [c, value])) as Record<SignalClass, T>,
  )
const enforcement = z.enum(["enforced", "recorded"])
const change = z.strictObject({
  path: z.string(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
})
const unlockStrict = z.strictObject({
  level: z.enum(["observe", "open_pr", "auto_merge_tier3", "auto_merge_tier2"]),
  state: z.enum(["reached", "partial", "locked"]),
  needs: z.string(),
  missing: z.array(z.string()),
  journeys: z.strictObject({ covered: z.number(), total: z.number() }).nullable(),
  blockedByDecision: z.boolean(),
})

export const policyConfigStrict = z.strictObject({
  autonomy: perClass(level),
  tiers: z.strictObject({
    tier1: z.strictObject({ paths: z.array(z.string()), checks: z.string() }),
    tier2: z.strictObject({
      paths: z.array(z.string()),
      journeys: z.array(
        z.strictObject({ id: z.string(), name: z.string(), paths: z.array(z.string()) }),
      ),
      checks: z.string(),
    }),
    tier3: z.strictObject({ checks: z.string() }),
  }),
  attempts: z.strictObject({
    perItem: z.number(),
    perDay: z.number(),
    turnLimit: z.number(),
    timeoutMinutes: z.number(),
  }),
  headroomReservePercent: z.number(),
  autoMerge: z.strictObject({ maxDiffLines: z.number() }),
  flags: z.strictObject({
    autoDispatch: z.boolean(),
    autoMergeByPolicy: z.boolean(),
    defaultAfterTimeout: z.boolean(),
    defaultAfterMinutes: z.number(),
  }),
  notifications: z.strictObject(
    Object.fromEntries(
      NOTIFICATION_EVENTS.map((e) => [e, z.enum(NOTIFICATION_CHANNELS)]),
    ) as Record<
      (typeof NOTIFICATION_EVENTS)[number],
      z.ZodEnum<{ push: "push"; digest: "digest"; off: "off" }>
    >,
  ),
  sandboxTools: z.array(z.string()),
  guardrails: z.strictObject(
    Object.fromEntries(
      GUARDRAIL_IDS.map((id) => [
        id,
        z.strictObject({
          kind: z.enum(["guardrail", "target"]),
          direction: z.enum(["max", "min"]),
          limit: z.number(),
        }),
      ]),
    ) as Record<
      GuardrailId,
      z.ZodObject<
        {
          kind: z.ZodEnum<{ guardrail: "guardrail"; target: "target" }>
          direction: z.ZodEnum<{ max: "max"; min: "min" }>
          limit: z.ZodNumber
        },
        z.core.$strict
      >
    >,
  ),
})

export const autonomyPolicyStrict = z.strictObject({
  version: z.number().int().min(0),
  policy: policyConfigStrict,
  updatedAt: iso.nullable(),
  updatedBy: z.string().nullable(),
  decisions: z.strictObject({
    levelCeiling: perClass(level),
    autoDispatch: z.boolean(),
    autoMerge: z.boolean(),
    defaultAfterTimeout: z.boolean(),
  }),
  decisionsHash: z.string().regex(/^[0-9a-f]{64}$/),
  neverAutoMerge: z.array(z.string()),
  pause: z.strictObject({
    paused: z.boolean(),
    since: iso.nullable(),
    by: z.string().nullable(),
    note: z.string().nullable(),
  }),
  autopilot: z.strictObject({ on: z.boolean(), reason: z.string() }),
  effective: perClass(
    z.strictObject({
      level,
      limitedBy: z.enum(["policy", "hard_ceiling", "founder_decision", "readiness"]).nullable(),
    }),
  ),
  unlocks: z.array(unlockStrict).nullable(),
  enforcement: z.strictObject({
    attemptsPerItem: enforcement,
    attemptsPerDay: enforcement,
    autonomy: enforcement,
    turnLimit: enforcement,
    timeoutMinutes: enforcement,
    headroomReserve: enforcement,
    notifications: enforcement,
    sandboxTools: enforcement,
  }),
})
export const validationStrict = z.strictObject({
  ok: z.boolean(),
  violations: z.array(z.strictObject({ path: z.string(), rule: z.string(), message: z.string() })),
})
const changeEntry = z.strictObject({
  version: z.number().int(),
  at: iso,
  by: z.string(),
  note: z.string().nullable(),
  changes: z.array(change),
})
export const changesStrict = z.strictObject({
  changes: z.array(changeEntry),
  nextCursor: z.string().nullable(),
})
const auditEvent = z.strictObject({
  seq: z.number().int(),
  at: iso,
  kind: z.string(),
  actorType: z.enum(["founder", "agent", "system", "policy"]),
  actorId: z.string(),
  subject: z.string().nullable(),
  reason: z.string().nullable(),
  message: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
})
export const auditStrict = z.strictObject({
  events: z.array(auditEvent),
  nextCursor: z.string().nullable(),
})
export const savedStrict = z.strictObject({ version: z.number().int(), changes: z.array(change) })
export const pauseStrict = z.strictObject({
  paused: z.literal(true),
  since: iso,
  by: z.string(),
  changed: z.boolean(),
})
export const resumeStrict = z.strictObject({ paused: z.literal(false), changed: z.boolean() })
export const mergeVerdictStrict = z.strictObject({
  itemId: z.string(),
  displayId: z.string().regex(/^FAC-\d+$/),
  signalClass: z.string(),
  requires: z.enum(["founder", "policy"]),
  tier: z.enum(["tier1", "tier2", "tier3"]),
  reasons: z.array(z.string()),
  pathsKnown: z.boolean(),
  autoMergeEnabled: z.boolean(),
  policyMerged: z.strictObject({ policyVersion: z.number().int(), at: iso }).nullable(),
})
const readinessCheckStrict = z.strictObject({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  finding: z.string().nullable(),
  status: z.enum(["pass", "partial", "missing", "unknown"]),
  source: z.enum(["probe", "attested", "none"]),
  evidence: z.array(z.string()),
  probedAt: iso.nullable(),
  attestedBy: z.string().nullable(),
  expiresAt: iso.nullable(),
  probeKind: z.string().nullable(),
  attestable: z.boolean(),
})
export const readinessStrict = z.strictObject({
  repos: z.array(
    z.strictObject({
      repo: z.string(),
      probedAt: iso.nullable(),
      passing: z.number().int(),
      total: z.literal(10),
      groups: z.array(
        z.strictObject({
          id: z.enum(["reproduce", "detect", "verify", "undo"]),
          name: z.string(),
          why: z.string(),
          checks: z.array(readinessCheckStrict),
        }),
      ),
      unlocks: z.array(unlockStrict),
      setups: z.array(
        z.strictObject({
          checkId: z.string(),
          journeyId: z.string().nullable(),
          title: z.string(),
          open: z.strictObject({ itemId: z.string(), displayId: z.string() }).nullable(),
        }),
      ),
      probeRequestedAt: iso.nullable(),
    }),
  ),
})
export const attestedStrict = z.strictObject({ expiresAt: iso })
export const probeRequestedStrict = z.strictObject({ requestedAt: iso })
export const setupStrict = z.strictObject({
  itemId: z.string(),
  displayId: z.string().regex(/^FAC-\d+$/),
  brief: z.string(),
  started: z.boolean(),
  dispatch: z.enum(["label", "claim"]),
  message: z.string().nullable(),
})

// ---- hq's limits and words ---------------------------------------------------------------------
const DAY_MS = 86_400_000
const repoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/name")
  .max(200)
const checkIds = READINESS_CHECKS.map((c) => c.id) as [ReadinessCheckId, ...ReadinessCheckId[]]
const checkIdEnum = z.enum(checkIds)
const CURSOR = /^[1-9]\d{0,15}$/
const GROUP_COPY: Record<(typeof READINESS_GROUPS)[number], { name: string; why: string }> = {
  reproduce: { name: "Can reproduce", why: "An agent that cannot reproduce a bug can only guess" },
  detect: { name: "Can detect", why: "Signals must point at the code" },
  verify: { name: "Can verify", why: "A fix is only done when something independent checks it" },
  undo: { name: "Can undo", why: "Every automatic change must be reversible" },
}
const cap = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max))
const trimmedNote = (note: string | undefined): string | null => note?.trim() || null

const inputs = {
  repoQuery: z.object({ repo: repoName.optional() }),
  validate: z.object({ policy: z.unknown().optional() }),
  update: z.object({
    baseVersion: z.number().int().min(0),
    policy: z.unknown().optional(),
    note: z.string().max(MAX_NOTE_CHARS).optional(),
    replaceUnreadable: z.number().int().min(0).optional(),
  }),
  note: z.object({ note: z.string().max(MAX_NOTE_CHARS).optional() }),
  changes: z.object({
    cursor: z.string().max(40).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  audit: z.object({
    kind: z.enum(POLICY_AUDIT_KINDS).optional(),
    cursor: z.string().max(40).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
  verdict: z.object({ itemId: itemRef }),
  attest: z.object({
    repo: repoName,
    checkId: checkIdEnum,
    note: z.string().min(1).max(300),
  }),
  probe: z.object({ repo: repoName }),
  setup: z.object({
    repo: repoName,
    checkId: checkIdEnum,
    journeyId: z.string().max(40).optional(),
  }),
}

/** The founders' decisions as the state's own reply says them (never an imported constant). */
function decisionsOf(view: AutonomyPolicyView): FounderDecisions {
  const d = view.decisions
  return {
    levelCeiling: d.levelCeiling,
    autoDispatch: { allowed: d.autoDispatch },
    autoMerge: { allowed: d.autoMerge, tiers: d.autoMerge ? ["tier3"] : [] },
    defaultAfterTimeout: { allowed: d.defaultAfterTimeout },
  }
}

const allUnknown = (): Record<ReadinessCheckId, ProbeStatus> =>
  Object.fromEntries(READINESS_CHECKS.map((c) => [c.id, "unknown"])) as Record<
    ReadinessCheckId,
    ProbeStatus
  >

/** A repo hq knows with no result, no attestation and no request: every check unknown. */
export function freshRepoReadiness(repo: string, decisions: FounderDecisions): RepoReadinessView {
  const statuses = allUnknown()
  return {
    repo,
    probedAt: null,
    passing: 0,
    total: 10,
    groups: READINESS_GROUPS.map((id) => ({
      id,
      ...GROUP_COPY[id],
      checks: READINESS_CHECKS.filter((c) => c.group === id).map((c) => ({
        id: c.id,
        name: c.name,
        detail: c.detail,
        finding: null,
        status: "unknown" as const,
        source: "none" as const,
        evidence: [],
        probedAt: null,
        attestedBy: null,
        expiresAt: null,
        probeKind: c.probe,
        attestable: c.attestable,
      })),
    })),
    unlocks: computeUnlocks(statuses, [], decisions),
    setups: suggestSetups(statuses, []).map((s) => ({ ...s, open: null })),
    probeRequestedAt: null,
  }
}

export function autonomyRoutes(env: Env) {
  const { state, json, appError } = env
  const nowIso = () => state.factoryStatus.now
  const invalid = (error: z.ZodError) => appError(400, "BAD_REQUEST", z.prettifyError(error))
  const bad = (message: string, hint?: string) => appError(400, "BAD_REQUEST", message, hint)
  const decisions = () => decisionsOf(state.autonomy)

  /** The fixtures the fake serves must be what hq returns: the strict shapes, and coherent. */
  function strict(record: boolean) {
    const fail = (message: string): never => env.fail(message, record)
    const policy = autonomyPolicyStrict.safeParse(state.autonomy)
    if (!policy.success) fail(`autonomy is not what hq returns: ${policy.error.message}`)
    const readiness = readinessStrict.safeParse(state.readiness)
    if (!readiness.success) fail(`readiness is not what hq returns: ${readiness.error.message}`)
    const changes = changesStrict.safeParse({ changes: state.policyChanges, nextCursor: null })
    if (!changes.success) fail(`policyChanges is not what hq returns: ${changes.error.message}`)
    const audit = auditStrict.safeParse({ events: state.audit, nextCursor: null })
    if (!audit.success) fail(`audit is not what hq returns: ${audit.error.message}`)
    for (const [id, verdict] of Object.entries(state.mergeVerdicts)) {
      if (!mergeVerdictStrict.safeParse(verdict).success) {
        fail(`mergeVerdicts[${id}] is not what hq returns`)
      }
    }
    // hq reads the pause from one place: the policy and the status never disagree.
    if (state.factoryStatus.autonomy.paused !== state.autonomy.pause.paused) {
      fail("factoryStatus.autonomy.paused and autonomy.pause.paused disagree: hq never sends both")
    }
  }

  // ---- what a write does to every place that shows it ----------------------------------------

  const nextSeq = () => (state.audit[0]?.seq ?? 0) + 1
  function audit(row: Omit<AuditEventView, "seq" | "at">) {
    state.audit = [{ seq: nextSeq(), at: nowIso(), ...row }, ...state.audit]
  }

  /** The unlock list `get_autonomy_policy` shows: the repo (of those with results) with the fewest reached. */
  function bestUnlocks(repo?: string): UnlockRow[] | null {
    const withResults = state.readiness.repos.filter(
      (r) => r.probedAt !== null && (repo === undefined || r.repo === repo.toLowerCase()),
    )
    let best: RepoReadinessView | undefined = withResults[0]
    const reached = (r: RepoReadinessView) => r.unlocks.filter((u) => u.state === "reached").length
    for (const r of withResults) if (best && reached(r) < reached(best)) best = r
    return best ? (structuredClone(best.unlocks) as UnlockRow[]) : null
  }

  /** What follows from the policy, the pause and the unlocks: the effective levels and autopilot. */
  function rederive() {
    const a = state.autonomy
    const d = decisions()
    const unlocks = bestUnlocks()
    a.unlocks = unlocks
    a.effective = Object.fromEntries(
      SIGNAL_CLASSES.map((cls) => [cls, effectiveLevel(cls, a.policy as PolicyConfig, d, unlocks)]),
    ) as AutonomyPolicyView["effective"]
    a.autopilot = autopilotOf(a.policy as PolicyConfig, d, a.pause.paused)
    state.factoryStatus = {
      ...state.factoryStatus,
      autonomy: { paused: a.pause.paused },
    }
  }

  /** A repo's unlocks again from what its checks now say, as `loadUnlocks` computes them. */
  function unlocksOf(view: RepoReadinessView): UnlockRow[] {
    const now = new Date(nowIso())
    const checks = view.groups.flatMap((g) => g.checks)
    const effective = Object.fromEntries(
      checks.map((c) => [c.id, { status: c.status, source: c.source }]),
    ) as Record<ReadinessCheckId, { status: ProbeStatus; source: "probe" | "attested" | "none" }>
    const attested = Object.fromEntries(
      checks.map((c) => [
        c.id,
        c.expiresAt === null
          ? null
          : ({
              attestedAt: new Date(Date.parse(c.expiresAt) - ATTESTATION_DAYS * DAY_MS),
              expiresAt: new Date(c.expiresAt),
            } satisfies AttestationFacts),
      ]),
    ) as Record<ReadinessCheckId, AttestationFacts | null>
    const found = view.unlocks.find((u) => u.level === "auto_merge_tier2")?.journeys ?? null
    const journeys = found
      ? Array.from({ length: found.total }, (_, i) => ({
          id: `journey-${i}`,
          covered: i < found.covered,
        }))
      : []
    return computeUnlocks(unlockStatuses(effective, attested, now), journeys, decisions())
  }

  const repoView = (repo: string) => state.readiness.repos.find((r) => r.repo === repo)
  const knownRepo = (repo: string) =>
    repoView(repo) !== undefined ||
    Object.values(state.workItems).some((i) => i.repo.toLowerCase() === repo)
  function ensureRepo(repo: string): RepoReadinessView {
    const existing = repoView(repo)
    if (existing) return existing
    const made = freshRepoReadiness(repo, decisions())
    state.readiness = {
      repos: [...state.readiness.repos, made].sort((a, b) => a.repo.localeCompare(b.repo)),
    }
    return made
  }

  // ---- the routes ------------------------------------------------------------------------------

  const readPolicy = (search: URLSearchParams): Response => {
    const parsed = inputs.repoQuery.safeParse({ repo: search.get("repo") ?? undefined })
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    // A stored version that does not read: hq fails closed with a 500 that names the version.
    const broken = state.autonomyUnreadable
    if (broken) {
      return appError(
        500,
        "INTERNAL",
        `The stored policy is unreadable: version ${broken.version} does not match the policy shape`,
        "A founder has to repair the stored policy; agents are refused until it reads again. " +
          `Save a repaired policy with baseVersion and replaceUnreadable both ${broken.version}.`,
      )
    }
    const repo = parsed.data.repo
    if (repo === undefined) return json(200, state.autonomy)
    // Asked for one repo: its own unlocks (null with no result), and what follows from them.
    const a = state.autonomy
    const unlocks = bestUnlocks(repo)
    return json(200, {
      ...a,
      unlocks,
      effective: Object.fromEntries(
        SIGNAL_CLASSES.map((cls) => [
          cls,
          effectiveLevel(cls, a.policy as PolicyConfig, decisions(), unlocks),
        ]),
      ),
    })
  }

  const validate = (body: Record<string, unknown>): Response => {
    const parsed = inputs.validate.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const result = validatePolicy(parsed.data.policy, {
      decisions: decisions(),
      unlocks: state.autonomy.unlocks as UnlockRow[] | null,
    })
    return json(
      200,
      result.ok
        ? { ok: true, violations: [] }
        : { ok: false, violations: result.violations.slice(0, 100) },
    )
  }

  const update = (body: Record<string, unknown>): Response => {
    const parsed = inputs.update.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const input = parsed.data
    const a = state.autonomy
    const note = trimmedNote(input.note)
    const broken = state.autonomyUnreadable
    // The version a save is made over: the stored one, readable or not.
    const stored = broken ? broken.version : a.version
    const stale = () =>
      appError(
        409,
        "CONFLICT",
        "The policy changed since you loaded it",
        `It is at version ${stored} now. Reload it and apply your change to that.`,
      )
    if (input.baseVersion !== stored) return stale()
    // Replacing an unreadable version names that very version; naming any other is a stale picture.
    if (
      input.replaceUnreadable !== undefined &&
      input.replaceUnreadable !== (broken?.version ?? null)
    ) {
      return stale()
    }
    if (broken && input.replaceUnreadable === undefined) {
      const headline = "Policy refused: policy_unreadable"
      audit({
        kind: "policy_refused",
        actorType: "founder",
        actorId: cap(state.user.id, 200),
        subject: null,
        reason: "policy_unreadable",
        message: headline,
        detail: { violations: [], total: 0 },
      })
      return bad(headline, "The stored policy has to be repaired before it can be saved over.")
    }
    const checked = validatePolicy(input.policy, {
      decisions: decisions(),
      unlocks: a.unlocks as UnlockRow[] | null,
    })
    if (!checked.ok) {
      const first = checked.violations[0]
      const more = checked.violations.length - 1
      const headline = first
        ? `Policy refused: ${cap(first.path, 100)}: ${cap(first.message, 200)}${more > 0 ? ` (+${more} more)` : ""}`
        : "Policy refused: refused"
      audit({
        kind: "policy_refused",
        actorType: "founder",
        actorId: cap(state.user.id, 200),
        subject: null,
        reason: null,
        message: cap(headline, 300),
        detail: {
          violations: checked.violations.slice(0, 20).map((v) => ({
            path: cap(v.path, 200),
            rule: v.rule,
            message: cap(v.message, 300),
          })),
          total: checked.violations.length,
        },
      })
      const lines = checked.violations
        .slice(0, 50)
        .map((v) => `${cap(v.path, 100)}: ${cap(v.message, 200)}`)
      if (checked.violations.length > 50) lines.push(`(+${checked.violations.length - 50} more)`)
      return bad(headline, lines.join("\n"))
    }
    // Over an unreadable version the baseline is the stored garbage, which has none of the keys
    // (hq diffs against it as it is): every leaf is a change with no `before`. The one key hq fills
    // when a stored version lacks it (the guardrails, as the defaults) is not a change. hq fills it
    // only for an object-shaped stored config (`fillAddedKeys` returns anything else as it is).
    const changes = diffPolicy(
      broken
        ? ({ guardrails: structuredClone(DEFAULT_GUARDRAILS) } as PolicyConfig)
        : (a.policy as PolicyConfig),
      checked.policy,
    )
    if (changes.length === 0 && !broken) {
      return bad(
        "Nothing changed: that is the policy already saved",
        `Version ${a.version} holds exactly this.`,
      )
    }
    const version = Math.max(stored + 1, 1)
    state.autonomyUnreadable = null
    a.version = version
    a.policy = checked.policy
    a.updatedAt = nowIso()
    a.updatedBy = state.user.id
    rederive()
    state.policyChanges = [
      { version, at: nowIso(), by: state.user.id, note, changes },
      ...state.policyChanges,
    ]
    audit({
      kind: "policy_saved",
      actorType: "founder",
      actorId: cap(state.user.id, 200),
      subject: null,
      reason: null,
      message: note === null ? null : cap(note, 300),
      detail: {
        decisionsHash: a.decisionsHash,
        paths: changes.slice(0, 50).map((c) => c.path),
        total: changes.length,
        ...(broken ? { replacedUnreadable: broken.version } : {}),
      },
    })
    return json(200, { version, changes })
  }

  /** A pause or a resume's audit row: the cut message and, when cut, the whole note. */
  const switchRow = (kind: "paused" | "resumed", note: string | null) =>
    audit({
      kind,
      actorType: "founder",
      actorId: cap(state.user.id, 200),
      subject: null,
      reason: null,
      message: note === null ? null : note.slice(0, 300),
      detail: note !== null && note.length > 300 ? { note } : null,
    })

  const pause = (body: Record<string, unknown>): Response => {
    const parsed = inputs.note.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const a = state.autonomy
    if (a.pause.paused && a.pause.since !== null && a.pause.by !== null) {
      return json(200, { paused: true, since: a.pause.since, by: a.pause.by, changed: false })
    }
    const note = trimmedNote(parsed.data.note)
    a.pause = { paused: true, since: nowIso(), by: state.user.id, note }
    switchRow("paused", note)
    rederive()
    return json(200, { paused: true, since: nowIso(), by: state.user.id, changed: true })
  }

  const resume = (body: Record<string, unknown>): Response => {
    const parsed = inputs.note.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const a = state.autonomy
    if (!a.pause.paused) return json(200, { paused: false, changed: false })
    switchRow("resumed", trimmedNote(parsed.data.note))
    a.pause = { paused: false, since: null, by: null, note: null }
    rederive()
    return json(200, { paused: false, changed: true })
  }

  const badCursor = () =>
    bad(
      "That cursor is not one this list gave",
      "Pass the nextCursor of the previous page unchanged.",
    )

  const listChanges = (search: URLSearchParams): Response => {
    const parsed = inputs.changes.safeParse(Object.fromEntries(search))
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const { cursor, limit } = parsed.data
    if (cursor !== undefined && !CURSOR.test(cursor)) return badCursor()
    const rows = [...state.policyChanges]
      .sort((a, b) => b.version - a.version)
      .filter((r) => cursor === undefined || r.version < Number(cursor))
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return json(200, {
      changes: page,
      nextCursor: rows.length > limit && last ? String(last.version) : null,
    })
  }

  const listAudit = (search: URLSearchParams): Response => {
    const parsed = inputs.audit.safeParse(Object.fromEntries(search))
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const { kind, cursor, limit } = parsed.data
    if (cursor !== undefined && !CURSOR.test(cursor)) return badCursor()
    const rows = [...state.audit]
      .sort((a, b) => b.seq - a.seq)
      .filter(
        (r) =>
          (kind === undefined || r.kind === kind) &&
          (cursor === undefined || r.seq < Number(cursor)),
      )
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return json(200, {
      events: page,
      nextCursor: rows.length > limit && last ? String(last.seq) : null,
    })
  }

  const findItem = (ref: string): WorkItemDetail | undefined => {
    const parsed = parseWorkRef(ref)
    if (parsed?.kind === "id") {
      const id = Object.keys(state.workItems).find(
        (k) => k.toLowerCase() === parsed.id.toLowerCase(),
      )
      return id ? state.workItems[id] : undefined
    }
    if (parsed?.kind === "number") {
      return Object.values(state.workItems).find((i) => i.number === parsed.number)
    }
    return undefined
  }
  /** Items a readiness setup made: their class is readiness_setup. */
  const setupItems = new Set<string>()

  const mergeVerdict = (ref: string): Response => {
    const parsed = inputs.verdict.safeParse({ itemId: ref })
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const item = findItem(parsed.data.itemId)
    if (!item) return appError(404, "NOT_FOUND", "Work item not found")
    const stored: MergeVerdictView | undefined = state.mergeVerdicts[item.id]
    if (stored) return json(200, stored)
    return json(200, computedVerdict(item))
  }

  /** An item a readiness setup made: the fake's own memory, or hq's `setup_requested` audit row. */
  const isSetupItem = (itemId: string): boolean =>
    setupItems.has(itemId) ||
    state.audit.some((r) => r.kind === "setup_requested" && r.subject === itemId)

  /**
   * hq's verdict for an item with no stored one, from the item itself and by hq's own rules
   * (`buildMergeVerdict`, data/enforce.ts): the newest fix of the current cycle, the pull request's
   * file count, head, checks and size, the reviewer's verdict and head, the state's own policy,
   * decisions and unlocks, then the real `evaluateMerge` and `filesKnown`. It never invents a tier.
   * What the detail cannot carry (more attempts than it lists; the reviewed head of a fix with no reviewer) is a
   * FakeHqError, not a guess.
   */
  function computedVerdict(item: WorkItemDetail): MergeVerdictView {
    const pr = item.pullRequest
    const fix = item.attemptList
      .filter((a) => a.kind === "fix" && a.cycle === item.cycle)
      .sort((x, y) => y.number - x.number)[0]
    // the detail lists the newest 50 attempts: a full list with no fix in it may hide one hq reads
    if (!fix && item.attemptList.length >= ATTEMPTS_SHOWN) {
      return env.fail(
        `${item.displayId}'s detail lists its newest ${ATTEMPTS_SHOWN} attempts and no fix of the ` +
          "current cycle: the fake cannot tell whether hq would find one, so it gives no verdict",
        true,
      )
    }
    // hq stores the reviewed head on EVERY finished fix (data/attempts.ts), but the detail shows it only
    // inside `reviewer`, which exists only with a verdict. A finished fix with no reviewer on a PR hides
    // a head that decides the answer when the count matches (tier and paths known) or auto-merge is
    // decided (head_changed): the fake cannot work it out, so it refuses rather than say Tier 1.
    if (
      pr &&
      fix &&
      fix.status === "finished" &&
      fix.reviewer === null &&
      ((pr.files !== null && fix.files.length === pr.files) || decisions().autoMerge.allowed)
    ) {
      return env.fail(
        `${item.displayId}'s fix ${fix.number} finished with no reviewer and the item has a pull ` +
          "request: hq stores that fix's reviewed head but the detail does not show it, so the fake " +
          "cannot work out the verdict",
        true,
      )
    }
    const reviewedHeadSha = fix?.reviewer?.headSha ?? null
    // a file list counts only when the PR's count equals the fix's list and the reviewed head is its head
    const complete = (): string[] | null => {
      if (!pr || !fix || pr.files === null) return null
      if (reviewedHeadSha === null || reviewedHeadSha !== pr.headSha) return null
      return fix.files.length === pr.files ? [...fix.files] : null
    }
    const paths = complete()
    const fileCount = pr?.files ?? null
    const checks = pr?.checks ?? []
    const policy = state.autonomy.policy as PolicyConfig
    const facts: MergeFacts = {
      signalClass: (isSetupItem(item.id) ? "readiness_setup" : item.source) as SignalClass,
      paused: state.autonomy.pause.paused,
      factsFrom: "hq_rows",
      paths,
      fileCount,
      reviewedHeadSha,
      headSha: pr?.headSha ?? "",
      ciAllPassed: checks.length > 0 && checks.every((c) => c.state === "passed"),
      reviewerVerdict: fix?.reviewer?.verdict ?? null,
      diffLines:
        pr && pr.additions !== null && pr.deletions !== null ? pr.additions + pr.deletions : null,
    }
    const verdict = evaluateMerge(facts, policy, decisions(), bestUnlocks(item.repo))
    return {
      itemId: item.id,
      displayId: displayId(item.number),
      signalClass: facts.signalClass,
      requires: verdict.requires,
      tier: verdict.tier,
      reasons: verdict.reasons,
      pathsKnown: filesKnown({ paths, fileCount }),
      autoMergeEnabled:
        decisions().autoMerge.allowed === true && policy.flags.autoMergeByPolicy === true,
      policyMerged: null,
    }
  }

  const readReadiness = (search: URLSearchParams): Response => {
    const parsed = inputs.repoQuery.safeParse({ repo: search.get("repo") ?? undefined })
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const repo = parsed.data.repo?.toLowerCase()
    return json(200, {
      repos:
        repo === undefined
          ? state.readiness.repos
          : state.readiness.repos.filter((r) => r.repo === repo),
    })
  }

  const attest = (body: Record<string, unknown>): Response => {
    const parsed = inputs.attest.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const repo = parsed.data.repo.toLowerCase()
    const check = READINESS_CHECKS.find((c) => c.id === parsed.data.checkId)
    if (!check) return bad("That is not a readiness check")
    if (!check.attestable) {
      return bad(
        `"${check.name}" cannot be attested`,
        "Only a probe of the repo's own files can show it.",
      )
    }
    if (parsed.data.note.trim().length === 0) return bad("note must not be empty", "note")
    if (!knownRepo(repo)) return bad("hq does not know this repo")
    const view = ensureRepo(repo)
    const at = new Date(nowIso())
    const expiresAt = new Date(at.getTime() + ATTESTATION_DAYS * DAY_MS)
    const row = view.groups.flatMap((g) => g.checks).find((c) => c.id === check.id)
    if (row) {
      // What the check reads now, by hq's own rule: a fresh probe pass or missing still wins.
      const probe =
        row.probedAt === null
          ? null
          : {
              status: row.source === "probe" ? row.status : ("partial" as const),
              probedAt: new Date(row.probedAt),
            }
      const effective = effectiveStatus(check.id, probe, { attestedAt: at, expiresAt }, at)
      row.status = effective.status
      row.source = effective.source
      row.attestedBy = state.user.id
      row.expiresAt = expiresAt.toISOString()
    }
    view.passing = view.groups.flatMap((g) => g.checks).filter((c) => c.status === "pass").length
    view.unlocks = view.probedAt === null ? view.unlocks : unlocksOf(view)
    rederive()
    audit({
      kind: "readiness_attested",
      actorType: "founder",
      actorId: cap(state.user.id, 200),
      subject: repo,
      reason: null,
      message: `Attested "${check.name}"`,
      detail: { checkId: check.id, expiresAt: expiresAt.toISOString() },
    })
    return json(200, { expiresAt: expiresAt.toISOString() })
  }

  const probeRequest = (body: Record<string, unknown>): Response => {
    const parsed = inputs.probe.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const repo = parsed.data.repo.toLowerCase()
    // The request is what makes a repo known before it has any work.
    const view = ensureRepo(repo)
    view.probeRequestedAt ??= nowIso()
    return json(200, { requestedAt: view.probeRequestedAt })
  }

  const setup = (body: Record<string, unknown>): Response => {
    const parsed = inputs.setup.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const repo = parsed.data.repo.toLowerCase()
    const checkId = parsed.data.checkId
    const check = READINESS_CHECKS.find((c) => c.id === checkId)
    const makeBrief = SETUP_BRIEFS[checkId]
    if (!check || !makeBrief) {
      return bad(
        `There is no setup for "${check?.name ?? checkId}"`,
        "Only a gap an agent can close has one.",
      )
    }
    const journeyId = parsed.data.journeyId ?? null
    if (checkId === "e2e_core_journeys") {
      if (journeyId === null || !JOURNEY_ID_PATTERN.test(journeyId)) {
        return bad("A journey id is a lowercase slug of at most 40 characters")
      }
    } else if (journeyId !== null) {
      return bad(`"${check.name}" has no journey`)
    }
    const brief = makeBrief(journeyId)
    if (!knownRepo(repo)) return bad("hq does not know this repo")
    const view = ensureRepo(repo)
    const entry = view.setups.find((s) => s.checkId === checkId && s.journeyId === journeyId)
    // A journey the latest results do not list (an uncovered one is a suggestion) is not offered.
    if (journeyId !== null && !entry) {
      return bad("That journey is not in the latest results", "Ask for a probe first.")
    }
    if (entry?.open) {
      return appError(
        409,
        "CONFLICT",
        `A setup for this is already open: ${entry.open.displayId}`,
        "Stop that work item to ask again.",
      )
    }
    if (state.workBoard.dispatch !== "label") {
      return env.fail("the fake serves a readiness setup in label mode only", true)
    }
    const made = env.createItem({ title: `Readiness setup: ${check.name}`, body: brief, repo })
    if (made.status !== 200) return made
    const created = Object.values(state.workItems).sort((x, y) => y.number - x.number)[0]
    if (!created) return env.fail("the work fake made no item for a readiness setup", true)
    setupItems.add(created.id)
    if (entry) entry.open = { itemId: created.id, displayId: created.displayId }
    audit({
      kind: "setup_requested",
      actorType: "founder",
      actorId: cap(state.user.id, 200),
      subject: created.id,
      reason: null,
      message: `Requested a setup for "${check.name}"`,
      detail: { repo, checkId, journeyId },
    })
    const note =
      `Creating this item starts nothing. To start the work, open a GitHub issue in ${repo} ` +
      "with the brief above as its text and add the agent:build label."
    return json(200, {
      itemId: created.id,
      displayId: created.displayId,
      brief: `${brief}\n\n---\n${note}`,
      started: false,
      dispatch: "label",
      message: note,
    })
  }

  /** Match a method and path to a route; `null` is a path hq has no route for (or the agent's own). */
  function match(method: string, path: string): AutonomyRoute | null {
    let m: RegExpExecArray | null
    if (method === "GET") {
      const reads: Record<string, (search: URLSearchParams) => Response> = {
        "/v1/autonomy/policy": readPolicy,
        "/v1/autonomy/policy/changes": listChanges,
        "/v1/autonomy/audit": listAudit,
        "/v1/readiness": readReadiness,
      }
      const read = reads[path]
      if (read) return { write: false, run: (search) => read(search) }
      if ((m = /^\/v1\/work-items\/([^/]+)\/merge-verdict$/.exec(path))) {
        const ref = decodeURIComponent(m[1] ?? "")
        return { write: false, run: () => mergeVerdict(ref) }
      }
      return null
    }
    if (method !== "POST") return null
    const writes: Record<string, (body: Record<string, unknown>) => Response> = {
      "/v1/autonomy/policy/validation": validate,
      "/v1/autonomy/policy": update,
      "/v1/autonomy/pause": pause,
      "/v1/autonomy/resume": resume,
      "/v1/readiness/attestations": attest,
      "/v1/readiness/probe-requests": probeRequest,
      "/v1/readiness/setups": setup,
    }
    const write = writes[path]
    // validate_autonomy_policy is a read by the permissions that decide who may call it, but a POST:
    // it needs a trusted Origin like every other POST of a session.
    return write ? { write: true, run: (_search, body) => write(body) } : null
  }

  return { match, strict }
}
