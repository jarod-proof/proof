// The experiment sweep on in-process Postgres (PGlite) with a moved clock: it evaluates every live
// experiment, reverts a tripped or regressed one, expires an unkept widening, notices a founder's
// edit, and demotes an auto-merge class. It may only narrow or restore: a widening is kept by a
// founder alone. The races (two sweeps, a founder's revert against a sweep) need two connections and
// are in experiment-sweep-race.test.ts; the one PGlite can show is the last test here.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { setErrorReporter } from "@proof/errors"
import { eq, sql } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import {
  autonomyPolicies,
  experimentEvents,
  experiments,
  policyAudit,
  readinessAttestations,
  readinessResults,
  workItemEvents,
  workItems,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { classifyChange } from "../policy/widening"
import { WIDENING_TTL_DAYS } from "../tuning/constants"
import { createHqTestDb } from "../testing"
import {
  decideExperiment,
  type ExperimentDraft,
  listExperimentViews,
  startExperiment,
} from "./experiments"
import { runExperimentSweep } from "./experiment-sweep"
import * as experimentsModule from "./experiments"
import * as ladderModule from "./ladder"
import { buildEnforcement, listPolicyChanges, readPolicy, savePolicy } from "./policy"
import { seedAttempt, seedItem, seedPullRequest } from "./work.test.helpers"

const T0 = new Date("2026-11-17T12:00:00Z")
const DAY = 86_400_000
const HOUR = 3_600_000
const FOUNDER = "founder-1"
const RECORDED = buildEnforcement(false)
const ENFORCED = buildEnforcement(true)
const after = (days: number, hours = 0) => new Date(T0.getTime() + days * DAY + hours * HOUR)

const BASE: ExperimentDraft = {
  title: "Fewer attempts a day",
  hypothesis: "A tighter daily cap loses no merged work",
  changes: [{ path: "attempts.perDay", after: 20 }],
  primaryMetric: "changeFailRate",
  guardrails: [{ id: "changeFailRate" }],
  window: { kind: "days", n: 7 },
}
const WIDEN: Partial<ExperimentDraft> = { changes: [{ path: "attempts.perDay", after: 60 }] }

/** The sweep's decisions with the sentry ceiling lowered: a restore of anything is then refused. */
const LOWERED: FounderDecisions = {
  ...structuredClone(FOUNDER_DECISIONS),
  levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, sentry: "observe" },
}
/** What the founders would have to decide for a class to sit at auto_merge. */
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

