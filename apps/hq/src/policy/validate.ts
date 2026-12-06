// The policy validator: the shape is parsed with a strict zod tree, then the rules run and every
// violation is collected (ordered by path). No saved config can exceed what the founders decided, so
// the screen can narrow but never widen. Pure.
import { z } from "zod"

import {
  ATTEMPT_BOUNDS,
  DEFAULT_AFTER_MINUTES_BOUNDS,
  GUARDRAIL_LIMIT_BOUNDS,
  HARD_CEILING,
  HEADROOM_RESERVE_BOUNDS,
  JOURNEY_ID_PATTERN,
  KNOWN_SANDBOX_TOOLS,
  LEVELS,
  levelIndex,
  MAX_DIFF_LINES_BOUNDS,
  NEVER_AUTO_MERGE_GLOBS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  SIGNAL_CLASSES,
} from "./constants"
import { matchesGlob } from "./glob"
import { DEFAULT_GUARDRAILS, GUARDRAIL_IDS } from "./guardrails"
import { unlockReached } from "./readiness"
import type {
  FounderDecisions,
  PolicyConfig,
  UnlockRow,
  ValidationResult,
  Violation,
  ViolationRule,
} from "./types"

// Caps that keep a hostile or broken config small; a founder never gets near them.
const PATH_ENTRY_MAX = 300
const PATH_LIST_MAX = 200
const JOURNEYS_MAX = 50
const TEXT_MAX = 500

function buildSchema(strict: boolean) {
  const obj = <T extends z.ZodRawShape>(shape: T): z.ZodObject<T> =>
    strict ? z.strictObject(shape) : z.object(shape)
  const pathList = z.array(z.string().min(1).max(PATH_ENTRY_MAX)).max(PATH_LIST_MAX)
  const level = z.enum(LEVELS)
  const channel = z.enum(NOTIFICATION_CHANNELS)
  return obj({
    autonomy: obj(Object.fromEntries(SIGNAL_CLASSES.map((c) => [c, level]))),
    tiers: obj({
      tier1: obj({ paths: pathList, checks: z.string().max(TEXT_MAX) }),
      tier2: obj({
        paths: pathList,
        journeys: z
          .array(
            obj({
              id: z.string().regex(JOURNEY_ID_PATTERN),
              name: z.string().min(1).max(100),
              paths: pathList,
            }),
          )
          .max(JOURNEYS_MAX),
        checks: z.string().max(TEXT_MAX),
      }),
      tier3: obj({ checks: z.string().max(TEXT_MAX) }),
    }),
    attempts: obj({
      perItem: z.number(),
      perDay: z.number(),
      turnLimit: z.number(),
      timeoutMinutes: z.number(),
    }),
    headroomReservePercent: z.number(),
    autoMerge: obj({ maxDiffLines: z.number() }),
    flags: obj({
      autoDispatch: z.boolean(),
      autoMergeByPolicy: z.boolean(),
      defaultAfterTimeout: z.boolean(),
      defaultAfterMinutes: z.number(),
    }),
    notifications: obj(Object.fromEntries(NOTIFICATION_EVENTS.map((e) => [e, channel]))),
    sandboxTools: z.array(z.string()).max(PATH_LIST_MAX),
    // Only `limit` is tunable: kind and direction are pinned to each id's default, so a save can
    // never invert a guardrail. The limit's range is a rule (below), like the other counts.
    guardrails: obj(
      Object.fromEntries(
        GUARDRAIL_IDS.map((id) => [
          id,
          obj({
            kind: z.literal(DEFAULT_GUARDRAILS[id].kind),
            direction: z.literal(DEFAULT_GUARDRAILS[id].direction),
            limit: z.number(),
          }),
        ]),
      ),
    ),
  })
}

// zod's output of the dynamic tree is looser than PolicyConfig; the tree above is built from the
// same vocabulary constants, and the tests pin the key set.
const asPolicy = (data: unknown): PolicyConfig => data as PolicyConfig

/** The strict shape tree. Exported so a test can walk it: the key set is pinned there. */
export const POLICY_SHAPE = buildSchema(true)
const STRICT = POLICY_SHAPE
const STRIP = buildSchema(false)

