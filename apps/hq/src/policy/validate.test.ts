import { describe, expect, it } from "vitest"
import { z } from "zod"

import { SIGNAL_CLASSES } from "./constants"
import { DEFAULT_POLICY } from "./defaults"
import { FOUNDER_DECISIONS } from "./founder-decisions"
import { matchesGlob } from "./glob"
import { DEFAULT_GUARDRAILS, guardrailsOf } from "./guardrails"
import { tierOf } from "./tiers"
import type { FounderDecisions, PolicyConfig, UnlockRow } from "./types"
import { parsePolicyShape, POLICY_SHAPE, validatePolicy } from "./validate"

const PINNED_KEYS = [
  "attempts",
  "attempts.perDay",
  "attempts.perItem",
  "attempts.timeoutMinutes",
  "attempts.turnLimit",
  "autoMerge",
  "autoMerge.maxDiffLines",
  "autonomy",
  "autonomy.ci_failure",
  "autonomy.github_issue",
  "autonomy.manual",
  "autonomy.posthog",
  "autonomy.readiness_setup",
  "autonomy.sentry",
  "flags",
  "flags.autoDispatch",
  "flags.autoMergeByPolicy",
  "flags.defaultAfterMinutes",
  "flags.defaultAfterTimeout",
  "guardrails",
  "guardrails.attemptsPerFix",
  "guardrails.attemptsPerFix.direction",
  "guardrails.attemptsPerFix.kind",
  "guardrails.attemptsPerFix.limit",
  "guardrails.changeFailRate",
  "guardrails.changeFailRate.direction",
  "guardrails.changeFailRate.kind",
  "guardrails.changeFailRate.limit",
  "guardrails.failedRecovery",
  "guardrails.failedRecovery.direction",
  "guardrails.failedRecovery.kind",
  "guardrails.failedRecovery.limit",
  "guardrails.reworkRate",
  "guardrails.reworkRate.direction",
  "guardrails.reworkRate.kind",
  "guardrails.reworkRate.limit",
  "guardrails.stillResolved24h",
  "guardrails.stillResolved24h.direction",
  "guardrails.stillResolved24h.kind",
  "guardrails.stillResolved24h.limit",
  "headroomReservePercent",
  "notifications",
  "notifications.everything_else",
  "notifications.factory_silent",
  "notifications.guardrail_tripped",
  "notifications.question_no_default",
  "notifications.tier1_approval",
  "sandboxTools",
  "tiers",
  "tiers.tier1",
  "tiers.tier1.checks",
  "tiers.tier1.paths",
  "tiers.tier2",
  "tiers.tier2.checks",
  "tiers.tier2.journeys",
  "tiers.tier2.journeys[].id",
  "tiers.tier2.journeys[].name",
  "tiers.tier2.journeys[].paths",
  "tiers.tier2.paths",
  "tiers.tier3",
  "tiers.tier3.checks",
].sort()

const clone = (): PolicyConfig => structuredClone(DEFAULT_POLICY)

// Decisions that allow everything a founder could allow, short of what no decision lifts.
const ALLOW: FounderDecisions = {
  levelCeiling: {
    github_issue: "auto_merge",
    ci_failure: "auto_merge",
    manual: "auto_merge",
    sentry: "auto_merge",
    posthog: "auto_merge",
    readiness_setup: "auto_merge",
  },
  autoDispatch: { allowed: true },
  autoMerge: { allowed: true, tiers: ["tier3"] },
  defaultAfterTimeout: { allowed: true },
}

const row = (level: UnlockRow["level"], state: UnlockRow["state"]): UnlockRow => ({
  level,
  state,
  needs: "",
  missing: [],
  journeys: null,
  blockedByDecision: false,
})
const REACHED: UnlockRow[] = [
  row("observe", "reached"),
  row("open_pr", "reached"),
  row("auto_merge_tier3", "reached"),
  row("auto_merge_tier2", "locked"),
]
const LOCKED: UnlockRow[] = [
  row("observe", "reached"),
  row("open_pr", "reached"),
  row("auto_merge_tier3", "locked"),
  row("auto_merge_tier2", "locked"),
]

