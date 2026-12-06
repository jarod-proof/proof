import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  ATTEMPT_BOUNDS,
  ATTESTATION_DAYS,
  GUARDRAIL_LIMIT_BOUNDS,
  HARD_CEILING,
  KNOWN_SANDBOX_TOOLS,
  LEVELS,
  MAX_NOTE_CHARS,
  MAX_POLICY_DISPATCH_PER_RUN,
  NEVER_AUTO_MERGE_GLOBS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  PARTIAL_ONLY_CHECKS,
  PROBE_FRESH_DAYS,
  PUSH_REFUSED_EXEMPT,
  PUSH_REFUSED_GLOBS,
  SECRET_BEARING_GLOBS,
  SIGNAL_CLASSES,
  SYSTEM_SAVE_MAX_PATHS,
  SYSTEM_SAVE_PATHS,
  TIER_IDS,
} from "./constants"
import { DEFAULT_POLICY } from "./defaults"
import { evaluateMerge } from "./evaluate"
import { FOUNDER_DECISIONS } from "./founder-decisions"
import { SIGNAL_SOURCES } from "../work/machine"
import type { FounderDecisions } from "./types"
import { validatePolicy } from "./validate"

// What the founders decided, written out a second time. Flipping FOUNDER_DECISIONS needs a deliberate
// second edit here, and a founder's own words recorded first (Phase 5 Global Constraints).
const DECIDED = {
  levelCeiling: {
    github_issue: "open_pr",
    ci_failure: "open_pr",
    manual: "open_pr",
    sentry: "open_pr",
    posthog: "open_pr",
    readiness_setup: "open_pr",
  },
  autoDispatch: { allowed: false },
  autoMerge: { allowed: false, tiers: [] },
  defaultAfterTimeout: { allowed: false },
}

// The canonical form of a decisions object: JSON with every object's keys sorted, then sha-256.
// Task 3's `decisionsHash` must compute exactly this.
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    )
  }
  return v
}
const hashOf = (v: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(v)))
    .digest("hex")

describe("FOUNDER_DECISIONS", () => {
  it("equals the literal the founders decided", () => {
    expect(FOUNDER_DECISIONS).toStrictEqual(DECIDED)
  })

  it("every class is at open_pr and nothing wider is decided", () => {
    for (const cls of SIGNAL_CLASSES) expect(FOUNDER_DECISIONS.levelCeiling[cls]).toBe("open_pr")
    expect(FOUNDER_DECISIONS.autoDispatch.allowed).toBe(false)
    expect(FOUNDER_DECISIONS.autoMerge).toEqual({ allowed: false, tiers: [] })
    expect(FOUNDER_DECISIONS.defaultAfterTimeout.allowed).toBe(false)
  })

  it("is frozen all the way down, so no code can flip it at runtime", () => {
    expect(Object.isFrozen(FOUNDER_DECISIONS)).toBe(true)
    expect(Object.isFrozen(FOUNDER_DECISIONS.levelCeiling)).toBe(true)
    expect(Object.isFrozen(FOUNDER_DECISIONS.autoDispatch)).toBe(true)
    expect(Object.isFrozen(FOUNDER_DECISIONS.autoMerge)).toBe(true)
    expect(Object.isFrozen(FOUNDER_DECISIONS.autoMerge.tiers)).toBe(true)
    expect(Object.isFrozen(FOUNDER_DECISIONS.defaultAfterTimeout)).toBe(true)
    expect(() => {
      ;(FOUNDER_DECISIONS.autoDispatch as { allowed: boolean }).allowed = true
    }).toThrow(TypeError)
    expect(FOUNDER_DECISIONS.autoDispatch.allowed).toBe(false)
  })

  it("its hash is pinned (the canonical key-sorted JSON, sha-256)", () => {
    expect(hashOf(DECIDED)).toBe("b4db50d3991f9454d86de162a8ec78504baad2344f562e64e46bdc03e34a11dc")
    expect(hashOf(FOUNDER_DECISIONS)).toBe(hashOf(DECIDED))
    // the hash moves with the content: a flipped copy has another one
    expect(hashOf({ ...DECIDED, autoDispatch: { allowed: true } })).not.toBe(hashOf(DECIDED))
  })

  it("a decision listing tier2 fails validatePolicy and evaluateMerge (tier_not_allowed)", () => {
    const bad: FounderDecisions = {
      ...FOUNDER_DECISIONS,
      autoMerge: { allowed: true, tiers: ["tier2"] },
    }
    const v = validatePolicy(DEFAULT_POLICY, { decisions: bad, unlocks: null })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.violations.map((x) => x.rule)).toEqual(["flag_without_decision"])
    const merge = evaluateMerge(
      {
        signalClass: "github_issue",
        paused: false,
        factsFrom: "github",
        paths: ["README.md"],
        fileCount: 1,
        reviewedHeadSha: "a",
        headSha: "a",
        ciAllPassed: true,
        reviewerVerdict: "approve",
        diffLines: 1,
      },
      {
        ...structuredClone(DEFAULT_POLICY),
        flags: { ...DEFAULT_POLICY.flags, autoMergeByPolicy: true },
      },
      bad,
      null,
    )
    expect(merge.requires).toBe("founder")
    expect(merge.reasons).toContain("tier_not_allowed")
  })
})