/** The strict shape parse alone, with no ceiling rules: a lowered ceiling clamps, only a broken shape is unreadable. */
export function parsePolicyShape(
  input: unknown,
): { ok: true; policy: PolicyConfig } | { ok: false } {
  const r = STRICT.safeParse(input)
  return r.success ? { ok: true, policy: asPolicy(r.data) } : { ok: false }
}

const joinPath = (parts: readonly PropertyKey[]): string => parts.map(String).join(".")

function shapeViolations(issues: readonly z.core.$ZodIssue[]): Violation[] {
  const out: Violation[] = []
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        const path = joinPath([...issue.path, key])
        out.push({ path, rule: "unknown_key", message: `${path} is not a policy setting` })
      }
    } else {
      const path = joinPath(issue.path) || "policy"
      out.push({
        path,
        rule: "invalid_shape",
        message: `${path} is missing or is not the kind of value the policy expects`,
      })
    }
  }
  return out
}

const inRange = (n: number, [lo, hi]: readonly [number, number]): boolean =>
  Number.isInteger(n) && n >= lo && n <= hi

/** A guardrail limit: a finite number in [lo, hi], not necessarily whole. */
export const guardrailLimitInRange = (n: unknown, [lo, hi]: readonly [number, number]): boolean =>
  typeof n === "number" && Number.isFinite(n) && n >= lo && n <= hi