const shipped = { decisions: FOUNDER_DECISIONS, unlocks: null }
const allowed = { decisions: ALLOW, unlocks: REACHED }

function violationsOf(input: unknown, ctx: Parameters<typeof validatePolicy>[1]) {
  const r = validatePolicy(input, ctx)
  if (r.ok) return null
  return r.violations.map((v) => ({ path: v.path, rule: v.rule }))
}

function mutated(fn: (p: PolicyConfig) => void): PolicyConfig {
  const p = clone()
  fn(p)
  return p
}

describe("validatePolicy accepts", () => {
  it("the default policy under the shipped decisions, as a fresh copy", () => {
    const r = validatePolicy(DEFAULT_POLICY, shipped)
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error("unreachable")
    expect(r.policy).toEqual(DEFAULT_POLICY)
    expect(r.policy).not.toBe(DEFAULT_POLICY)
    expect(r.policy.autonomy).not.toBe(DEFAULT_POLICY.autonomy)
    expect(r.policy.sandboxTools).not.toBe(DEFAULT_POLICY.sandboxTools)
  })

  it("every class at Open PR, which is the founders' ceiling", () => {
    const p = mutated((c) => {
      for (const k of SIGNAL_CLASSES) c.autonomy[k] = "open_pr"
    })
    expect(violationsOf(p, shipped)).toBeNull()
  })

  it("auto_merge for a class the decisions allow, readiness reached", () => {
    const p = mutated((c) => {
      c.autonomy.sentry = "auto_merge"
    })
    expect(violationsOf(p, allowed)).toBeNull()
  })

  it("each flag when its decision is on", () => {
    for (const flag of ["autoDispatch", "autoMergeByPolicy", "defaultAfterTimeout"] as const) {
      const p = mutated((c) => {
        c.flags[flag] = true
      })
      expect(violationsOf(p, allowed), flag).toBeNull()
    }
  })

  it("the exact edges of every range", () => {
    const p = mutated((c) => {
      c.attempts = { perItem: 10, perDay: 200, turnLimit: 200, timeoutMinutes: 120 }
      c.headroomReservePercent = 90
      c.flags.defaultAfterMinutes = 240
      c.autoMerge.maxDiffLines = 400
    })
    expect(violationsOf(p, shipped)).toBeNull()
    const q = mutated((c) => {
      c.attempts = { perItem: 1, perDay: 1, turnLimit: 1, timeoutMinutes: 1 }
      c.headroomReservePercent = 0
      c.flags.defaultAfterMinutes = 5
      c.autoMerge.maxDiffLines = 1
    })
    expect(violationsOf(q, shipped)).toBeNull()
  })

  it("a tier 2 glob wider than a never-auto-merge one, because tierOf still wins", () => {
    const p = mutated((c) => {
      c.tiers.tier2.paths = ["apps/**"]
    })
    expect(violationsOf(p, shipped)).toBeNull()
    expect(tierOf({ paths: ["apps/hq/src/x.ts"], fileCount: 1 }, p)).toBe("tier1")
  })

  it("a founder adding tier 1 paths, a valid journey and a subset of the sandbox tools", () => {
    const p = mutated((c) => {
      c.tiers.tier1.paths = ["src/ledger/**"]
      c.tiers.tier2.journeys = [{ id: "signup", name: "Signup", paths: ["src/signup/**"] }]
      c.sandboxTools = ["Read", "Grep"]
    })
    expect(violationsOf(p, shipped)).toBeNull()
  })
})

