import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import type { SdlcView } from "../metrics/types"
import { buildEnforcement } from "../data/policy"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions } from "../policy/types"
import { TUNER_RATIONALE_MODE } from "./constants"
import { keepExperimentCandidates, rationaleOf, tunerRules } from "./tuner"
import type { PolicyEnforcement, TunerCandidate } from "./types"

const decisions: FounderDecisions = FOUNDER_DECISIONS
const enforcement: PolicyEnforcement = buildEnforcement(false)
const ctx = { enforcement, decisions }

function sdlc(state: "within" | "breached" | "watch" = "within"): SdlcView {
  return {
    groups: [
      {
        id: "instability",
        title: "Instability",
        sub: "",
        tiles: [
          {
            id: "changeFailRate",
            guardrail: { state, kind: "guardrail", direction: "max", limit: 10 },
          },
          { id: "itemsResolved", guardrail: null },
        ],
      },
    ],
  } as unknown as SdlcView
}
const base = {
  sdlc7d: sdlc(),
  policy: DEFAULT_POLICY,
  refusals7d: { dailyAttempts: 0 },
  thirdAttempt: { approved: 0, needed: 0 },
  ctx,
}

describe("tunerRules R1: a third attempt nobody needed", () => {
  it("proposes attempts.perItem 3 to 2", () => {
    const [c, ...rest] = tunerRules({ ...base, thirdAttempt: { approved: 20, needed: 0 } })
    expect(rest).toEqual([])
    expect(c).toMatchObject({
      dedupeKey: "tuner:attempts.perItem:3-2",
      evidence: "0 of 20 approved items needed a third attempt",
      changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
    })
    expect(c?.title.length).toBeGreaterThan(0)
    expect(c?.risk.length).toBeGreaterThan(0)
  })

  it("is a narrowing", async () => {
    const { isWidening } = await import("./paths")
    const [c] = tunerRules({ ...base, thirdAttempt: { approved: 20, needed: 0 } })
    expect(isWidening(c?.changes ?? [])).toBe(false)
  })

  it("exactly 10 approved proposes", () => {
    expect(tunerRules({ ...base, thirdAttempt: { approved: 10, needed: 0 } })).toHaveLength(1)
  })

  it("fewer than 10 approved proposes nothing", () => {
    expect(tunerRules({ ...base, thirdAttempt: { approved: 9, needed: 0 } })).toEqual([])
  })

  it("an item that needed a third attempt proposes nothing", () => {
    expect(tunerRules({ ...base, thirdAttempt: { approved: 20, needed: 1 } })).toEqual([])
  })

  it("nothing to narrow below 3 attempts", () => {
    const policy = { ...DEFAULT_POLICY, attempts: { ...DEFAULT_POLICY.attempts, perItem: 2 } }
    expect(tunerRules({ ...base, policy, thirdAttempt: { approved: 20, needed: 0 } })).toEqual([])
  })
})

describe("tunerRules R2: the daily attempt limit keeps refusing", () => {
  it("proposes attempts.perDay 40 to 50 and it is a widening", () => {
    const [c] = tunerRules({ ...base, refusals7d: { dailyAttempts: 3 } })
    expect(c).toMatchObject({
      dedupeKey: "tuner:attempts.perDay:40-50",
      changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
    })
    expect(c?.evidence).toContain("3 items")
  })

  it("fewer than 3 distinct items proposes nothing", () => {
    expect(tunerRules({ ...base, refusals7d: { dailyAttempts: 2 } })).toEqual([])
  })

  it("a breached guardrail proposes nothing; a watch target does not stop it", () => {
    expect(
      tunerRules({ ...base, sdlc7d: sdlc("breached"), refusals7d: { dailyAttempts: 5 } }),
    ).toEqual([])
    expect(
      tunerRules({ ...base, sdlc7d: sdlc("watch"), refusals7d: { dailyAttempts: 5 } }),
    ).toHaveLength(1)
  })

  it("caps the step at the bound: 195 goes to 200", () => {
    const policy = { ...DEFAULT_POLICY, attempts: { ...DEFAULT_POLICY.attempts, perDay: 195 } }
    const [c] = tunerRules({ ...base, policy, refusals7d: { dailyAttempts: 3 } })
    expect(c?.changes).toEqual([{ path: "attempts.perDay", before: 195, after: 200 }])
  })

  it("never proposes past the bound", () => {
    const policy = { ...DEFAULT_POLICY, attempts: { ...DEFAULT_POLICY.attempts, perDay: 200 } }
    expect(tunerRules({ ...base, policy, refusals7d: { dailyAttempts: 9 } })).toEqual([])
  })
})