describe("the experiment sweep on in-process Postgres", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  const db = () => test.db
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(async () => {
    await test.close()
  })
  afterEach(() => {
    setErrorReporter(undefined)
    vi.restoreAllMocks()
  })
  beforeEach(async () => {
    // The append-only triggers spare TRUNCATE.
    await db().execute(
      sql`truncate table "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."readiness_results", "hq"."readiness_attestations", "hq"."work_items" restart identity cascade`,
    )
  })

  // ---- fixtures ---------------------------------------------------------------------------------

  const start = (
    draft: Partial<ExperimentDraft> = {},
    o: Partial<Parameters<typeof startExperiment>[1]> = {},
  ) =>
    startExperiment(db(), {
      founderId: FOUNDER,
      draft: { ...BASE, ...draft },
      now: T0,
      decisions: FOUNDER_DECISIONS,
      enforcement: RECORDED,
      ...o,
    })
  const sweep = (now: Date, decisions: FounderDecisions = FOUNDER_DECISIONS) =>
    runExperimentSweep(db(), { now, decisions })

  const founderEdit = async (patch: (p: PolicyConfig) => void, now: Date) => {
    const current = await readPolicy(db())
    const policy = structuredClone(current.policy)
    patch(policy)
    return savePolicy(db(), {
      baseVersion: current.version,
      policy,
      founderId: "founder-2",
      decisions: FOUNDER_DECISIONS,
      now,
    })
  }
  /** A founder's stored policy (version 1) before any experiment, written directly. */
  const storePolicy = async (patch: (p: PolicyConfig) => void) => {
    const config = structuredClone(DEFAULT_POLICY)
    patch(config)
    await db()
      .insert(autonomyPolicies)
      .values({
        version: 1,
        config,
        createdAt: new Date(T0.getTime() - DAY),
        createdBy: FOUNDER,
        note: null,
      })
  }

  const transition = (
    itemId: string,
    at: Date,
    to: "deploy" | "done" | "reopened",
    reason: string,
  ) =>
    db().insert(workItemEvents).values({
      id: crypto.randomUUID(),
      itemId,
      at,
      kind: "transition",
      fromState: null,
      toState: to,
      actorType: "system",
      actorId: "test",
      reason,
      cycle: 1,
    })
  /**
   * `n` github_issue items merged at `at` (a minute apart), the first `reverted` of them reverted an
   * hour later; `done` also closes each of them (a concluded item). Each is created 2 hours earlier.
   */
  async function merges(
    at: Date,
    n: number,
    o: { reverted?: number; done?: boolean; source?: "github_issue" | "ci_failure" } = {},
  ) {
    const ids: string[] = []
    for (let i = 0; i < n; i += 1) {
      const mergedAt = new Date(at.getTime() + i * 60_000)
      const item = await seedItem(db(), {
        source: o.source ?? "github_issue",
        now: new Date(mergedAt.getTime() - 2 * HOUR),
        state: "deploy",
      })
      ids.push(item.id)
      await transition(item.id, mergedAt, "deploy", "pull_request_merged")
      if (i < (o.reverted ?? 0)) {
        await db()
          .insert(workItemEvents)
          .values({
            id: crypto.randomUUID(),
            itemId: item.id,
            at: new Date(mergedAt.getTime() + HOUR),
            kind: "revert_requested",
            fromState: null,
            toState: null,
            actorType: "founder",
            actorId: FOUNDER,
            reason: null,
            cycle: 1,
          })
      }
      if (o.done) {
        await transition(item.id, new Date(mergedAt.getTime() + 2 * HOUR), "done", "window_passed")
      }
    }
    return ids
  }

  const row = async (id: string) => {
    const [r] = await db().select().from(experiments).where(eq(experiments.id, id))
    if (!r) throw new Error("no such experiment")
    return r
  }
  const events = async (id: string) =>
    (await db().select().from(experimentEvents).where(eq(experimentEvents.experimentId, id)))
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .map((e) => e.kind)
  const count = (kind: string) => async (id: string) =>
    (await events(id)).filter((k) => k === kind).length
  const versions = async () => (await db().select().from(autonomyPolicies)).length
  const tableCounts = async () => ({
    versions: await versions(),
    events: (await db().select().from(experimentEvents)).length,
    audit: (await db().select().from(policyAudit)).length,
    experiments: JSON.stringify(await db().select().from(experiments)),
  })
  const refusals = async () =>
    (await db().select().from(policyAudit)).filter((a) => a.kind === "policy_refused")
  const EMPTY = {
    reverted: [],
    kept: [],
    awaitingFounder: [],
    superseded: [],
    revertFailed: [],
    demoted: [],
  }

  // ---- evaluating -------------------------------------------------------------------------------

  it("a running experiment under its window with a clean guardrail stays running and writes one evaluated event, none on an unchanged second sweep", async () => {
    const { experimentId } = await start()
    await merges(after(0, 1), 2)
    const first = await sweep(after(1))
    expect(first).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect((await row(experimentId)).status).toBe("running")
    expect(await count("evaluated")(experimentId)).toBe(1)
    const settled = await tableCounts()
    expect(await sweep(after(1))).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect(await tableCounts()).toEqual(settled)
    // a day later the progress text moved, so one more event
    await sweep(after(2))
    expect(await count("evaluated")(experimentId)).toBe(2)
  })

  it("three merges and one revert since start trips changeFailRate (33.3 over 10): the experiment is reverted_guardrail, policy version +1 has attempts.perDay back at 40, created_by 'system:tuning', its audit row carries the experiment id, one guardrail_tripped and one reverted event", async () => {
    const { experimentId, policyVersion } = await start()
    await merges(after(0, 1), 3, { reverted: 1 })
    const out = await sweep(after(1))
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, reverted: [experimentId] })
    const r = await row(experimentId)
    expect(r).toMatchObject({
      status: "reverted",
      decision: "reverted_guardrail",
      endedVersion: policyVersion + 1,
    })
    const now = await readPolicy(db())
    expect(now.version).toBe(policyVersion + 1)
    expect(now.policy.attempts.perDay).toBe(40)
    expect(now.updatedBy).toBe("system:tuning")
    const saved = (await db().select().from(policyAudit)).find(
      (a) => a.kind === "policy_saved" && a.policyVersion === policyVersion + 1,
    )
    expect(saved).toMatchObject({
      actorType: "system",
      actorId: "system:tuning",
      detail: { system: "restore", experimentId, paths: ["attempts.perDay"] },
    })
    expect(await count("guardrail_tripped")(experimentId)).toBe(1)
    expect(await count("reverted")(experimentId)).toBe(1)
    const tripped = (await db().select().from(experimentEvents)).find(
      (e) => e.kind === "guardrail_tripped",
    )
    expect(tripped?.detail).toMatchObject({ tripped: [{ id: "changeFailRate", limit: 10 }] })
  })

  it("two merges and one revert (n 2) does not trip", async () => {
    const { experimentId } = await start()
    await merges(after(0, 1), 2, { reverted: 1 })
    const out = await sweep(after(1))
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect((await row(experimentId)).status).toBe("running")
    expect(await versions()).toBe(1)
  })

  it("a complete clean narrowing experiment with autoKeep is kept_auto; a complete clean widening one is awaiting_founder and the sweep never keeps it", async () => {
    await merges(after(-10), 4) // the baseline: four clean merges, changeFailRate 0
    const narrow = await start({ window: { kind: "days", n: 1 } })
    const wide = await start({
      changes: [{ path: "attempts.perItem", after: 5 }],
      window: { kind: "days", n: 1 },
    })
    await merges(after(0, 1), 3) // clean merges in the window: primary 0, no worse than baseline 0
    const out = await sweep(after(1, 1))
    expect(out).toMatchObject({
      ...EMPTY,
      evaluated: 2,
      kept: [narrow.experimentId],
      awaitingFounder: [wide.experimentId],
    })
    expect(await row(narrow.experimentId)).toMatchObject({
      status: "kept",
      decision: "kept_auto",
      endedVersion: null,
    })
    expect(await row(wide.experimentId)).toMatchObject({
      status: "awaiting_founder",
      widening: true,
    })
    expect(await versions()).toBe(2) // the keep changed no policy
    expect(await count("awaiting_founder")(wide.experimentId)).toBe(1)
    // a later sweep never keeps the widening
    expect(await sweep(after(3))).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect((await row(wide.experimentId)).status).toBe("awaiting_founder")
  })

  it("a regressed primary metric reverts", async () => {
    await merges(after(-10), 4) // baseline changeFailRate 0
    const { experimentId } = await start({
      guardrails: [{ id: "reworkRate" }],
      window: { kind: "days", n: 1 },
    })
    await merges(after(0, 1), 2, { reverted: 1 }) // 50 against a baseline of 0, n 2: no guardrail
    const out = await sweep(after(1, 1))
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, reverted: [experimentId] })
    expect(await row(experimentId)).toMatchObject({
      status: "reverted",
      decision: "reverted_regressed",
    })
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(40)
  })

  // ---- a founder's edit --------------------------------------------------------------------------

  it("a founder edit of the path mid-experiment makes it superseded and leaves the founder's value; a system demotion of its autonomy path does not supersede it", async () => {
    const edited = await start()
    await founderEdit((p) => void (p.attempts.perDay = 30), after(0, 2))
    const out = await sweep(after(1))
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, superseded: [edited.experimentId] })
    expect(await row(edited.experimentId)).toMatchObject({
      status: "superseded",
      decision: "superseded",
    })
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(30)
    expect(await versions()).toBe(2) // no system version: the founder's value stands
    expect(await count("superseded")(edited.experimentId)).toBe(1)

    // a system version (a demotion) after the applied one is not a founder's edit
    const kept = await start(
      { changes: [{ path: "attempts.perItem", after: 2 }] },
      { now: after(2) },
    )
    await savePolicy(db(), {
      actor: { type: "system", id: "system:tuning" },
      note: "a narrowing",
      decisions: FOUNDER_DECISIONS,
      now: after(2, 1),
      system: {
        kind: "narrow",
        changes: [{ path: "attempts.perItem", before: 2, after: 1 }],
      },
    })
    const again = await sweep(after(3))
    expect(again).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect((await row(kept.experimentId)).status).toBe("running")
  })

  it("a superseded two-path experiment: the untouched widening path is restored by the system, the founder's path is not", async () => {
    const { experimentId } = await start({
      changes: [
        { path: "attempts.perDay", after: 60 },
        { path: "attempts.perItem", after: 5 },
      ],
    })
    await founderEdit((p) => void (p.attempts.perItem = 4), after(0, 2)) // v2, the founder's own
    const out = await sweep(after(1))
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, superseded: [experimentId] })
    const now = await readPolicy(db())
    expect(now.version).toBe(3)
    expect(now.updatedBy).toBe("system:tuning")
    expect(now.policy.attempts.perDay).toBe(40) // the system restored the untouched widening path
    expect(now.policy.attempts.perItem).toBe(4) // the founder's value stands
    const log = (await listPolicyChanges(db(), { limit: 1 })).changes[0]
    expect(log?.changes.map((c) => c.path)).toEqual(["attempts.perDay"])
    expect(await row(experimentId)).toMatchObject({ status: "superseded", endedVersion: 3 })
  })

  it("a superseded experiment whose restore of a remaining widening path is refused becomes revert_failed and stays live, so no widening outlives its trial", async () => {
    await storePolicy((p) => void (p.autonomy.sentry = "open_pr"))
    const { experimentId } = await start({
      changes: [
        { path: "attempts.perDay", after: 60 },
        { path: "attempts.perItem", after: 5 },
      ],
    })
    await founderEdit((p) => void (p.attempts.perItem = 4), after(0, 2))
    const before = await versions()
    const out = await sweep(after(1), LOWERED)
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, revertFailed: [experimentId] })
    expect(await row(experimentId)).toMatchObject({ status: "revert_failed" })
    expect(await versions()).toBe(before)
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(60) // untouched, still held
    expect(await refusals()).toHaveLength(1)
    // the path stays held: another experiment on it is a CONFLICT
    await expect(
      start({ changes: [{ path: "attempts.perDay", after: 30 }] }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    })
    // idempotent: the same refusal again writes nothing
    const settled = await tableCounts()
    expect(await sweep(after(2), LOWERED)).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect(await tableCounts()).toEqual(settled)
  })

  // ---- the end of a widening ---------------------------------------------------------------------

  it("a widening awaiting a founder stays live at 6 days 23 h and is restored at 7 days (reverted_expired, version +1 by system:tuning, value back); a founder Keep before then stops it; a non-widening one is never expired", async () => {
    const wide = await start({ ...WIDEN, window: { kind: "days", n: 1 } })
    const founderKept = await start({
      changes: [{ path: "attempts.perItem", after: 5 }],
      window: { kind: "days", n: 1 },
    })
    const narrow = await start(
      {
        changes: [{ path: "headroomReservePercent", after: 10 }],
        window: { kind: "days", n: 1 },
        autoKeep: false,
      },
      { enforcement: ENFORCED },
    )
    // the window ends at day 1: all three wait for a founder; the sweep writes the event at `now`
    const ended = after(1)
    const first = await sweep(ended)
    expect(first.awaitingFounder.sort()).toEqual(
      [wide.experimentId, founderKept.experimentId, narrow.experimentId].sort(),
    )
    // the anchor is the one listExperimentViews reads
    const views = await listExperimentViews(db(), ended)
    const wideView = views.find((v) => v.id === wide.experimentId)
    expect(wideView?.expiresAt).toBe(
      new Date(ended.getTime() + WIDENING_TTL_DAYS * DAY).toISOString(),
    )

    const founderKeeps = await decideExperiment(db(), {
      experimentId: founderKept.experimentId,
      decision: "keep",
      founderId: FOUNDER,
      now: after(5),
      decisions: FOUNDER_DECISIONS,
    })
    expect(founderKeeps.status).toBe("kept")

    const settled = await tableCounts()
    const early = await sweep(new Date(ended.getTime() + WIDENING_TTL_DAYS * DAY - HOUR))
    expect(early).toMatchObject({ ...EMPTY, evaluated: 2 })
    expect(await tableCounts()).toEqual(settled)
    expect((await row(wide.experimentId)).status).toBe("awaiting_founder")

    const expiry = new Date(ended.getTime() + WIDENING_TTL_DAYS * DAY)
    const out = await sweep(expiry)
    expect(out).toMatchObject({ ...EMPTY, evaluated: 2, reverted: [wide.experimentId] })
    expect(await row(wide.experimentId)).toMatchObject({
      status: "reverted",
      decision: "reverted_expired",
    })
    const now = await readPolicy(db())
    expect(now.policy.attempts.perDay).toBe(40)
    expect(now.updatedBy).toBe("system:tuning")
    expect(now.policy.attempts.perItem).toBe(5) // the founder kept that one

    // a non-widening experiment waits for a founder for ever
    const much = await sweep(after(400))
    expect(much).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect((await row(narrow.experimentId)).status).toBe("awaiting_founder")
  })

  it("an items-window experiment with 4 of 15 items ends at ITEMS_WINDOW_MAX_DAYS and waits for a founder, so a widening is live at most 14 + 7 days", async () => {
    const { experimentId } = await start({ ...WIDEN, window: { kind: "items", n: 15 } })
    await merges(after(0, 1), 4, { done: true })
    expect(await sweep(after(13, 23))).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect((await row(experimentId)).status).toBe("running")
    const end = after(14)
    expect(await sweep(end)).toMatchObject({ ...EMPTY, awaitingFounder: [experimentId] })
    const expiry = new Date(end.getTime() + WIDENING_TTL_DAYS * DAY)
    expect(await sweep(new Date(expiry.getTime() - HOUR))).toMatchObject({ ...EMPTY })
    expect(await sweep(expiry)).toMatchObject({ ...EMPTY, reverted: [experimentId] })
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(40)
  })

  // ---- a revert that cannot happen ---------------------------------------------------------------

  it("after lowering the founder ceiling the restore is refused by validatePolicy: revert_failed and its event are committed, the policy is untouched, a needs-you count of 1, and one policy_refused row (actor system, id system:tuning) was written after the commit", async () => {
    await storePolicy((p) => void (p.autonomy.sentry = "open_pr"))
    const { experimentId } = await start()
    await merges(after(0, 1), 3, { reverted: 1 })
    const before = await versions()
    const out = await sweep(after(1), LOWERED)
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, revertFailed: [experimentId] })
    expect(await row(experimentId)).toMatchObject({
      status: "revert_failed",
      decision: "revert_failed",
    })
    expect(await events(experimentId)).toContain("revert_failed")
    expect(await versions()).toBe(before)
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(20)
    const needsYou = (await listExperimentViews(db(), after(1))).filter(
      (v) => v.status === "revert_failed",
    )
    expect(needsYou).toHaveLength(1)
    const refused = await refusals()
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ actorType: "system", actorId: "system:tuning" })
    expect(refused[0]?.at.getTime()).toBe(after(1).getTime())
    // a revert_failed experiment goes no further: nothing is written again
    const settled = await tableCounts()
    expect(await sweep(after(2), LOWERED)).toMatchObject({ ...EMPTY, evaluated: 1 })
    expect(await tableCounts()).toEqual(settled)
    // the way out: a founder edits the path, and the next sweep reads it as superseded
    await founderEdit((p) => void (p.attempts.perDay = 15), after(3))
    expect(await sweep(after(4), LOWERED)).toMatchObject({ ...EMPTY, superseded: [experimentId] })
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(15)
  })

  it("a restore refused at the TTL step is revert_failed too", async () => {
    await storePolicy((p) => void (p.autonomy.sentry = "open_pr"))
    const { experimentId } = await start({ ...WIDEN, window: { kind: "days", n: 1 } })
    await sweep(after(1))
    expect((await row(experimentId)).status).toBe("awaiting_founder")
    const out = await sweep(after(1 + WIDENING_TTL_DAYS), LOWERED)
    expect(out).toMatchObject({ ...EMPTY, revertFailed: [experimentId] })
    expect((await row(experimentId)).status).toBe("revert_failed")
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(60)
    expect(await refusals()).toHaveLength(1)
  })

  it("a second sweep returns empty arrays and writes no row", async () => {
    const { experimentId } = await start()
    await merges(after(0, 1), 3, { reverted: 1 })
    expect((await sweep(after(1))).reverted).toEqual([experimentId])
    const settled = await tableCounts()
    expect(await sweep(after(1))).toEqual({ ...EMPTY, evaluated: 0 })
    expect(await tableCounts()).toEqual(settled)
  })

  // ---- demotion ----------------------------------------------------------------------------------

  const ago = (days: number) => new Date(T0.getTime() - days * DAY)
  async function seedUndoChecks() {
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
          probedAt: new Date(T0.getTime() - HOUR),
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
          expiresAt: new Date(T0.getTime() + 20 * DAY),
        })
    }
  }
  async function mergedPr(daysAgo: number, end: "done" | "reopened", prNumber: number) {
    const item = await seedItem(db(), {
      source: "github_issue",
      now: ago(daysAgo),
      state: end === "done" ? "done" : "reopened",
    })
    await seedAttempt(db(), item.id, { number: 1, kind: "fix", now: ago(daysAgo) })
    await seedPullRequest(db(), item.id, {
      number: prNumber,
      state: "merged",
      mergedAt: ago(daysAgo),
    })
    const mergedAt = new Date(ago(daysAgo).getTime() + HOUR)
    await transition(item.id, mergedAt, "deploy", "pull_request_merged")
    await transition(
      item.id,
      new Date(mergedAt.getTime() + 600_000),
      end === "done" ? "done" : "reopened",
      end === "done" ? "window_passed" : "recurrence",
    )
  }
  const autoMergeClass = async (extra: (p: PolicyConfig) => void = () => undefined) => {
    await storePolicy((p) => {
      p.autonomy.github_issue = "auto_merge"
      extra(p)
    })
    await seedUndoChecks()
    for (let i = 1; i <= 6; i += 1) await mergedPr(i, "done", 100 + i)
    await mergedPr(7, "reopened", 300)
    await mergedPr(8, "reopened", 301)
  }

  it("an auto_merge class (decisions passed in allow it) with 2 reopens in 20 is demoted to open_pr by the system and the change log shows it; a class whose autonomy path a live experiment holds is skipped", async () => {
    await autoMergeClass()
    const out = await runExperimentSweep(db(), { now: T0, decisions: ALLOWING })
    expect(out).toMatchObject({ ...EMPTY, evaluated: 0, demoted: ["github_issue"] })
    const log = (await listPolicyChanges(db(), { limit: 1 })).changes[0]
    expect(log).toMatchObject({
      version: 2,
      by: "system:tuning",
      note: "earned autonomy: 2 reopens in 20 items",
      changes: [{ path: "autonomy.github_issue", before: "auto_merge", after: "open_pr" }],
    })
    // a second sweep: the class is at open_pr now, so nothing is due
    const settled = await tableCounts()
    expect(await runExperimentSweep(db(), { now: T0, decisions: ALLOWING })).toEqual({
      ...EMPTY,
      evaluated: 0,
    })
    expect(await tableCounts()).toEqual(settled)
  })

  it("a class whose autonomy path a live experiment holds is not demoted", async () => {
    await storePolicy((p) => void (p.autonomy.github_issue = "open_pr"))
    await seedUndoChecks()
    for (let i = 1; i <= 6; i += 1) await mergedPr(i, "done", 100 + i)
    await mergedPr(7, "reopened", 300)
    await mergedPr(8, "reopened", 301)
    // a widening trial lifts the class to auto_merge: it holds the path
    await start(
      { changes: [{ path: "autonomy.github_issue", after: "auto_merge" }] },
      { decisions: ALLOWING, enforcement: ENFORCED },
    )
    const before = await versions()
    const out = await runExperimentSweep(db(), { now: after(0, 1), decisions: ALLOWING })
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, demoted: [] })
    expect(await versions()).toBe(before)
  })

  it("a demotion refused because the sentry ceiling was lowered (every save of this policy is then refused) is skipped, and its policy_refused row follows the commit", async () => {
    // sentry sits at open_pr, then the founders lower its ceiling: every save of this policy is refused
    await autoMergeClass((p) => void (p.autonomy.sentry = "open_pr"))
    const out = await runExperimentSweep(db(), {
      now: T0,
      decisions: { ...ALLOWING, levelCeiling: { ...ALLOWING.levelCeiling, sentry: "observe" } },
    })
    expect(out.demoted).toEqual([])
    expect(await versions()).toBe(1)
    const refused = await refusals()
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({
      actorType: "system",
      actorId: "system:tuning",
      subject: "autonomy.github_issue",
    })
  })

  it("a class a founder moved below auto_merge between the ladder read and the demotion is left alone: nothing is saved, no policy_refused row, the founder's value stands", async () => {
    await autoMergeClass()
    // the sweep reads the ladder (github_issue at auto_merge, demotion due), and a founder lowers the
    // class before the demotion's own transaction looks at the stored value
    const original = ladderModule.ladderFor
    let moved = false
    vi.spyOn(ladderModule, "ladderFor").mockImplementation(async (...args) => {
      const ladder = await original(...args)
      if (!moved) {
        moved = true
        await founderEdit((p) => void (p.autonomy.github_issue = "open_pr"), T0)
      }
      return ladder
    })
    const out = await runExperimentSweep(db(), { now: T0, decisions: ALLOWING })
    expect(moved).toBe(true)
    expect(out).toMatchObject({ ...EMPTY, evaluated: 0 })
    expect(await versions()).toBe(2) // the starting policy and the founder's own edit, nothing else
    expect((await readPolicy(db())).policy.autonomy.github_issue).toBe("open_pr")
    expect(await refusals()).toHaveLength(0)
    const log = (await listPolicyChanges(db(), { limit: 5 })).changes
    expect(log.map((c) => c.by)).not.toContain("system:tuning")
  })

  // ---- one failed measure does not stop the others ------------------------------------------------

  /** One more item than the facts cap, all created at `created`: a window holding them is over the cap. */
  const bulkItems = (created: Date) =>
    db()
      .insert(workItems)
      .values(
        Array.from({ length: 2001 }, (_, i) => ({
          id: crypto.randomUUID(),
          title: `Bulk ${i}`,
          repo: "acme/web",
          source: "github_issue" as const,
          state: "triage" as const,
          cycle: 1,
          createdByType: "system" as const,
          createdById: "test",
          createdAt: created,
          updatedAt: created,
          stateChangedAt: created,
        })),
      )

  it("one experiment whose measure fails (more than 2000 items in its window) is recorded and skipped: the others are still swept", async () => {
    const stuck = await start({ changes: [{ path: "attempts.perItem", after: 2 }] })
    const expiring = await start({ ...WIDEN, window: { kind: "days", n: 1 } })
    await sweep(after(1)) // the widening waits for a founder at day 1
    expect((await row(expiring.experimentId)).status).toBe("awaiting_founder")
    // 2001 items created in the stuck experiment's window: its measure is BAD_REQUEST
    await bulkItems(after(1, 1))
    const reported: Record<string, unknown>[] = []
    setErrorReporter((_error, context) => void reported.push(context ?? {}))
    const out = await sweep(after(1 + WIDENING_TTL_DAYS))
    expect(out.reverted).toEqual([expiring.experimentId])
    expect((await row(expiring.experimentId)).status).toBe("reverted")
    // the facts cap is recorded against the experiment it hit, and not a reason to stop the others
    expect(reported).toContainEqual(
      expect.objectContaining({ rule: "experiment_measure", experimentId: stuck.experimentId }),
    )
    // its window ended by the clock (7 days) while it could not be measured: it waits for a founder
    expect(out.awaitingFounder).toEqual([stuck.experimentId])
    expect((await row(stuck.experimentId)).status).toBe("awaiting_founder")
  }, 60_000)

  it("an experiment that cannot be measured and is not a widening waits for a founder when its window ends, and is never expired", async () => {
    const { experimentId } = await start({ changes: [{ path: "attempts.perItem", after: 2 }] })
    await bulkItems(after(0, 1))
    expect(await sweep(after(3))).toMatchObject({ ...EMPTY, evaluated: 1 }) // window still open
    expect((await row(experimentId)).status).toBe("running")
    expect(await sweep(after(7))).toMatchObject({ ...EMPTY, awaitingFounder: [experimentId] })
    expect(await events(experimentId)).toContain("awaiting_founder")
    const settled = await tableCounts()
    for (const day of [8, 7 + WIDENING_TTL_DAYS, 60]) {
      expect(await sweep(after(day))).toMatchObject({ ...EMPTY, evaluated: 1 })
    }
    expect(await tableCounts()).toEqual(settled) // no expiry, no new row: a founder decides
    expect((await row(experimentId)).status).toBe("awaiting_founder")
    expect((await readPolicy(db())).policy.attempts.perItem).toBe(2)
  }, 60_000)

  it("a measure that fails for any reason but the facts cap is recorded against that experiment and the others are still swept", async () => {
    const broken = await start({ changes: [{ path: "attempts.perItem", after: 2 }] })
    const expiring = await start({ ...WIDEN, window: { kind: "days", n: 1 } })
    await sweep(after(1)) // the widening waits for a founder
    const eventsBefore = await events(broken.experimentId)
    const original = experimentsModule.measureExperiment
    // the sweep goes oldest first, so the first measure it asks for is the broken one's
    let calls = 0
    vi.spyOn(experimentsModule, "measureExperiment").mockImplementation(async (...args) => {
      calls += 1
      if (calls === 1) throw new Error("the facts store fell over")
      return original(...args)
    })
    const reported: Record<string, unknown>[] = []
    setErrorReporter((_error, context) => void reported.push(context ?? {}))
    const out = await sweep(after(1 + WIDENING_TTL_DAYS))
    expect(out.reverted).toEqual([expiring.experimentId])
    expect(reported).toContainEqual(
      expect.objectContaining({ rule: "experiment_sweep", experimentId: broken.experimentId }),
    )
    // a fault is not a cap: the experiment is neither judged nor moved on, it is tried again next time
    expect((await row(broken.experimentId)).status).toBe("running")
    expect(await events(broken.experimentId)).toEqual(eventsBefore)
  }, 60_000)

  it("a widening that cannot be measured when its window ends waits for a founder, so the 7 days still apply", async () => {
    const { experimentId } = await start({ ...WIDEN, window: { kind: "days", n: 1 } })
    const created = after(0, 1)
    await bulkItems(created)
    expect(await sweep(after(0, 12))).toMatchObject({ ...EMPTY, evaluated: 1 }) // window still open
    expect((await row(experimentId)).status).toBe("running")
    expect(await sweep(after(1))).toMatchObject({ ...EMPTY, awaitingFounder: [experimentId] })
    expect(await sweep(after(1 + WIDENING_TTL_DAYS))).toMatchObject({
      ...EMPTY,
      reverted: [experimentId],
    })
    expect((await readPolicy(db())).policy.attempts.perDay).toBe(40)
  }, 60_000)

  // ---- SYSTEM_ACTOR_DECISION: no -----------------------------------------------------------------

  it("with SYSTEM_ACTOR_DECISION no a tripped guardrail sets awaiting_founder with the reason and builds no system save at all", async () => {
    const { experimentId } = await start({}, { systemActor: "no" })
    await merges(after(0, 1), 3, { reverted: 1 })
    const out = await runExperimentSweep(db(), {
      now: after(1),
      decisions: FOUNDER_DECISIONS,
      systemActor: "no",
    })
    expect(out).toMatchObject({ ...EMPTY, evaluated: 1, awaitingFounder: [experimentId] })
    expect((await row(experimentId)).status).toBe("awaiting_founder")
    const awaiting = (await db().select().from(experimentEvents)).find(
      (e) => e.kind === "awaiting_founder",
    )
    expect(awaiting?.detail).toMatchObject({ reason: expect.stringContaining("changeFailRate") })
    expect(await versions()).toBe(1) // nothing was restored
    const later = await runExperimentSweep(db(), {
      now: after(40),
      decisions: FOUNDER_DECISIONS,
      systemActor: "no",
    })
    expect(later).toMatchObject({ ...EMPTY }) // nothing is restored later either
    expect(await versions()).toBe(1)
  })

  // ---- never widens ------------------------------------------------------------------------------

  it("no sweep ever produces a widening diff (50 seeded random experiments: every system version is a narrowing or a verified restore of exactly the experiment's own paths)", async () => {
    const lcg = (seed: number) => {
      let s = seed >>> 0
      return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0
        return s / 2 ** 32
      }
    }
    const stats = { restores: 0, narrows: 0, systemVersions: 0 }
    for (let seq = 1; seq <= 50; seq += 1) {
      await db().execute(
        sql`truncate table "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."work_items" restart identity cascade`,
      )
      const rnd = lcg(seq * 104_729)
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T
      const paths = pick([
        [{ path: "attempts.perDay", after: pick([10, 20, 60, 90]) }],
        [{ path: "attempts.perItem", after: pick([1, 2, 5, 7]) }],
        [
          { path: "attempts.perDay", after: pick([20, 60]) },
          { path: "attempts.perItem", after: pick([2, 6]) },
        ],
      ])
      const started = await start({
        changes: paths,
        window: { kind: pick(["days", "items"] as const), n: pick([1, 3, 7]) },
        autoKeep: rnd() < 0.7,
      })
      const mine = new Map(
        (await row(started.experimentId)).changes.map((c) => [c.path, c.before] as const),
      )
      // random trouble: merges, reverts, and a founder who edits a path
      const reverted = Math.floor(rnd() * 3)
      await merges(after(0, 1), 1 + Math.floor(rnd() * 4), { reverted, done: rnd() < 0.5 })
      let day = 0
      for (let step = 0; step < 4; step += 1) {
        day += 1 + Math.floor(rnd() * 5)
        if (rnd() < 0.3) {
          const path = pick(paths).path
          await founderEdit(
            (p) => {
              const [a, b] = path.split(".") as ["attempts", "perDay" | "perItem"]
              p[a][b] = 1 + Math.floor(rnd() * 8)
            },
            after(day, -1),
          ).catch(() => undefined)
        }
        await sweep(after(day))
      }
      for (const v of (await listPolicyChanges(db(), { limit: 50 })).changes) {
        if (v.by !== "system:tuning") continue
        stats.systemVersions += 1
        expect(v.changes.length).toBeGreaterThanOrEqual(1)
        for (const c of v.changes) {
          expect(mine.has(c.path), `${c.path} is one of the experiment's own paths`).toBe(true)
          const narrows = classifyChange(c) === "narrows"
          const restore = JSON.stringify(c.after) === JSON.stringify(mine.get(c.path))
          expect(
            narrows || restore,
            `${c.path} ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`,
          ).toBe(true)
          if (restore && !narrows) stats.restores += 1
          else stats.narrows += 1
        }
      }
    }
    // not vacuous: the sequences did produce system versions
    expect(stats.systemVersions).toBeGreaterThan(10)
  }, 600_000)

  // ---- a founder's revert against a sweep (the part of the race PGlite can show) ----------------

  // The sweep reads an experiment, measures it (outside any transaction: the facts load opens its
  // own), and only then opens its transaction. Whatever commits in between is what the in-lock
  // re-read of the status exists for. PGlite cannot interleave two transactions, but it can run a
  // whole one inside that gap, which is exactly the case: the measure is made to wait for it.
  describe("a decision that commits between the sweep's first read and its transaction", () => {
    const inTheGap = (during: () => Promise<unknown>) => {
      const original = experimentsModule.measureExperiment
      let armed = true // only the first measure waits; a nested sweep measures for real
      return vi
        .spyOn(experimentsModule, "measureExperiment")
        .mockImplementation(async (...args) => {
          if (armed) {
            armed = false
            await during()
          }
          return original(...args)
        })
    }
    afterEach(() => vi.restoreAllMocks())

    it("a founder's revert is never overwritten: the sweep re-reads the status inside the lock and stands aside", async () => {
      const { experimentId } = await start()
      await merges(after(0, 1), 3, { reverted: 1 })
      const spy = inTheGap(() =>
        decideExperiment(db(), {
          experimentId,
          decision: "revert",
          founderId: FOUNDER,
          now: after(1),
          decisions: FOUNDER_DECISIONS,
        }),
      )
      const out = await sweep(after(1))
      expect(spy).toHaveBeenCalledTimes(1) // the gap was really crossed
      expect(out).toMatchObject({ ...EMPTY, evaluated: 0 })
      expect(await row(experimentId)).toMatchObject({
        status: "reverted",
        decision: "reverted_founder",
      })
      expect(await versions()).toBe(2) // the start and the founder's revert, nothing else
      expect(await count("reverted")(experimentId)).toBe(1)
      expect(await count("revert_failed")(experimentId)).toBe(0)
      expect(await refusals()).toHaveLength(0)
    })

    it("a second sweep that commits first leaves one revert and one policy version", async () => {
      const { experimentId } = await start()
      await merges(after(0, 1), 3, { reverted: 1 })
      let nested: Awaited<ReturnType<typeof sweep>> | null = null
      inTheGap(async () => {
        nested = await sweep(after(1))
      })
      const out = await sweep(after(1))
      expect(nested).toMatchObject({ reverted: [experimentId] })
      expect(out).toMatchObject({ ...EMPTY, evaluated: 0 })
      expect(await row(experimentId)).toMatchObject({
        status: "reverted",
        decision: "reverted_guardrail",
      })
      expect(await versions()).toBe(2)
      expect(await count("reverted")(experimentId)).toBe(1)
      expect(await count("revert_failed")(experimentId)).toBe(0)
    })
  })
})

describe("what only the sweep may do", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url))
  const source = readFileSync(join(dir, "experiment-sweep.ts"), "utf8")

  it("the sweep never saves a policy as a founder: no savePolicy call carries a founderId, and it names no founder constant", () => {
    expect(source).not.toMatch(/founderId/)
    expect(source).not.toMatch(/FOUNDER_DECISIONS/)
    expect(source).toMatch(/system:tuning/)
    // every savePolicy call in the file is a system form
    const calls = source.match(/savePolicy\(/g) ?? []
    const systemForms = source.match(/actor: SYSTEM/g) ?? []
    expect(calls.length).toBeGreaterThan(0)
    expect(systemForms.length).toBe(calls.length)
  })
})
