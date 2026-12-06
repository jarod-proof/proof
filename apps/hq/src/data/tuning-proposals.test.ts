// Earned autonomy and the tuner's proposals on in-process Postgres: runTuner only ever writes
// `pending` proposals, and only a founder's decision starts an experiment or saves a promotion.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { AppError } from "@proof/errors"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  attempts,
  autonomyPolicies,
  experimentEvents,
  experiments,
  policyAudit,
  readinessAttestations,
  readinessResults,
  tuningProposals,
  workItemEvents,
  workItems,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { TUNER_RATIONALE_MODE } from "../tuning/constants"
import { createHqTestDb } from "../testing"
import { startExperiment } from "./experiments"
import { buildEnforcement, listPolicyChanges } from "./policy"
import {
  decideTuningProposal,
  defaultDraftOf,
  getTuning,
  PROMOTE_BELOW_CEILING,
  runTuner,
  tuningWaitingCount,
} from "./tuning-proposals"
import { seedAttempt, seedItem, seedPullRequest } from "./work.test.helpers"

const NOW = new Date("2026-11-17T12:00:00Z")
const DAY = 86_400_000
const FOUNDER = "founder-1"
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000)

/** What the founders would have to decide for a ladder to climb past Open PR. */
const ALLOWING: FounderDecisions = {
  levelCeiling: {
    github_issue: "auto_merge",
    ci_failure: "auto_merge",
    manual: "auto_merge",
    sentry: "auto_merge",
    posthog: "auto_merge",
    readiness_setup: "open_pr",
  },
  autoDispatch: { allowed: false },
  autoMerge: { allowed: true, tiers: ["tier3"] },
  defaultAfterTimeout: { allowed: false },
}
const enforcement = buildEnforcement(false)

const outcome = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (error) {
    if (error instanceof AppError) return { code: error.code, message: error.message }
    throw error
  }
  return { code: "none", message: "" }
}