describe("validatePolicy refuses (one row per rule)", () => {
  const rows: {
    name: string
    input: unknown
    ctx: Parameters<typeof validatePolicy>[1]
    expected: { path: string; rule: string }[]
  }[] = [
    {
      name: "a level above the founders' ceiling",
      input: mutated((c) => {
        c.autonomy.sentry = "auto_merge"
      }),
      ctx: shipped,
      expected: [{ path: "autonomy.sentry", rule: "level_above_founder_ceiling" }],
    },
    {
      name: "readiness_setup above the hard ceiling, though the decisions allow it",
      input: mutated((c) => {
        c.autonomy.readiness_setup = "auto_merge"
      }),
      ctx: allowed,
      expected: [{ path: "autonomy.readiness_setup", rule: "level_above_hard_ceiling" }],
    },
    {
      name: "readiness_setup above the hard ceiling under the shipped decisions: the hard ceiling first",
      input: mutated((c) => {
        c.autonomy.readiness_setup = "auto_merge"
      }),
      ctx: shipped,
      expected: [{ path: "autonomy.readiness_setup", rule: "level_above_hard_ceiling" }],
    },
    {
      name: "auto_merge where the decisions allow it and tier 3 is locked",
      input: mutated((c) => {
        c.autonomy.sentry = "auto_merge"
      }),
      ctx: { decisions: ALLOW, unlocks: LOCKED },
      expected: [{ path: "autonomy.sentry", rule: "level_above_readiness" }],
    },
    {
      name: "auto_merge where the decisions allow it and the unlocks are unknown (null is locked)",
      input: mutated((c) => {
        c.autonomy.sentry = "auto_merge"
      }),
      ctx: { decisions: ALLOW, unlocks: null },
      expected: [{ path: "autonomy.sentry", rule: "level_above_readiness" }],
    },
    {
      name: "auto_merge where the unlock list has no tier 3 row (absent is locked)",
      input: mutated((c) => {
        c.autonomy.sentry = "auto_merge"
      }),
      ctx: { decisions: ALLOW, unlocks: [row("observe", "reached")] },
      expected: [{ path: "autonomy.sentry", rule: "level_above_readiness" }],
    },
    {
      name: "auto_merge where tier 3 is only partial",
      input: mutated((c) => {
        c.autonomy.sentry = "auto_merge"
      }),
      ctx: {
        decisions: ALLOW,
        unlocks: [row("auto_merge_tier3", "partial"), row("auto_merge_tier2", "reached")],
      },
      expected: [{ path: "autonomy.sentry", rule: "level_above_readiness" }],
    },
    {
      name: "flags.autoMergeByPolicy without its decision",
      input: mutated((c) => {
        c.flags.autoMergeByPolicy = true
      }),
      ctx: shipped,
      expected: [{ path: "flags.autoMergeByPolicy", rule: "flag_without_decision" }],
    },
    {
      name: "flags.autoDispatch without its decision",
      input: mutated((c) => {
        c.flags.autoDispatch = true
      }),
      ctx: shipped,
      expected: [{ path: "flags.autoDispatch", rule: "flag_without_decision" }],
    },
    {
      name: "flags.defaultAfterTimeout without its decision",
      input: mutated((c) => {
        c.flags.defaultAfterTimeout = true
      }),
      ctx: shipped,
      expected: [{ path: "flags.defaultAfterTimeout", rule: "flag_without_decision" }],
    },
    {
      name: "a tier 2 path that is a never-auto-merge glob",
      input: mutated((c) => {
        c.tiers.tier2.paths = ["payments/**"]
      }),
      ctx: shipped,
      expected: [{ path: "tiers.tier2.paths.0", rule: "path_in_lower_tier" }],
    },
    {
      name: "a tier 2 journey path inside a never-auto-merge directory",
      input: mutated((c) => {
        c.tiers.tier2.journeys = [
          { id: "login", name: "Login", paths: ["src/ok/**", "packages/auth/src/a.ts"] },
        ]
      }),
      ctx: shipped,
      expected: [{ path: "tiers.tier2.journeys.0.paths.1", rule: "path_in_lower_tier" }],
    },
    {
      name: "a tier 2 path that is also a tier 1 entry",
      input: mutated((c) => {
        c.tiers.tier1.paths = ["src/ledger/**"]
        c.tiers.tier2.paths = ["src/ledger/**"]
      }),
      ctx: shipped,
      expected: [{ path: "tiers.tier2.paths.0", rule: "path_in_lower_tier" }],
    },
    {
      name: "a tier 2 path inside a tier 1 entry",
      input: mutated((c) => {
        c.tiers.tier1.paths = ["src/ledger/**"]
        c.tiers.tier2.paths = ["src/ledger/a.ts"]
      }),
      ctx: shipped,
      expected: [{ path: "tiers.tier2.paths.0", rule: "path_in_lower_tier" }],
    },
    {
      name: "a sandbox tool that is not on the list",
      input: mutated((c) => {
        c.sandboxTools = ["Bash(rm *)"]
      }),
      ctx: shipped,
      expected: [{ path: "sandboxTools.0", rule: "sandbox_tool_unknown" }],
    },
    {
      name: "a repeated sandbox tool",
      input: mutated((c) => {
        c.sandboxTools = ["Read", "Grep", "Read"]
      }),
      ctx: shipped,
      expected: [{ path: "sandboxTools.2", rule: "duplicate" }],
    },
    {
      name: "a missing notification event",
      input: (() => {
        const p = clone() as unknown as { notifications: Record<string, unknown> }
        delete p.notifications.everything_else
        return p
      })(),
      ctx: shipped,
      expected: [{ path: "notifications.everything_else", rule: "invalid_shape" }],
    },
    {
      name: "a notification channel that does not exist",
      input: mutated((c) => {
        ;(c.notifications as Record<string, string>).tier1_approval = "sms"
      }),
      ctx: shipped,
      expected: [{ path: "notifications.tier1_approval", rule: "invalid_shape" }],
    },
    {
      name: "a level that does not exist",
      input: mutated((c) => {
        ;(c.autonomy as Record<string, string>).sentry = "yolo"
      }),
      ctx: shipped,
      expected: [{ path: "autonomy.sentry", rule: "invalid_shape" }],
    },
    {
      name: "a number sent as a string",
      input: mutated((c) => {
        ;(c.attempts as Record<string, unknown>).perItem = "3"
      }),
      ctx: shipped,
      expected: [{ path: "attempts.perItem", rule: "invalid_shape" }],
    },
    {
      name: "a missing section",
      input: (() => {
        const p = clone() as unknown as Record<string, unknown>
        delete p.flags
        return p
      })(),
      ctx: shipped,
      expected: [{ path: "flags", rule: "invalid_shape" }],
    },
  ]

  for (const r of rows) {
    it(r.name, () => {
      expect(violationsOf(r.input, r.ctx)).toEqual(r.expected)
    })
  }

  it("every refusal carries a readable message", () => {
    const r = validatePolicy(
      mutated((c) => {
        c.autonomy.sentry = "auto_merge"
      }),
      shipped,
    )
    if (r.ok) throw new Error("expected a refusal")
    for (const v of r.violations) expect(v.message.length).toBeGreaterThan(10)
  })
})