describe("the pinned limits", () => {
  it("HARD_CEILING: auto_merge for every class but readiness_setup, which is open_pr", () => {
    expect(HARD_CEILING).toStrictEqual({
      github_issue: "auto_merge",
      ci_failure: "auto_merge",
      manual: "auto_merge",
      sentry: "auto_merge",
      posthog: "auto_merge",
      readiness_setup: "open_pr",
    })
    expect(HARD_CEILING.readiness_setup).toBe("open_pr")
    expect(Object.isFrozen(HARD_CEILING)).toBe(true)
  })

  it("the vocabulary", () => {
    expect([...LEVELS]).toEqual(["observe", "open_pr", "auto_merge"])
    expect([...SIGNAL_SOURCES]).toEqual([
      "github_issue",
      "ci_failure",
      "manual",
      "sentry",
      "posthog",
    ])
    expect([...SIGNAL_CLASSES]).toEqual([
      "github_issue",
      "ci_failure",
      "manual",
      "sentry",
      "posthog",
      "readiness_setup",
    ])
    expect([...TIER_IDS]).toEqual(["tier1", "tier2", "tier3"])
    expect([...NOTIFICATION_EVENTS]).toEqual([
      "tier1_approval",
      "guardrail_tripped",
      "factory_silent",
      "question_no_default",
      "everything_else",
    ])
    expect([...NOTIFICATION_CHANNELS]).toEqual(["push", "digest", "off"])
    expect([...KNOWN_SANDBOX_TOOLS]).toEqual([
      "Read",
      "Grep",
      "Edit",
      "Write",
      "Bash(pnpm test *)",
      "Bash(git *)",
      "Sentry MCP, read only",
      "PostHog MCP, read only",
    ])
  })

  it("the bounds and counts", () => {
    expect(ATTEMPT_BOUNDS).toStrictEqual({
      perItem: [1, 10],
      perDay: [1, 200],
      turnLimit: [1, 200],
      timeoutMinutes: [1, 120],
    })
    expect(GUARDRAIL_LIMIT_BOUNDS).toStrictEqual({
      changeFailRate: [0, 100],
      reworkRate: [0, 100],
      failedRecovery: [0, 10080],
      attemptsPerFix: [0, 10],
      stillResolved24h: [0, 100],
    })
    expect(ATTESTATION_DAYS).toBe(30)
    expect(PROBE_FRESH_DAYS).toBe(7)
    expect(MAX_POLICY_DISPATCH_PER_RUN).toBe(3)
    expect(MAX_NOTE_CHARS).toBe(500)
    expect([...PARTIAL_ONLY_CHECKS]).toEqual(["feature_flags", "seeded_data", "source_maps"])
  })

  it("the paths a system save may name are exactly the plan's candidate paths, and no more", () => {
    // Phase 7 plan, I27 EXPERIMENT_PATHS_RULE: autonomy.<LADDER_CLASS> (github_issue, ci_failure,
    // sentry, posthog) | attempts.{perItem,perDay,turnLimit,timeoutMinutes} | headroomReservePercent
    // | autoMerge.maxDiffLines. Task 7's isCandidatePath must accept exactly these.
    expect([...SYSTEM_SAVE_PATHS].sort()).toEqual(
      [
        "autonomy.github_issue",
        "autonomy.ci_failure",
        "autonomy.sentry",
        "autonomy.posthog",
        "attempts.perItem",
        "attempts.perDay",
        "attempts.turnLimit",
        "attempts.timeoutMinutes",
        "headroomReservePercent",
        "autoMerge.maxDiffLines",
      ].sort(),
    )
    for (const path of [
      "autonomy.manual",
      "autonomy.readiness_setup",
      "notifications.everything_else",
      "guardrails.changeFailRate.limit",
      "tiers.tier1.paths",
      "flags.autoDispatch",
      "sandboxTools",
    ]) {
      expect(SYSTEM_SAVE_PATHS.includes(path), path).toBe(false)
    }
    expect(Object.isFrozen(SYSTEM_SAVE_PATHS)).toBe(true)
    expect(SYSTEM_SAVE_MAX_PATHS).toBe(3)
  })

  it("NEVER_AUTO_MERGE_GLOBS is exactly these 22, in this order (founders may only add)", () => {
    expect([...NEVER_AUTO_MERGE_GLOBS]).toEqual([
      "payments/**",
      "**/payments/**",
      "**/billing/**",
      "auth/**",
      "**/auth/**",
      "packages/auth/**",
      "packages/env/**",
      "**/migrations/**",
      "**/drizzle/**",
      "**/*.sql",
      "**/.env*",
      "**/*secret*",
      "**/*.pem",
      "**/*.key",
      "apps/hq/**",
      "apps/agent/**",
      "factory/**",
      ".github/**",
      ".github",
      "e2e/acceptance/**",
      "baseline.toml",
      "lefthook.yml",
    ])
    expect(NEVER_AUTO_MERGE_GLOBS).toHaveLength(22)
    expect(Object.isFrozen(NEVER_AUTO_MERGE_GLOBS)).toBe(true)
  })

  it("the secret-bearing, push-refused and exempt lists", () => {
    expect([...SECRET_BEARING_GLOBS]).toEqual([
      ".github/**",
      ".github",
      "**/.env*",
      "**/*.pem",
      "**/*.key",
      "**/*secret*",
    ])
    expect([...PUSH_REFUSED_GLOBS]).toEqual([".github/**", ".github", "**/.env*"])
    expect([...PUSH_REFUSED_EXEMPT]).toEqual([
      "**/.env.example",
      "**/.env.sample",
      "**/.env.template",
    ])
    for (const list of [SECRET_BEARING_GLOBS, PUSH_REFUSED_GLOBS, PUSH_REFUSED_EXEMPT]) {
      expect(Object.isFrozen(list)).toBe(true)
    }
  })
})