describe("runTuner, decideTuningProposal and getTuning on in-process Postgres", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  const db = () => test.db
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(async () => {
    await test.close()
  })
  beforeEach(async () => {
    await db().execute(
      sql`truncate table "hq"."tuning_proposals", "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."readiness_results", "hq"."readiness_attestations", "hq"."work_items" restart identity cascade`,
    )
  })

  const storePolicy = async (patch: (p: PolicyConfig) => void) => {
    const config = structuredClone(DEFAULT_POLICY)
    patch(config)
    await db()
      .insert(autonomyPolicies)
      .values({ version: 1, config, createdAt: NOW, createdBy: FOUNDER, note: null })
  }
  const event = (
    itemId: string,
    at: Date,
    o: {
      to: "deploy" | "done" | "reopened" | "stopped"
      reason: string
      actor?: "agent" | "founder" | "system"
    },
  ) =>
    db()
      .insert(workItemEvents)
      .values({
        id: crypto.randomUUID(),
        itemId,
        at,
        kind: "transition",
        fromState: null,
        toState: o.to,
        actorType: o.actor ?? "system",
        actorId: "test",
        reason: o.reason,
        cycle: 1,
      })
  const detected = async (
    daysAgo: number,
    source: "github_issue" | "ci_failure" = "github_issue",
  ) => {
    const item = await seedItem(db(), { source, now: ago(daysAgo), state: "plan" })
    await seedAttempt(db(), item.id, { number: 1, kind: "fix", now: ago(daysAgo) })
    return item
  }
  const merged = async (
    daysAgo: number,
    prNumber: number,
    source: "github_issue" | "ci_failure" = "github_issue",
  ) => {
    const item = await seedItem(db(), { source, now: ago(daysAgo), state: "done" })
    await seedAttempt(db(), item.id, { number: 1, kind: "fix", now: ago(daysAgo) })
    await seedPullRequest(db(), item.id, {
      number: prNumber,
      state: "merged",
      mergedAt: ago(daysAgo),
    })
    const mergedAt = new Date(ago(daysAgo).getTime() + 3_600_000)
    await event(item.id, mergedAt, { to: "deploy", reason: "pull_request_merged", actor: "agent" })
    await event(item.id, new Date(mergedAt.getTime() + 600_000), {
      to: "done",
      reason: "window_passed",
    })
    return item
  }
  /** The two undo checks passed and a founder attested each: auto_merge's readiness is reached. */
  const seedUndoChecks = async () => {
    for (const checkId of ["feature_flags", "revert_rollback"] as const) {
      await db()
        .insert(readinessResults)
        .values({
          id: crypto.randomUUID(),
          repo: "acme/web",
          checkId,
          status: "pass",
          detail: "found",
          evidence: [],
          data: null,
          probedAt: ago(0, 1),
          recordedBy: "agent",
        })
      await db()
        .insert(readinessAttestations)
        .values({
          id: crypto.randomUUID(),
          repo: "acme/web",
          checkId,
          note: "we tried it",
          attestedBy: FOUNDER,
          attestedAt: ago(1),
          expiresAt: new Date(NOW.getTime() + 20 * DAY),
        })
    }
  }
  /** 20 clean merges of an open_pr github_issue class, undo checks attested. */
  const readyForAutoMerge = async (count = 20) => {
    await storePolicy((p) => {
      p.autonomy.github_issue = "open_pr"
    })
    await seedUndoChecks()
    for (let i = 1; i <= count; i += 1) await merged(i, 100 + i)
  }

  const tune = (o: { decisions?: FounderDecisions; now?: Date; promote?: "yes" | "no" } = {}) =>
    runTuner(db(), {
      now: o.now ?? NOW,
      decisions: o.decisions ?? FOUNDER_DECISIONS,
      enforcement,
      promoteBelowCeiling: o.promote,
    })
  const proposals = () => db().select().from(tuningProposals)
  const decide = (
    proposalId: string,
    decision: "start" | "promote" | "decline",
    o: { decisions?: FounderDecisions; note?: string } = {},
  ) =>
    decideTuningProposal(db(), {
      proposalId,
      decision,
      founderId: FOUNDER,
      note: o.note,
      now: NOW,
      decisions: o.decisions ?? FOUNDER_DECISIONS,
      enforcement,
    })
  const counts = async () => ({
    versions: await db().$count(autonomyPolicies),
    experiments: await db().$count(experiments),
    audit: await db().$count(policyAudit),
  })

  describe("the promotion half of runTuner", () => {
    it("20 clean merges of an open_pr class under decisions that allow auto_merge, with unlocks reached, create one pending promotion proposal storing before open_pr and after auto_merge; running the tuner twice creates none", async () => {
      await readyForAutoMerge()
      expect(await tune({ decisions: ALLOWING })).toEqual({ created: 1, existing: 0 })
      const rows = await proposals()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        kind: "promotion",
        status: "pending",
        source: "earned_autonomy",
        signalClass: "github_issue",
        changes: [{ path: "autonomy.github_issue", before: "open_pr", after: "auto_merge" }],
        experimentId: null,
        decidedBy: null,
      })
      expect(rows[0]?.dedupeKey).toMatch(/^promotion:github_issue:auto_merge:.+/)
      // the evidence names the counted items and their pull requests
      expect(rows[0]?.evidence).toMatch(/FAC-\d+ \(PR #\d+\)/)
      expect(await tune({ decisions: ALLOWING })).toEqual({ created: 0, existing: 1 })
      expect(await proposals()).toHaveLength(1)
    })

    it("under the shipped decisions 10 correct detections of an observe class create one pending observe to open_pr proposal, and 20 clean merges of an open_pr class create none (the ladder row is blockedBy founder_decision)", async () => {
      for (let i = 1; i <= 10; i += 1) await detected(i)
      await storePolicy((p) => {
        p.autonomy.ci_failure = "open_pr"
      })
      for (let i = 1; i <= 20; i += 1) await merged(i, 300 + i, "ci_failure")
      expect(await tune()).toEqual({ created: 1, existing: 0 })
      const rows = await proposals()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        kind: "promotion",
        status: "pending",
        signalClass: "github_issue",
        changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
      })
      const view = await getTuning(db(), { now: NOW, decisions: FOUNDER_DECISIONS, enforcement })
      expect(view.ladder.find((e) => e.cls === "ci_failure")).toMatchObject({
        level: "open_pr",
        blockedBy: "founder_decision",
        eligible: false,
        progress: { have: 20, need: 20 },
      })
    })

    it("an eligible ladder leaves the policy and the experiments untouched: the tuner never promotes or starts by itself", async () => {
      await readyForAutoMerge()
      for (let i = 1; i <= 10; i += 1) await detected(30 + i, "ci_failure")
      const before = await counts()
      await tune({ decisions: ALLOWING })
      await tune({ decisions: ALLOWING })
      expect(await counts()).toEqual(before)
      expect((await proposals()).every((p) => p.status === "pending")).toBe(true)
      expect((await readPolicyLeaf("autonomy.github_issue")) as unknown).toBe("open_pr")
    })

    it("PROMOTE_BELOW_CEILING is yes, and with no the promotion half is not built", async () => {
      expect(PROMOTE_BELOW_CEILING).toBe("yes")
      await readyForAutoMerge()
      expect(await tune({ decisions: ALLOWING, promote: "no" })).toEqual({
        created: 0,
        existing: 0,
      })
      expect(await proposals()).toHaveLength(0)
    })

    it("a declined promotion is not created again for the same evidence; one more clean merge makes a new key and a new proposal", async () => {
      await readyForAutoMerge()
      await tune({ decisions: ALLOWING })
      const [first] = await proposals()
      if (!first) throw new Error("no proposal")
      await decide(first.id, "decline")
      expect((await proposals())[0]).toMatchObject({
        status: "declined",
        decidedBy: FOUNDER,
        decidedAt: NOW,
      })
      expect(await tune({ decisions: ALLOWING })).toEqual({ created: 0, existing: 1 })
      expect(await proposals()).toHaveLength(1)
      // a newer clean merge: the newest counted item is a different one
      await merged(0, 999)
      expect(await tune({ decisions: ALLOWING })).toEqual({ created: 1, existing: 0 })
      const keys = (await proposals()).map((p) => p.dedupeKey)
      expect(new Set(keys).size).toBe(2)
    })

    it("a pending promotion for the same class and level is not stacked by a newer merge", async () => {
      await readyForAutoMerge()
      await tune({ decisions: ALLOWING })
      await merged(0, 999)
      expect(await tune({ decisions: ALLOWING })).toEqual({ created: 0, existing: 1 })
      expect(await proposals()).toHaveLength(1)
    })

    it("a class whose stored level is not the ladder's level (readiness lowered it) gets no promotion", async () => {
      await storePolicy((p) => {
        p.autonomy.github_issue = "auto_merge"
      })
      // no undo checks: the effective level is open_pr while the policy says auto_merge
      for (let i = 1; i <= 20; i += 1) await merged(i, 100 + i)
      expect(await tune({ decisions: ALLOWING })).toEqual({ created: 0, existing: 0 })
    })
  })

  describe("the experiment half of runTuner", () => {
    const approvedItems = async (n: number, third = 0) => {
      for (let i = 0; i < n; i += 1) {
        const item = await seedItem(db(), { now: ago(1, i), state: "done" })
        await seedAttempt(db(), item.id, {
          number: 1,
          kind: "fix",
          result: "approved",
          now: ago(1, i),
        })
        if (i < third) {
          await seedAttempt(db(), item.id, {
            number: 2,
            kind: "fix",
            result: "rejected",
            now: ago(2),
          })
          await seedAttempt(db(), item.id, {
            number: 3,
            kind: "fix",
            result: "rejected",
            now: ago(2),
          })
        }
      }
      await db()
        .update(attempts)
        .set({ finishedAt: ago(1) })
    }

    it("10 approved items none of which needed a third attempt create the pending perItem 3 to 2 proposal, from the rules' own text", async () => {
      await approvedItems(10)
      const before = await counts()
      expect(await tune({ promote: "no" })).toEqual({ created: 1, existing: 0 })
      // the tuner only proposes: no experiment started, no policy version saved
      expect(await counts()).toEqual(before)
      const [row] = await proposals()
      expect(row).toMatchObject({
        kind: "experiment",
        status: "pending",
        source: "tuner",
        dedupeKey: "tuner:attempts.perItem:3-2",
        signalClass: null,
        changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
      })
      expect(row?.evidence).toBe("0 of 10 approved items needed a third attempt")
      expect(await tune({ promote: "no" })).toEqual({ created: 0, existing: 1 })
    })

    it("an approved item that needed a third attempt proposes nothing", async () => {
      await approvedItems(10, 1)
      expect(await tune({ promote: "no" })).toEqual({ created: 0, existing: 0 })
    })

    it("three items refused for the daily limit (distinct items, not rows) propose perDay 40 to 50", async () => {
      const items = []
      for (let i = 0; i < 3; i += 1) items.push(await seedItem(db(), { now: ago(1) }))
      for (const item of items) {
        for (const n of [0, 1]) {
          await db()
            .insert(policyAudit)
            .values({
              at: ago(1, n),
              kind: "action_refused",
              actorType: "agent",
              actorId: "agent",
              subject: item.id,
              reason: "daily_attempts",
            })
        }
      }
      expect(await tune({ promote: "no" })).toEqual({ created: 1, existing: 0 })
      expect((await proposals())[0]).toMatchObject({
        dedupeKey: "tuner:attempts.perDay:40-50",
        changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
      })
    })

    it("two items refused (six rows) propose nothing, and a refusal older than 7 days is not counted", async () => {
      const items = []
      for (let i = 0; i < 3; i += 1) items.push(await seedItem(db(), { now: ago(1) }))
      for (const [i, item] of items.entries()) {
        for (let n = 0; n < 3; n += 1) {
          await db()
            .insert(policyAudit)
            .values({
              at: i === 2 ? ago(8) : ago(1, n),
              kind: "action_refused",
              actorType: "agent",
              actorId: "agent",
              subject: item.id,
              reason: "daily_attempts",
            })
        }
      }
      expect(await tune({ promote: "no" })).toEqual({ created: 0, existing: 0 })
    })

    it("a declined tuner proposal is not created again", async () => {
      await approvedItems(10)
      await tune({ promote: "no" })
      const [row] = await proposals()
      if (!row) throw new Error("no proposal")
      await decide(row.id, "decline")
      expect(await tune({ promote: "no" })).toEqual({ created: 0, existing: 1 })
      expect(await proposals()).toHaveLength(1)
    })

    it("TUNER_RATIONALE_MODE is rules: the stored text is the rules' own and this file reaches no model", () => {
      expect(TUNER_RATIONALE_MODE).toBe("rules")
      const text = readFileSync(
        fileURLToPath(new URL("./tuning-proposals.ts", import.meta.url)),
        "utf8",
      )
      expect(text).not.toMatch(/from "(ai|@ai-sdk\/[^"]*|openai|@anthropic-ai\/[^"]*)"|\bfetch\(/)
      expect(text).toMatch(/rationaleOf|tunerRules/)
    })
  })

  describe("defaultDraftOf", () => {
    const base = { title: "T", evidence: "E" }
    it("returns the pinned draft for attempts.perItem", () => {
      expect(
        defaultDraftOf({
          ...base,
          title: "Allow 2 attempts per item instead of 3",
          changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
        }),
      ).toEqual({
        title: "Allow 2 attempts per item instead of 3",
        hypothesis: "Allow 2 attempts per item instead of 3: E",
        changes: [{ path: "attempts.perItem", after: 2 }],
        primaryMetric: "attemptsPerFix",
        guardrails: [
          { id: "changeFailRate" },
          { id: "reworkRate" },
          { id: "failedRecovery" },
          { id: "attemptsPerFix" },
          { id: "stillResolved24h" },
        ],
        window: { kind: "days", n: 7 },
        autoKeep: true,
      })
    })
    it("returns the pinned draft for attempts.perDay: signalToFirstAction, the same five guardrails", () => {
      const draft = defaultDraftOf({
        ...base,
        changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
      })
      expect(draft).toMatchObject({
        primaryMetric: "signalToFirstAction",
        changes: [{ path: "attempts.perDay", after: 50 }],
        window: { kind: "days", n: 7 },
        autoKeep: true,
      })
      expect(draft.guardrails).toHaveLength(5)
      // no explicit limit: the policy's own apply
      expect(draft.guardrails.every((g) => g.limit === undefined)).toBe(true)
    })
    it("caps the title at 120 and the hypothesis at 500", () => {
      const draft = defaultDraftOf({
        title: "t".repeat(300),
        evidence: "e".repeat(900),
        changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
      })
      expect(draft.title).toHaveLength(120)
      expect(draft.hypothesis).toHaveLength(500)
    })
  })

  describe("decideTuningProposal: promote", () => {
    const promotion = async () => {
      await readyForAutoMerge()
      await tune({ decisions: ALLOWING })
      const [row] = await proposals()
      if (!row) throw new Error("no proposal")
      return row
    }

    it("saves exactly one leaf (autonomy.<cls> open_pr to auto_merge) as the founder: the change log shows the founder and the note", async () => {
      const row = await promotion()
      const out = await decide(row.id, "promote", { decisions: ALLOWING })
      expect(out).toEqual({ status: "accepted", policyVersion: 2 })
      const { changes } = await listPolicyChanges(db(), { limit: 1 })
      expect(changes[0]).toMatchObject({
        version: 2,
        by: FOUNDER,
        changes: [{ path: "autonomy.github_issue", before: "open_pr", after: "auto_merge" }],
      })
      expect(changes[0]?.note).toMatch(
        /^earned autonomy: Auto-merge after 20 clean merges in a row/,
      )
      expect(await readPolicyLeaf("autonomy.github_issue")).toBe("auto_merge")
      expect((await proposals())[0]).toMatchObject({
        status: "accepted",
        decidedBy: FOUNDER,
        decidedAt: NOW,
      })
    })

    it("a founder's note is added to the policy note, capped", async () => {
      const row = await promotion()
      await decide(row.id, "promote", { decisions: ALLOWING, note: "go" })
      const { changes } = await listPolicyChanges(db(), { limit: 1 })
      expect(changes[0]?.note).toMatch(/^earned autonomy: .*go$/)
      expect(changes[0]?.note?.length).toBeLessThanOrEqual(300)
    })

    it("when the policy value is no longer the stored before it is CONFLICT, saves nothing and the proposal stays pending", async () => {
      const row = await promotion()
      await db()
        .insert(autonomyPolicies)
        .values({
          version: 2,
          config: {
            ...structuredClone(DEFAULT_POLICY),
            autonomy: { ...DEFAULT_POLICY.autonomy, github_issue: "observe" },
          },
          createdAt: NOW,
          createdBy: FOUNDER,
          note: "a founder narrowed it",
        })
      const before = await counts()
      expect(await outcome(decide(row.id, "promote", { decisions: ALLOWING }))).toEqual({
        code: "CONFLICT",
        message: "The policy changed since this was proposed",
      })
      expect(await counts()).toEqual(before)
      expect((await proposals())[0]).toMatchObject({ status: "pending", decidedBy: null })
      // a founder can still decline it
      await decide(row.id, "decline")
      expect((await proposals())[0]?.status).toBe("declined")
    })

    it("above the ceiling it is BAD_REQUEST with Phase 5's violation, one policy_refused row by the founder, and the proposal stays pending", async () => {
      const row = await promotion()
      const before = await counts()
      const result = await outcome(decide(row.id, "promote", { decisions: FOUNDER_DECISIONS }))
      expect(result.code).toBe("BAD_REQUEST")
      expect(result.message).toMatch(/^Policy refused: autonomy\.github_issue: /)
      expect(await counts()).toEqual({ ...before, audit: before.audit + 1 })
      const [audit] = await db().select().from(policyAudit)
      expect(audit).toMatchObject({
        kind: "policy_refused",
        actorType: "founder",
        actorId: FOUNDER,
      })
      expect((await proposals())[0]).toMatchObject({ status: "pending", decidedBy: null })
    })

    it("a decided proposal is CONFLICT, an unknown one NOT_FOUND, and the wrong kind BAD_REQUEST", async () => {
      const row = await promotion()
      await decide(row.id, "promote", { decisions: ALLOWING })
      expect((await outcome(decide(row.id, "promote", { decisions: ALLOWING }))).code).toBe(
        "CONFLICT",
      )
      expect((await outcome(decide(row.id, "decline"))).code).toBe("CONFLICT")
      expect((await outcome(decide(row.id, "start"))).code).toBe("CONFLICT")
      expect((await outcome(decide("nope", "promote"))).code).toBe("NOT_FOUND")
    })

    it("a declined proposal is not promoted afterwards, though the policy still matches its before", async () => {
      const row = await promotion()
      await decide(row.id, "decline")
      const before = await counts()
      expect((await outcome(decide(row.id, "promote", { decisions: ALLOWING }))).code).toBe(
        "CONFLICT",
      )
      expect(await counts()).toEqual(before)
      expect((await proposals())[0]?.status).toBe("declined")
    })

    it("a forged row (its before equals the live value) is exactly BAD_REQUEST and saves nothing", async () => {
      // the stored policy is the defaults: every autonomy level reads observe, tier1 paths read []
      const bad: Record<string, unknown>[] = [
        {
          changes: [
            { path: "autonomy.github_issue", before: "observe", after: "open_pr" },
            { path: "attempts.perDay", before: 40, after: 60 },
          ],
        },
        { changes: [{ path: "tiers.tier1.paths", before: [], after: ["x"] }], signalClass: null },
        { changes: [{ path: "autonomy.github_issue", before: "observe", after: "auto_merge" }] },
        { changes: [{ path: "autonomy.github_issue", before: "observe", after: "observe" }] },
        {
          changes: [{ path: "autonomy.manual", before: "observe", after: "open_pr" }],
          signalClass: "github_issue",
        },
        {
          // a ladder class and one level up, but the row says it is another class's
          changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
          signalClass: "ci_failure",
        },
        {
          changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
          signalClass: null,
        },
      ]
      for (const [i, over] of bad.entries()) {
        await db()
          .insert(tuningProposals)
          .values({
            id: `bad-${i}`,
            kind: "promotion",
            status: "pending",
            source: "earned_autonomy",
            title: "t",
            evidence: "e",
            risk: "r",
            changes: [],
            signalClass: "github_issue",
            dedupeKey: `bad-${i}`,
            createdAt: NOW,
            ...over,
          } as never)
      }
      await storePolicy(() => undefined)
      const before = await counts()
      for (let i = 0; i < bad.length; i += 1) {
        const r = await outcome(decide(`bad-${i}`, "promote", { decisions: ALLOWING }))
        expect(r.code, `bad-${i}`).toBe("BAD_REQUEST")
      }
      expect(await counts()).toEqual(before)
      expect((await proposals()).every((p) => p.status === "pending")).toBe(true)
    })

    it("promote on an experiment proposal, and start on a promotion, are BAD_REQUEST", async () => {
      const promo = await promotion()
      expect((await outcome(decide(promo.id, "start", { decisions: ALLOWING }))).code).toBe(
        "BAD_REQUEST",
      )
      await db()
        .insert(tuningProposals)
        .values({
          id: "exp-1",
          kind: "experiment",
          status: "pending",
          source: "tuner",
          title: "t",
          evidence: "e",
          risk: "r",
          changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
          dedupeKey: "k",
          createdAt: NOW,
        })
      expect((await outcome(decide("exp-1", "promote", { decisions: ALLOWING }))).code).toBe(
        "BAD_REQUEST",
      )
    })
  })

  describe("decideTuningProposal: start", () => {
    const experimentProposal = async () => {
      for (let i = 0; i < 10; i += 1) {
        const item = await seedItem(db(), { now: ago(1, i), state: "done" })
        await seedAttempt(db(), item.id, {
          number: 1,
          kind: "fix",
          result: "approved",
          now: ago(1),
        })
      }
      await db()
        .update(attempts)
        .set({ finishedAt: ago(1) })
      await tune({ promote: "no" })
      const [row] = await proposals()
      if (!row) throw new Error("no proposal")
      return row
    }

    it("start from an experiment proposal runs the experiment with defaultDraftOf's draft and links proposal_id", async () => {
      const row = await experimentProposal()
      const out = await decide(row.id, "start")
      expect(out).toMatchObject({
        status: "accepted",
        experimentId: expect.any(String),
        policyVersion: 1,
      })
      const [exp] = await db().select().from(experiments)
      expect(exp).toMatchObject({
        id: out.experimentId,
        proposalId: row.id,
        startedBy: FOUNDER,
        title: row.title,
        primaryMetric: "attemptsPerFix",
        windowKind: "days",
        windowN: 7,
        autoKeep: true,
        changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
      })
      expect(exp?.guardrails.map((g) => g.id)).toHaveLength(5)
      expect((await proposals())[0]).toMatchObject({
        status: "accepted",
        experimentId: exp?.id,
        decidedBy: FOUNDER,
      })
      const started = await db()
        .select()
        .from(experimentEvents)
        .where(eq(experimentEvents.experimentId, exp?.id ?? ""))
      expect(started.map((e) => e.kind)).toEqual(["started"])
    })

    it("start is CONFLICT when the policy value is no longer the stored before: no experiment, the proposal stays pending", async () => {
      const row = await experimentProposal()
      await db()
        .insert(autonomyPolicies)
        .values({
          version: 1,
          config: {
            ...structuredClone(DEFAULT_POLICY),
            attempts: { ...DEFAULT_POLICY.attempts, perItem: 2 },
          },
          createdAt: NOW,
          createdBy: FOUNDER,
          note: "x",
        })
      const before = await counts()
      expect(await outcome(decide(row.id, "start"))).toEqual({
        code: "CONFLICT",
        message: "The policy changed since this was proposed",
      })
      expect(await counts()).toEqual(before)
      expect((await proposals())[0]?.status).toBe("pending")
    })

    it("a start that startExperiment refuses leaves the proposal pending", async () => {
      const row = await experimentProposal()
      // three open experiments on other paths hold every slot
      for (const path of [
        "attempts.turnLimit",
        "attempts.timeoutMinutes",
        "headroomReservePercent",
      ]) {
        await db()
          .insert(experiments)
          .values({
            id: path,
            title: "held",
            hypothesis: "h",
            status: "running",
            changes: [{ path, before: 1, after: 2 }],
            primaryMetric: "changeFailRate",
            primaryDirection: "lower",
            guardrails: [{ id: "changeFailRate", limit: 10 }],
            windowKind: "items",
            windowN: 5,
            autoKeep: true,
            widening: false,
            baseVersion: 0,
            appliedVersion: 1,
            baseline: {},
            startedBy: FOUNDER,
            startedAt: NOW,
            createdAt: NOW,
          })
      }
      expect((await outcome(decide(row.id, "start"))).code).toBe("CONFLICT")
      expect((await proposals())[0]).toMatchObject({ status: "pending", experimentId: null })
    })
  })

  describe("startExperiment with a proposalId: the proposal is checked and accepted in the start's own transaction", () => {
    const seedExperimentProposal = (over: Partial<typeof tuningProposals.$inferInsert> = {}) =>
      db()
        .insert(tuningProposals)
        .values({
          id: "prop-1",
          kind: "experiment",
          status: "pending",
          source: "tuner",
          title: "Allow 2 attempts per item instead of 3",
          evidence: "0 of 12 approved items needed a third attempt",
          risk: "Narrowing",
          changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
          dedupeKey: `k-${crypto.randomUUID()}`,
          createdAt: NOW,
          ...over,
        })
    const draftOf = (after = 2, path = "attempts.perItem") => ({
      ...defaultDraftOf({
        title: "Allow 2 attempts per item instead of 3",
        evidence: "0 of 12 approved items needed a third attempt",
        changes: [{ path, before: 3, after }],
      }),
    })
    const startWith = (proposalId: string, draft = draftOf()) =>
      startExperiment(db(), {
        founderId: FOUNDER,
        draft,
        proposalId,
        now: NOW,
        decisions: FOUNDER_DECISIONS,
        enforcement,
      })
    const storePerItem = (n: number) =>
      db()
        .insert(autonomyPolicies)
        .values({
          version: 1,
          config: {
            ...structuredClone(DEFAULT_POLICY),
            attempts: { ...DEFAULT_POLICY.attempts, perItem: n },
          },
          createdAt: NOW,
          createdBy: FOUNDER,
          note: null,
        })

    it("a proposal whose stored before is not the live policy value is CONFLICT: no experiment, no version, the proposal stays pending", async () => {
      // 3 to 2 was approved; a founder has since saved perItem 1, so 'after 2' would now widen
      await seedExperimentProposal()
      await storePerItem(1)
      const before = await counts()
      expect(await outcome(startWith("prop-1"))).toEqual({
        code: "CONFLICT",
        message: "The policy changed since this was proposed",
      })
      expect(await counts()).toEqual(before)
      expect((await proposals())[0]).toMatchObject({
        status: "pending",
        experimentId: null,
        decidedBy: null,
      })
    })

    it("a declined or an accepted proposal is CONFLICT, an unknown one NOT_FOUND, a promotion BAD_REQUEST, and nothing is written", async () => {
      await seedExperimentProposal({ id: "declined", status: "declined" })
      await seedExperimentProposal({ id: "accepted", status: "accepted" })
      await seedExperimentProposal({
        id: "promo",
        kind: "promotion",
        source: "earned_autonomy",
        signalClass: "github_issue",
        changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
      })
      const before = await counts()
      expect((await outcome(startWith("declined"))).code).toBe("CONFLICT")
      expect((await outcome(startWith("accepted"))).code).toBe("CONFLICT")
      expect((await outcome(startWith("nope"))).code).toBe("NOT_FOUND")
      expect((await outcome(startWith("promo"))).code).toBe("BAD_REQUEST")
      expect(await counts()).toEqual(before)
    })

    it("a draft that is not the proposal's change (another value, another path, a second path) is BAD_REQUEST and writes nothing", async () => {
      await seedExperimentProposal()
      const before = await counts()
      for (const draft of [
        draftOf(1),
        draftOf(2, "attempts.perDay"),
        {
          ...draftOf(),
          changes: [
            { path: "attempts.perItem", after: 2 },
            { path: "attempts.perDay", after: 60 },
          ],
        },
      ]) {
        expect((await outcome(startWith("prop-1", draft))).code).toBe("BAD_REQUEST")
      }
      expect(await counts()).toEqual(before)
      expect((await proposals())[0]?.status).toBe("pending")
    })

    it("a start that matches is accepted with experiment_id, decided_by and decided_at in the same commit", async () => {
      await seedExperimentProposal()
      const out = await startWith("prop-1")
      expect((await proposals())[0]).toMatchObject({
        status: "accepted",
        experimentId: out.experimentId,
        decidedBy: FOUNDER,
        decidedAt: NOW,
      })
      const [exp] = await db().select().from(experiments)
      expect(exp).toMatchObject({ proposalId: "prop-1", changes: [{ before: 3, after: 2 }] })
    })

    it("the proposal's acceptance and the experiment commit together: a failure after both leaves the proposal pending", async () => {
      await seedExperimentProposal()
      await db().execute(sql`
        create function hq.t11_refuse_event() returns trigger language plpgsql as
        $$ begin raise exception 'refused by the test'; end $$`)
      await db().execute(
        sql`create trigger t11_refuse_event before insert on hq.experiment_events for each row execute function hq.t11_refuse_event()`,
      )
      try {
        await expect(startWith("prop-1")).rejects.toThrow()
      } finally {
        await db().execute(sql`drop trigger t11_refuse_event on hq.experiment_events`)
        await db().execute(sql`drop function hq.t11_refuse_event()`)
      }
      expect(await counts()).toEqual({ versions: 0, experiments: 0, audit: 0 })
      expect((await proposals())[0]).toMatchObject({ status: "pending", experimentId: null })
      // nothing is stuck: the same start works afterwards
      expect((await startWith("prop-1")).policyVersion).toBe(1)
    })

    it("a stale start through decideTuningProposal is CONFLICT", async () => {
      await seedExperimentProposal()
      await storePerItem(1)
      expect((await outcome(decide("prop-1", "start"))).code).toBe("CONFLICT")
      expect(await db().$count(experiments)).toBe(0)
      expect((await proposals())[0]?.status).toBe("pending")
    })
  })

  describe("getTuning and the waiting count", () => {
    it("lists experiments, pending proposals, the ladder, guardrails, the 20 newest policy changes with experiment links, and experimentPaths", async () => {
      const { startExperiment } = await import("./experiments")
      const started = await startExperiment(db(), {
        founderId: FOUNDER,
        draft: {
          title: "Fewer attempts a day",
          hypothesis: "h",
          changes: [{ path: "attempts.perDay", after: 20 }],
          primaryMetric: "changeFailRate",
          guardrails: [{ id: "changeFailRate" }],
          window: { kind: "items", n: 15 },
        },
        now: NOW,
        decisions: FOUNDER_DECISIONS,
        enforcement,
      })
      for (let i = 1; i <= 10; i += 1) await detected(i)
      await tune()
      const view = await getTuning(db(), { now: NOW, decisions: FOUNDER_DECISIONS, enforcement })
      expect(view.now).toBe(NOW.toISOString())
      expect(view.experiments.map((e) => e.number)).toEqual([1])
      expect(view.proposals).toHaveLength(1)
      expect(view.proposals[0]).toEqual({
        id: expect.any(String),
        kind: "promotion",
        source: "earned_autonomy",
        title: expect.any(String),
        evidence: expect.any(String),
        risk: expect.any(String),
        changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
        createdAt: NOW.toISOString(),
      })
      expect(view.ladder.map((e) => [e.cls, e.enforced])).toEqual([
        ["github_issue", false],
        ["ci_failure", false],
        ["sentry", false],
        ["posthog", false],
      ])
      expect(Object.keys(view.guardrails).sort()).toEqual(
        [
          "attemptsPerFix",
          "changeFailRate",
          "failedRecovery",
          "reworkRate",
          "stillResolved24h",
        ].sort(),
      )
      expect(view.experimentPaths).toEqual(["attempts.perItem", "attempts.perDay"])
      expect(view.changeLog).toHaveLength(1)
      expect(view.changeLog[0]).toMatchObject({
        version: started.policyVersion,
        by: FOUNDER,
        at: NOW.toISOString(),
        experiment: {
          id: started.experimentId,
          number: 1,
          title: "Fewer attempts a day",
          status: "running",
        },
      })
    })

    it("the change log is the 20 newest versions, a founder-only version has no experiment link", async () => {
      for (let v = 1; v <= 25; v += 1) {
        await db()
          .insert(autonomyPolicies)
          .values({
            version: v,
            config: {
              ...structuredClone(DEFAULT_POLICY),
              attempts: { ...DEFAULT_POLICY.attempts, perDay: 10 + v },
            },
            createdAt: NOW,
            createdBy: FOUNDER,
            note: null,
          })
      }
      const view = await getTuning(db(), { now: NOW, decisions: FOUNDER_DECISIONS, enforcement })
      expect(view.changeLog).toHaveLength(20)
      expect(view.changeLog[0]?.version).toBe(25)
      expect(view.changeLog.every((c) => c.experiment === null)).toBe(true)
    })

    it("one experiment whose measure fails is a labelled Not measured, never 0, and the rest of the view is intact", async () => {
      await db()
        .insert(experiments)
        .values({
          id: "e1",
          title: "Cap",
          hypothesis: "h",
          status: "running",
          changes: [{ path: "attempts.perDay", before: 40, after: 20 }],
          primaryMetric: "changeFailRate",
          primaryDirection: "lower",
          guardrails: [{ id: "changeFailRate", limit: 10 }],
          windowKind: "items",
          windowN: 15,
          autoKeep: true,
          widening: false,
          baseVersion: 0,
          appliedVersion: 1,
          baseline: {},
          // an earlier look stored progress; a live view that cannot measure must not show it
          result: {
            progress: { done: 9, of: 15, pct: 60, label: "9 of 15 items" },
            sofar: "9 of 15 items concluded",
          },
          startedBy: FOUNDER,
          startedAt: ago(1),
          createdAt: ago(1),
        })
      // more items than the facts cap in the experiment's window
      const rows = Array.from({ length: 2001 }, (_, i) => ({
        id: `bulk-${i}`,
        title: "bulk",
        repo: "acme/web",
        source: "github_issue" as const,
        state: "triage" as const,
        cycle: 1,
        createdByType: "system" as const,
        createdById: "test",
        createdAt: ago(0, 6),
        updatedAt: ago(0, 6),
        stateChangedAt: ago(0, 6),
      }))
      for (let i = 0; i < rows.length; i += 500) {
        await db()
          .insert(workItems)
          .values(rows.slice(i, i + 500))
      }
      const view = await getTuning(db(), { now: NOW, decisions: FOUNDER_DECISIONS, enforcement })
      expect(view.experiments).toHaveLength(1)
      expect(view.experiments[0]?.progress).toEqual({
        done: 0,
        of: 15,
        pct: 0,
        label: "Not measured",
      })
      expect(view.experiments[0]?.sofar).toBe("")
      expect(view.experiments[0]?.guardrails.map((g) => g.state)).toEqual(["no_data"])
      expect(view.ladder).toHaveLength(4)
    }, 60_000)

    it("an unreadable stored policy is PolicyUnreadable, never read as the defaults", async () => {
      await db()
        .insert(autonomyPolicies)
        .values({
          version: 1,
          config: { nonsense: true } as never,
          createdAt: NOW,
          createdBy: "x",
          note: null,
        })
      await expect(
        getTuning(db(), { now: NOW, decisions: FOUNDER_DECISIONS, enforcement }),
      ).rejects.toMatchObject({ name: "PolicyUnreadable" })
    })

    it("tuningWaitingCount counts awaiting_founder, revert_failed and pending promotions, not running, kept, declined or experiment proposals", async () => {
      const exp = (
        id: string,
        status: "running" | "awaiting_founder" | "revert_failed" | "kept" | "reverted",
      ) =>
        db()
          .insert(experiments)
          .values({
            id,
            title: id,
            hypothesis: "h",
            status,
            changes: [{ path: `attempts.${id}`, before: 1, after: 2 }],
            primaryMetric: "changeFailRate",
            primaryDirection: "lower",
            guardrails: [{ id: "changeFailRate", limit: 10 }],
            windowKind: "items",
            windowN: 5,
            autoKeep: true,
            widening: false,
            baseVersion: 0,
            appliedVersion: 1,
            baseline: {},
            startedBy: FOUNDER,
            startedAt: NOW,
            createdAt: NOW,
          })
      for (const [id, status] of [
        ["a", "running"],
        ["b", "awaiting_founder"],
        ["c", "revert_failed"],
        ["d", "kept"],
        ["e", "reverted"],
      ] as const) {
        await exp(id, status)
      }
      const prop = (
        id: string,
        kind: "experiment" | "promotion",
        status: "pending" | "accepted" | "declined",
      ) =>
        db()
          .insert(tuningProposals)
          .values({
            id,
            kind,
            status,
            source: kind === "promotion" ? "earned_autonomy" : "tuner",
            title: id,
            evidence: "e",
            risk: "r",
            changes: [{ path: "autonomy.github_issue", before: "observe", after: "open_pr" }],
            dedupeKey: id,
            createdAt: NOW,
          })
      await prop("p1", "promotion", "pending")
      await prop("p2", "promotion", "declined")
      await prop("p3", "promotion", "accepted")
      await prop("p4", "experiment", "pending")
      expect(await tuningWaitingCount(db())).toBe(3)
    })

    it("tuningWaitingCount is 0 when hq runs before the tuning tables exist", async () => {
      await db().execute(sql`alter table "hq"."experiments" rename to "experiments_gone"`)
      try {
        expect(await tuningWaitingCount(db())).toBe(0)
      } finally {
        await db().execute(sql`alter table "hq"."experiments_gone" rename to "experiments"`)
      }
    })
  })

  describe("the trust rule in the source", () => {
    const text = readFileSync(
      fileURLToPath(new URL("./tuning-proposals.ts", import.meta.url)),
      "utf8",
    )
    // runTuner and what only it uses sit above this marker; decisions are below it.
    const MARK = "// ---- a founder's decision"
    const FROM = "// ---- what the tuner reads"
    // code only: the imports above FROM and every comment are not what runs
    const tunerPart = text
      .slice(text.indexOf(FROM), text.indexOf(MARK))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")

    it("the marker exists, and nothing above it saves a policy, starts an experiment or names a founder", () => {
      expect(text.indexOf(MARK)).toBeGreaterThan(text.indexOf(FROM))
      expect(tunerPart).toContain("export async function runTuner")
      expect(tunerPart).not.toMatch(
        /\bsavePolicy\b|\bstartExperiment\b|\bfounderId\b|\bdecideTuningProposal\b/,
      )
      expect(tunerPart).not.toMatch(
        /\.update\(autonomyPolicies\)|insert\(autonomyPolicies\)|insert\(experiments\)/,
      )
    })

    it("the file never names FOUNDER_DECISIONS or reads the decisions from anywhere but its parameters", () => {
      expect(text).not.toMatch(/\bFOUNDER_DECISIONS\b/)
    })

    it("the scan is not toothless: it sees a call it forbids", () => {
      expect(/\bsavePolicy\b/.test("await savePolicy(db, {})")).toBe(true)
    })
  })

  describe("nothing the sweep does changes autonomy upward", () => {
    const sweep = readFileSync(
      fileURLToPath(new URL("./experiment-sweep.ts", import.meta.url)),
      "utf8",
    )
    const code = sweep.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

    /** The text of every `savePolicy(...)` call, by balanced parentheses. */
    const saveCalls = (src: string): string[] => {
      const calls: string[] = []
      for (const m of src.matchAll(/\bsavePolicy\(/g)) {
        let depth = 0
        let i = m.index + m[0].length - 1
        const start = i
        for (; i < src.length; i++) {
          if (src[i] === "(") depth++
          else if (src[i] === ")" && --depth === 0) break
        }
        calls.push(src.slice(start, i + 1))
      }
      return calls
    }

    it("it names no founder and every policy save it makes is the system form", () => {
      expect(code).not.toMatch(/\bfounderId\b/)
      const calls = saveCalls(code)
      // restore and demotion: were a call renamed away, the scan would pass on nothing
      expect(calls.length).toBe(2)
      for (const call of calls) {
        expect(call).toMatch(/\bactor:\s*SYSTEM\b/)
        expect(call).toMatch(/\bsystem:\s*\{/)
      }
    })

    it("the one autonomy write is a demotion to open_pr, and auto_merge is only ever compared", () => {
      // every value it writes in a narrowing is open_pr
      expect([...code.matchAll(/\bafter:\s*([^,}\s]+)/g)].map((m) => m[1])).toEqual(['"open_pr"'])
      // auto_merge appears only as the level a class is found at, never as something saved
      const mentions = [...code.matchAll(/(.{0,12})"auto_merge"/g)].map((m) => m[1])
      expect(mentions.length).toBeGreaterThan(0)
      for (const before of mentions) expect(before).toMatch(/(?:===|!==)\s*$/)
    })

    it("the scan is not toothless: it sees a founder form and an upward write", () => {
      expect(saveCalls("await savePolicy(db, { founderId, tx })")[0]).not.toMatch(/system:/)
      expect(/\bafter:\s*([^,}\s]+)/.exec('{ after: "auto_merge" }')?.[1]).toBe('"auto_merge"')
    })
  })

  /** The stored policy's leaf, through the data layer's own reader. */
  async function readPolicyLeaf(path: string): Promise<unknown> {
    const { readPolicy } = await import("./policy")
    let at: unknown = (await readPolicy(db())).policy
    for (const key of path.split(".")) at = (at as Record<string, unknown>)[key]
    return at
  }
})