describe("validatePolicy and unknown keys", () => {
  it("a root key about money or a grant is an unknown key at its own path", () => {
    for (const key of ["dailyCapUsd", "budgetUsd", "grants"]) {
      const p = { ...clone(), [key]: 5 }
      expect(violationsOf(p, shipped), key).toEqual([{ path: key, rule: "unknown_key" }])
    }
  })

  it("an extra key in a tier, in attempts and in a class list", () => {
    const tier = clone() as unknown as { tiers: { tier1: Record<string, unknown> } }
    tier.tiers.tier1.gate = "none"
    expect(violationsOf(tier, shipped)).toEqual([{ path: "tiers.tier1.gate", rule: "unknown_key" }])
    const attempts = clone() as unknown as { attempts: Record<string, unknown> }
    attempts.attempts.budgetUsd = 100
    expect(violationsOf(attempts, shipped)).toEqual([
      { path: "attempts.budgetUsd", rule: "unknown_key" },
    ])
    const klass = clone() as unknown as { autonomy: Record<string, unknown> }
    klass.autonomy.slack = "observe"
    expect(violationsOf(klass, shipped)).toEqual([{ path: "autonomy.slack", rule: "unknown_key" }])
  })

  it("an unknown key does not hide the rule violations beside it", () => {
    const p = { ...mutated((c) => void (c.attempts.perDay = 0)), dailyCapUsd: 5 }
    expect(violationsOf(p, shipped)).toEqual([
      { path: "attempts.perDay", rule: "budget_out_of_range" },
      { path: "dailyCapUsd", rule: "unknown_key" },
    ])
  })

  it("a root that is not an object is one invalid shape", () => {
    for (const bad of [null, undefined, 5, "policy", [], true]) {
      expect(violationsOf(bad, shipped), String(bad)).toEqual([
        { path: "policy", rule: "invalid_shape" },
      ])
    }
  })

  it("the schema's key set is pinned and holds no key matching /usd|cap|grant|money|budgetUsd/i", () => {
    // Walk the schema itself, not a policy: a key added to the tree (even an optional one) shows here.
    const keys = new Set<string>()
    const LEAVES = new Set(["string", "number", "boolean", "enum", "literal"])
    const walk = (schema: z.core.$ZodType, prefix: string) => {
      const type = schema._zod.def.type
      if (schema instanceof z.ZodObject) {
        for (const [k, child] of Object.entries(schema.shape)) {
          const path = prefix ? `${prefix}.${k}` : k
          keys.add(path)
          walk(child, path)
        }
      } else if (schema instanceof z.ZodArray) {
        walk(schema.element, `${prefix}[]`)
      } else if (!LEAVES.has(type)) {
        // optional, nullable, union, record, lazy...: not allowed in the tree, so none can hide a key
        throw new Error(`the policy schema holds a ${type} at ${prefix}: pin it here first`)
      }
    }
    walk(POLICY_SHAPE, "")
    expect([...keys].sort()).toEqual(PINNED_KEYS)
    for (const k of keys) expect(k).not.toMatch(/usd|cap|grant|money|budgetUsd/i)
    // The default policy carries exactly the schema's keys (so the two cannot drift apart)
    const defaults = new Set<string>()
    const walkValue = (v: unknown, prefix: string) => {
      if (Array.isArray(v)) {
        for (const item of v) walkValue(item, `${prefix}[]`)
      } else if (v && typeof v === "object") {
        for (const [k, child] of Object.entries(v)) {
          defaults.add(prefix ? `${prefix}.${k}` : k)
          walkValue(child, prefix ? `${prefix}.${k}` : k)
        }
      }
    }
    walkValue(
      mutated((c) => {
        c.tiers.tier2.journeys = [{ id: "a", name: "A", paths: ["x"] }]
      }),
      "",
    )
    expect([...defaults].sort()).toEqual(PINNED_KEYS)
    // And the strict parse refuses a key of that kind wherever it is put.
    expect(violationsOf({ ...clone(), money: 1 }, shipped)).toEqual([
      { path: "money", rule: "unknown_key" },
    ])
  })
})