describe("DEFAULT_POLICY", () => {
  it("is the observe-only default, written out", () => {
    expect(DEFAULT_POLICY).toStrictEqual({
      autonomy: {
        github_issue: "observe",
        ci_failure: "observe",
        manual: "observe",
        sentry: "observe",
        posthog: "observe",
        readiness_setup: "observe",
      },
      tiers: {
        tier1: { paths: [], checks: "e2e plus targeted lower-level tests." },
        tier2: {
          paths: [],
          journeys: [],
          checks:
            "e2e, plus one regression test per fix at the lowest level that reproduces the bug.",
        },
        tier3: { checks: "No pre-merge tests. The verification window catches problems." },
      },
      attempts: { perItem: 3, perDay: 40, turnLimit: 60, timeoutMinutes: 20 },
      headroomReservePercent: 0,
      autoMerge: { maxDiffLines: 200 },
      flags: {
        autoDispatch: false,
        autoMergeByPolicy: false,
        defaultAfterTimeout: false,
        defaultAfterMinutes: 25,
      },
      notifications: {
        tier1_approval: "push",
        guardrail_tripped: "push",
        factory_silent: "push",
        question_no_default: "push",
        everything_else: "digest",
      },
      sandboxTools: [
        "Read",
        "Grep",
        "Edit",
        "Write",
        "Bash(pnpm test *)",
        "Bash(git *)",
        "Sentry MCP, read only",
        "PostHog MCP, read only",
      ],
      guardrails: {
        changeFailRate: { kind: "guardrail", direction: "max", limit: 10 },
        reworkRate: { kind: "guardrail", direction: "max", limit: 10 },
        failedRecovery: { kind: "target", direction: "max", limit: 15 },
        attemptsPerFix: { kind: "target", direction: "max", limit: 1.5 },
        stillResolved24h: { kind: "guardrail", direction: "min", limit: 85 },
      },
    })
  })

  it("attempts.perItem is the literal 3 (the agent pins its own MAX_ATTEMPTS_PER_ITEM to it)", () => {
    expect(DEFAULT_POLICY.attempts.perItem).toBe(3)
  })

  it("its check texts claim no auto-revert and no feature flag", () => {
    for (const t of [
      DEFAULT_POLICY.tiers.tier1,
      DEFAULT_POLICY.tiers.tier2,
      DEFAULT_POLICY.tiers.tier3,
    ]) {
      expect(t.checks).not.toMatch(/revert/i)
      expect(t.checks).not.toMatch(/flag/i)
    }
  })

  it("is frozen all the way down and passes validation under the shipped decisions", () => {
    expect(Object.isFrozen(DEFAULT_POLICY)).toBe(true)
    expect(Object.isFrozen(DEFAULT_POLICY.autonomy)).toBe(true)
    expect(Object.isFrozen(DEFAULT_POLICY.sandboxTools)).toBe(true)
    expect(Object.isFrozen(DEFAULT_POLICY.guardrails)).toBe(true)
    expect(Object.isFrozen(DEFAULT_POLICY.guardrails.changeFailRate)).toBe(true)
    expect(Object.isFrozen(DEFAULT_POLICY.tiers.tier2.journeys)).toBe(true)
    expect(validatePolicy(DEFAULT_POLICY, { decisions: FOUNDER_DECISIONS, unlocks: null }).ok).toBe(
      true,
    )
  })

  it("holds exactly the known sandbox tools, as a copy", () => {
    expect(DEFAULT_POLICY.sandboxTools).toEqual([...KNOWN_SANDBOX_TOOLS])
    expect(DEFAULT_POLICY.sandboxTools).not.toBe(KNOWN_SANDBOX_TOOLS)
  })
})