describe("tunerRules: the context", () => {
  it("proposes attempts.perItem whatever its enforcement key reads", () => {
    const recorded = { ...enforcement, attemptsPerItem: "recorded" as const }
    expect(
      tunerRules({
        ...base,
        thirdAttempt: { approved: 20, needed: 0 },
        ctx: { ...ctx, enforcement: recorded },
      }),
    ).toHaveLength(1)
  })

  it("is deterministic: the same facts give the same candidates", () => {
    const i = {
      ...base,
      thirdAttempt: { approved: 20, needed: 0 },
      refusals7d: { dailyAttempts: 4 },
    }
    expect(tunerRules(i)).toEqual(tunerRules(i))
    expect(tunerRules(i).map((c) => c.dedupeKey)).toEqual([
      "tuner:attempts.perItem:3-2",
      "tuner:attempts.perDay:40-50",
    ])
  })
})

describe("keepExperimentCandidates", () => {
  const cand = (path: string): TunerCandidate => ({
    dedupeKey: `tuner:${path}:1-2`,
    title: "t",
    evidence: "e",
    risk: "r",
    changes: [{ path, before: 60, after: 50 }],
  })
  it("drops a candidate whose path is not an experiment path under ctx and keeps it when enforced", () => {
    const turn = cand("attempts.turnLimit")
    expect(keepExperimentCandidates([turn], ctx)).toEqual([])
    const on = { ...ctx, enforcement: { ...enforcement, turnLimit: "enforced" as const } }
    expect(keepExperimentCandidates([turn], on)).toEqual([turn])
  })

  it("keeps the experiment paths and drops the rest of a mixed list", () => {
    const keep = cand("attempts.perDay")
    expect(
      keepExperimentCandidates([cand("sandboxTools"), keep, cand("headroomReservePercent")], ctx),
    ).toEqual([keep])
  })

  it("drops a candidate if any of its changes is not an experiment path", () => {
    const mixed: TunerCandidate = {
      ...cand("attempts.perDay"),
      changes: [
        { path: "attempts.perDay", before: 40, after: 50 },
        { path: "attempts.turnLimit", before: 60, after: 50 },
      ],
    }
    expect(keepExperimentCandidates([mixed], ctx)).toEqual([])
  })
})

describe("rationaleOf", () => {
  it("is the deterministic template", () => {
    const [c] = tunerRules({ ...base, thirdAttempt: { approved: 20, needed: 0 } })
    if (!c) throw new Error("no candidate")
    const text = rationaleOf(c)
    expect(text).toBe(rationaleOf(c))
    expect(text).toContain("0 of 20 approved items needed a third attempt")
    expect(text).toContain("attempts.perItem")
    expect(text).toContain("3")
    expect(text).toContain("2")
  })
})

describe("no model path", () => {
  it("TUNER_RATIONALE_MODE is rules and no export of tuning/ imports a model or fetch", () => {
    expect(TUNER_RATIONALE_MODE).toBe("rules")
    const dir = fileURLToPath(new URL(".", import.meta.url))
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    expect(sources.length).toBeGreaterThan(0)
    for (const f of sources) {
      const text = readFileSync(`${dir}${f}`, "utf8")
      expect(text, f).not.toMatch(
        /from\s+["'](ai|@ai-sdk\/[^"']*|@anthropic-ai\/[^"']*|openai)["']/,
      )
      expect(text, f).not.toMatch(/\bfetch\s*\(|anthropic|\bgenerateText\b|\bstreamText\b/i)
      expect(text, f).not.toMatch(/\bimport\s*\(|\brequire\s*\(/)
    }
  })
})