describe("validatePolicy budgets", () => {
  const bad: [string, (c: PolicyConfig) => void, string][] = [
    ["attempts.perItem 0", (c) => void (c.attempts.perItem = 0), "attempts.perItem"],
    ["attempts.perItem 11", (c) => void (c.attempts.perItem = 11), "attempts.perItem"],
    ["attempts.perDay 0", (c) => void (c.attempts.perDay = 0), "attempts.perDay"],
    ["attempts.perDay 201", (c) => void (c.attempts.perDay = 201), "attempts.perDay"],
    ["attempts.turnLimit 0", (c) => void (c.attempts.turnLimit = 0), "attempts.turnLimit"],
    ["attempts.turnLimit 201", (c) => void (c.attempts.turnLimit = 201), "attempts.turnLimit"],
    [
      "attempts.timeoutMinutes 0",
      (c) => void (c.attempts.timeoutMinutes = 0),
      "attempts.timeoutMinutes",
    ],
    [
      "attempts.timeoutMinutes 121",
      (c) => void (c.attempts.timeoutMinutes = 121),
      "attempts.timeoutMinutes",
    ],
    [
      "headroomReservePercent -1",
      (c) => void (c.headroomReservePercent = -1),
      "headroomReservePercent",
    ],
    [
      "headroomReservePercent 91",
      (c) => void (c.headroomReservePercent = 91),
      "headroomReservePercent",
    ],
    [
      "flags.defaultAfterMinutes 4",
      (c) => void (c.flags.defaultAfterMinutes = 4),
      "flags.defaultAfterMinutes",
    ],
    [
      "flags.defaultAfterMinutes 241",
      (c) => void (c.flags.defaultAfterMinutes = 241),
      "flags.defaultAfterMinutes",
    ],
    [
      "autoMerge.maxDiffLines 0",
      (c) => void (c.autoMerge.maxDiffLines = 0),
      "autoMerge.maxDiffLines",
    ],
    [
      "autoMerge.maxDiffLines 401",
      (c) => void (c.autoMerge.maxDiffLines = 401),
      "autoMerge.maxDiffLines",
    ],
    ["attempts.perItem 2.5", (c) => void (c.attempts.perItem = 2.5), "attempts.perItem"],
    [
      "headroomReservePercent 12.5",
      (c) => void (c.headroomReservePercent = 12.5),
      "headroomReservePercent",
    ],
  ]
  for (const [name, fn, path] of bad) {
    it(`${name} is budget_out_of_range`, () => {
      expect(violationsOf(mutated(fn), shipped)).toEqual([{ path, rule: "budget_out_of_range" }])
    })
  }
})