// The engine is pure: it reads no clock, makes no call and touches no file. Phase 4's machine pattern.
describe("the engine is pure", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url))
  const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  const ALLOWED_PACKAGES = new Set(["zod", "@proof/errors"])

  it("has the ten modules of the task and Phase 7's two (guardrails, widening)", () => {
    expect(sources.sort()).toEqual(
      [
        "constants.ts",
        "defaults.ts",
        "diff.ts",
        "evaluate.ts",
        "founder-decisions.ts",
        "glob.ts",
        "guardrails.ts",
        "readiness.ts",
        "tiers.ts",
        "types.ts",
        "validate.ts",
        "widening.ts",
      ].sort(),
    )
  })

  for (const file of sources) {
    it(`${file} imports only zod, @proof/errors, work/machine and its siblings`, () => {
      const text = readFileSync(`${dir}${file}`, "utf8")
      const specs = [...text.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1] ?? "")
      for (const spec of specs) {
        const ok = spec.startsWith("./") || spec === "../work/machine" || ALLOWED_PACKAGES.has(spec)
        expect(ok, `${file} imports ${spec}`).toBe(true)
      }
      expect(text).not.toMatch(
        /\bDate\.now\b|new Date\(|\bMath\.random\b|\bprocess\.|\bfetch\(|\bsetTimeout\b/,
      )
      expect(text).not.toMatch(/node:|\bconsole\./)
    })
  }
})