function rules(
  policy: PolicyConfig,
  ctx: { decisions: FounderDecisions; unlocks: UnlockRow[] | null },
): Violation[] {
  const out: Violation[] = []
  const add = (path: string, rule: ViolationRule, message: string) =>
    out.push({ path, rule, message })
  const { decisions, unlocks } = ctx

  // Levels: the hard ceiling first, then the founders' ceiling, then readiness.
  for (const cls of SIGNAL_CLASSES) {
    const level = policy.autonomy[cls]
    if (levelIndex(level) > levelIndex(HARD_CEILING[cls])) {
      add(
        `autonomy.${cls}`,
        "level_above_hard_ceiling",
        `${cls} can never go above ${HARD_CEILING[cls]}, whatever is decided`,
      )
    } else if (levelIndex(level) > levelIndex(decisions.levelCeiling[cls])) {
      add(
        `autonomy.${cls}`,
        "level_above_founder_ceiling",
        `The founders have decided ${cls} up to ${decisions.levelCeiling[cls]}, not ${level}`,
      )
    } else if (level === "auto_merge" && !unlockReached(unlocks, "auto_merge_tier3")) {
      add(
        `autonomy.${cls}`,
        "level_above_readiness",
        `${cls} cannot be auto_merge until the repo's readiness unlocks auto-merge`,
      )
    }
  }

  // Flags need their decision. A decision that lists tier 2 is itself out of bounds in this phase
  // (tier 2's readiness is agent-reported), so it refuses every config at the auto-merge flag.
  if ((decisions.autoMerge.tiers as string[]).includes("tier2")) {
    add(
      "flags.autoMergeByPolicy",
      "flag_without_decision",
      "The auto-merge decision lists tier2, which this phase never allows",
    )
  } else if (policy.flags.autoMergeByPolicy && !decisions.autoMerge.allowed) {
    add(
      "flags.autoMergeByPolicy",
      "flag_without_decision",
      "The founders have not decided auto-merge",
    )
  }
  if (policy.flags.autoDispatch && !decisions.autoDispatch.allowed) {
    add(
      "flags.autoDispatch",
      "flag_without_decision",
      "The founders have not decided that agents may start attempts on their own",
    )
  }
  if (policy.flags.defaultAfterTimeout && !decisions.defaultAfterTimeout.allowed) {
    add(
      "flags.defaultAfterTimeout",
      "flag_without_decision",
      "The founders have not decided that a default answer may apply after a timeout",
    )
  }

  // Counts and minutes.
  const ranged: [string, number, readonly [number, number]][] = [
    ["attempts.perItem", policy.attempts.perItem, ATTEMPT_BOUNDS.perItem],
    ["attempts.perDay", policy.attempts.perDay, ATTEMPT_BOUNDS.perDay],
    ["attempts.turnLimit", policy.attempts.turnLimit, ATTEMPT_BOUNDS.turnLimit],
    ["attempts.timeoutMinutes", policy.attempts.timeoutMinutes, ATTEMPT_BOUNDS.timeoutMinutes],
    ["headroomReservePercent", policy.headroomReservePercent, HEADROOM_RESERVE_BOUNDS],
    ["autoMerge.maxDiffLines", policy.autoMerge.maxDiffLines, MAX_DIFF_LINES_BOUNDS],
    ["flags.defaultAfterMinutes", policy.flags.defaultAfterMinutes, DEFAULT_AFTER_MINUTES_BOUNDS],
  ]
  for (const [path, value, [lo, hi]] of ranged) {
    if (!inRange(value, [lo, hi])) {
      add(path, "budget_out_of_range", `${path} is a whole number from ${lo} to ${hi}`)
    }
  }

  // Guardrail limits: a number in the id's range (not whole: attemptsPerFix is 1.5).
  for (const id of GUARDRAIL_IDS) {
    const [lo, hi] = GUARDRAIL_LIMIT_BOUNDS[id]
    if (!guardrailLimitInRange(policy.guardrails[id].limit, [lo, hi])) {
      add(
        `guardrails.${id}.limit`,
        "budget_out_of_range",
        `guardrails.${id}.limit is a number from ${lo} to ${hi}`,
      )
    }
  }

  // Sandbox tools: only the known ones, each once.
  const known: readonly string[] = KNOWN_SANDBOX_TOOLS
  const seen = new Set<string>()
  policy.sandboxTools.forEach((tool, i) => {
    if (!known.includes(tool)) {
      add(
        `sandboxTools.${i}`,
        "sandbox_tool_unknown",
        `${JSON.stringify(tool)} is not a sandbox tool hq knows`,
      )
    } else if (seen.has(tool)) {
      add(`sandboxTools.${i}`, "duplicate", `${tool} is listed more than once`)
    }
    seen.add(tool)
  })

  // Journeys: a repeated id would let one row stand for another.
  const ids = new Set<string>()
  policy.tiers.tier2.journeys.forEach((j, i) => {
    if (ids.has(j.id))
      add(`tiers.tier2.journeys.${i}.id`, "duplicate", `Journey ${j.id} is listed more than once`)
    ids.add(j.id)
  })

  // A tier 2 entry may not sit in a lower tier: read as a path string, it must not match a
  // never-auto-merge glob or a tier 1 entry. A wider glob (`apps/**`) is accepted: tierOf lets the
  // most restrictive tier win at runtime.
  const lower = [...NEVER_AUTO_MERGE_GLOBS, ...policy.tiers.tier1.paths]
  const inLowerTier = (entry: string) => lower.some((g) => g === entry || matchesGlob(entry, g))
  policy.tiers.tier2.paths.forEach((entry, i) => {
    if (inLowerTier(entry)) {
      add(
        `tiers.tier2.paths.${i}`,
        "path_in_lower_tier",
        `${entry} is a tier 1 path and cannot be tier 2`,
      )
    }
  })
  policy.tiers.tier2.journeys.forEach((journey, ji) => {
    journey.paths.forEach((entry, i) => {
      if (inLowerTier(entry)) {
        add(
          `tiers.tier2.journeys.${ji}.paths.${i}`,
          "path_in_lower_tier",
          `${entry} is a tier 1 path and cannot be tier 2`,
        )
      }
    })
  })

  return out
}

const byPath = (a: Violation, b: Violation): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0

/**
 * Parses the shape, then applies every rule and collects all violations, ordered by path. `unlocks`
 * null counts as locked. Returns a fresh policy object on success.
 */
export function validatePolicy(
  input: unknown,
  ctx: { decisions: FounderDecisions; unlocks: UnlockRow[] | null },
): ValidationResult {
  const strict = STRICT.safeParse(input)
  if (strict.success) {
    const violations = rules(asPolicy(strict.data), ctx)
    return violations.length === 0
      ? { ok: true, policy: asPolicy(strict.data) }
      : { ok: false, violations: violations.sort(byPath) }
  }
  const shape = shapeViolations(strict.error.issues)
  // Only unknown keys wrong: the rules still run on the rest, so every violation comes back at once.
  if (strict.error.issues.every((i) => i.code === "unrecognized_keys")) {
    const stripped = STRIP.safeParse(input)
    if (stripped.success) {
      shape.push(...rules(asPolicy(stripped.data), ctx))
    }
  }
  return { ok: false, violations: shape.sort(byPath) }
}