describe("validatePolicy decisions that are themselves out of bounds", () => {
  it("a decision that lists tier 2 refuses every config, at the auto-merge flag", () => {
    const decisions: FounderDecisions = {
      ...ALLOW,
      autoMerge: { allowed: true, tiers: ["tier2", "tier3"] },
    }
    expect(violationsOf(DEFAULT_POLICY, { decisions, unlocks: REACHED })).toEqual([
      { path: "flags.autoMergeByPolicy", rule: "flag_without_decision" },
    ])
  })

  it("a ceiling above the hard ceiling does not widen: the hard ceiling is refused first", () => {
    const p = mutated((c) => {
      c.autonomy.readiness_setup = "auto_merge"
    })
    expect(violationsOf(p, { decisions: ALLOW, unlocks: REACHED })?.[0]?.rule).toBe(
      "level_above_hard_ceiling",
    )
  })
})

describe("validatePolicy collects every violation, ordered by path", () => {
  it("returns several, sorted", () => {
    const p = mutated((c) => {
      c.sandboxTools = ["Read", "Read"]
      c.flags.autoDispatch = true
      c.autonomy.sentry = "auto_merge"
      c.attempts.perDay = 0
      c.tiers.tier2.paths = ["payments/**"]
    })
    const v = violationsOf(p, shipped)
    expect(v).toEqual([
      { path: "attempts.perDay", rule: "budget_out_of_range" },
      { path: "autonomy.sentry", rule: "level_above_founder_ceiling" },
      { path: "flags.autoDispatch", rule: "flag_without_decision" },
      { path: "sandboxTools.1", rule: "duplicate" },
      { path: "tiers.tier2.paths.0", rule: "path_in_lower_tier" },
    ])
    const paths = (v ?? []).map((x) => x.path)
    expect(paths).toEqual(paths.slice().sort())
  })

  it("an unknown sandbox tool listed twice is two unknown tools, not a duplicate", () => {
    const p = mutated((c) => {
      c.sandboxTools = ["Bash(rm *)", "Bash(rm *)"]
    })
    expect(violationsOf(p, shipped)).toEqual([
      { path: "sandboxTools.0", rule: "sandbox_tool_unknown" },
      { path: "sandboxTools.1", rule: "sandbox_tool_unknown" },
    ])
  })
})

describe("validatePolicy does not change what it is given", () => {
  it("a frozen default and a frozen input survive a refusal and an accept", () => {
    const input = Object.freeze(structuredClone(DEFAULT_POLICY))
    expect(validatePolicy(input, shipped).ok).toBe(true)
    expect(() => validatePolicy({ ...input, extra: 1 }, shipped)).not.toThrow()
    expect(DEFAULT_POLICY.attempts.perItem).toBe(3)
  })

  it("glob matching of a tier 2 entry reads the entry as a path", () => {
    expect(matchesGlob("payments/**", "payments/**")).toBe(true)
    expect(matchesGlob("apps/**", "apps/hq/**")).toBe(false)
  })
})

describe("parsePolicyShape", () => {
  it("accepts a config above the ceiling: it clamps at evaluation, it is not unreadable", () => {
    const p = mutated((c) => {
      c.autonomy.sentry = "auto_merge"
      c.flags.autoDispatch = true
    })
    const r = parsePolicyShape(p)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.policy).toEqual(p)
  })

  it("refuses a broken shape, a missing key and an unknown key", () => {
    expect(parsePolicyShape(null)).toEqual({ ok: false })
    expect(parsePolicyShape({})).toEqual({ ok: false })
    expect(parsePolicyShape({ ...clone(), dailyCapUsd: 5 })).toEqual({ ok: false })
    const noFlags = clone() as unknown as Record<string, unknown>
    delete noFlags.flags
    expect(parsePolicyShape(noFlags)).toEqual({ ok: false })
    expect(
      parsePolicyShape(
        mutated((c) => {
          ;(c.autonomy as Record<string, string>).sentry = "yolo"
        }),
      ),
    ).toEqual({ ok: false })
  })
})

describe("guardrails in the policy", () => {
  const GUARDRAILS = [
    "changeFailRate",
    "reworkRate",
    "failedRecovery",
    "attemptsPerFix",
    "stillResolved24h",
  ]
  const withLimit = (id: string, limit: unknown) =>
    mutated((c) => {
      ;(c.guardrails as unknown as Record<string, { limit: unknown }>)[id]!.limit = limit
    })

  it("guardrails is a key with exactly changeFailRate, reworkRate, failedRecovery, attemptsPerFix, stillResolved24h and no name matches /usd|cap|grant|money/i", () => {
    expect(Object.keys(DEFAULT_POLICY.guardrails).sort()).toEqual([...GUARDRAILS].sort())
    expect(Object.keys(POLICY_SHAPE.shape)).toContain("guardrails")
    for (const id of GUARDRAILS) expect(id).not.toMatch(/usd|cap|grant|money/i)
    expect(DEFAULT_POLICY.guardrails).toEqual({
      changeFailRate: { kind: "guardrail", direction: "max", limit: 10 },
      reworkRate: { kind: "guardrail", direction: "max", limit: 10 },
      failedRecovery: { kind: "target", direction: "max", limit: 15 },
      attemptsPerFix: { kind: "target", direction: "max", limit: 1.5 },
      stillResolved24h: { kind: "guardrail", direction: "min", limit: 85 },
    })
  })

  it("changeFailRate limit 10 passes; limit -1, 101 and a string fail budget_out_of_range or invalid_shape", () => {
    expect(violationsOf(withLimit("changeFailRate", 10), shipped)).toBeNull()
    expect(violationsOf(withLimit("changeFailRate", -1), shipped)).toEqual([
      { path: "guardrails.changeFailRate.limit", rule: "budget_out_of_range" },
    ])
    expect(violationsOf(withLimit("changeFailRate", 101), shipped)).toEqual([
      { path: "guardrails.changeFailRate.limit", rule: "budget_out_of_range" },
    ])
    expect(violationsOf(withLimit("changeFailRate", "10"), shipped)).toEqual([
      { path: "guardrails.changeFailRate.limit", rule: "invalid_shape" },
    ])
  })

  it("each limit has its own bounds, a limit need not be a whole number, and the edges are inside", () => {
    const cases: [string, number, number][] = [
      ["changeFailRate", 0, 100],
      ["reworkRate", 0, 100],
      ["stillResolved24h", 0, 100],
      ["failedRecovery", 0, 10080],
      ["attemptsPerFix", 0, 10],
    ]
    for (const [id, lo, hi] of cases) {
      expect(violationsOf(withLimit(id, lo), shipped), `${id} ${lo}`).toBeNull()
      expect(violationsOf(withLimit(id, hi), shipped), `${id} ${hi}`).toBeNull()
      expect(violationsOf(withLimit(id, hi + 0.5), shipped), `${id} above`).toEqual([
        { path: `guardrails.${id}.limit`, rule: "budget_out_of_range" },
      ])
      expect(violationsOf(withLimit(id, lo - 0.5), shipped), `${id} below`).toEqual([
        { path: `guardrails.${id}.limit`, rule: "budget_out_of_range" },
      ])
    }
    expect(violationsOf(withLimit("attemptsPerFix", 1.25), shipped)).toBeNull()
    // JSON cannot carry these, but a caller in process could pass them
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(violationsOf(withLimit("changeFailRate", bad), shipped)).not.toBeNull()
    }
  })

  it("kind and direction are pinned per id: a flipped direction or kind is invalid_shape", () => {
    const flip = (id: string, key: "kind" | "direction", value: string) =>
      mutated((c) => {
        ;(c.guardrails as unknown as Record<string, Record<string, string>>)[id]![key] = value
      })
    expect(violationsOf(flip("changeFailRate", "direction", "min"), shipped)).toEqual([
      { path: "guardrails.changeFailRate.direction", rule: "invalid_shape" },
    ])
    expect(violationsOf(flip("stillResolved24h", "direction", "max"), shipped)).toEqual([
      { path: "guardrails.stillResolved24h.direction", rule: "invalid_shape" },
    ])
    expect(violationsOf(flip("reworkRate", "kind", "target"), shipped)).toEqual([
      { path: "guardrails.reworkRate.kind", rule: "invalid_shape" },
    ])
  })

  it("guardrailsOf returns the policy's own guardrails, or a clone of the defaults (never the shared default) when the key is absent", () => {
    const tightened = mutated((c) => void (c.guardrails.changeFailRate.limit = 5))
    expect(guardrailsOf(tightened).changeFailRate.limit).toBe(5)
    const absent = guardrailsOf({})
    expect(absent).toEqual(DEFAULT_GUARDRAILS)
    expect(absent).not.toBe(DEFAULT_GUARDRAILS)
    absent.changeFailRate.limit = 1
    expect(DEFAULT_GUARDRAILS.changeFailRate.limit).toBe(10)
  })

  it("an unknown guardrail id (or key inside one) is unknown_key", () => {
    const extra = clone() as unknown as { guardrails: Record<string, unknown> }
    extra.guardrails.budgetUsd = { kind: "guardrail", direction: "max", limit: 1 }
    expect(violationsOf(extra, shipped)).toEqual([
      { path: "guardrails.budgetUsd", rule: "unknown_key" },
    ])
    const inner = clone() as unknown as { guardrails: Record<string, Record<string, unknown>> }
    inner.guardrails.changeFailRate!.extra = 1
    expect(violationsOf(inner, shipped)).toEqual([
      { path: "guardrails.changeFailRate.extra", rule: "unknown_key" },
    ])
  })

  it("a body without guardrails (or with one missing, or null) is invalid_shape and never read as the defaults", () => {
    const { guardrails: _dropped, ...without } = clone()
    expect(violationsOf(without, shipped)).toEqual([{ path: "guardrails", rule: "invalid_shape" }])
    expect(violationsOf({ ...clone(), guardrails: null }, shipped)).toEqual([
      { path: "guardrails", rule: "invalid_shape" },
    ])
    const partial = clone() as unknown as { guardrails: Record<string, unknown> }
    delete partial.guardrails.reworkRate
    expect(violationsOf(partial, shipped)).toEqual([
      { path: "guardrails.reworkRate", rule: "invalid_shape" },
    ])
    expect(parsePolicyShape(without).ok).toBe(false)
  })
})
