// Starting, keeping and reverting an experiment on in-process Postgres (PGlite). The policy version
// and the experiment row commit together; only a founder starts, keeps or reverts here. The races
// (two starts, a keep against a revert) need two connections and are in experiments-race.test.ts.
import { AppError } from "@proof/errors"
import { desc, eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  autonomyPolicies,
  experimentEvents,
  experiments,
  policyAudit,
  tuningProposals,
} from "../db/schema"
import { computeMetricValues } from "../metrics/compute"
import { sdlcFixture } from "../metrics/fixture"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { LIVE_EXPERIMENT_STATUSES, type ExperimentStatus } from "../tuning/constants"
import { createHqTestDb } from "../testing"
import {
  decideExperiment,
  type ExperimentDraft,
  listExperimentViews,
  startExperiment,
} from "./experiments"
import { buildEnforcement, readPolicy, savePolicy } from "./policy"
import { seedSdlcFixture } from "./sdlc.test.helpers"

const T0 = new Date("2026-11-17T12:00:00Z")
const DAY = 86_400_000
const FOUNDER = "founder-1"
const OTHER_FOUNDER = "founder-2"
const RECORDED = buildEnforcement(false) // hq's default registry: only the attempt counts enforced
const ENFORCED = buildEnforcement(true) // run_policy_dispatch registered: autonomy and headroom too

const BASE: ExperimentDraft = {
  title: "Fewer attempts a day",
  hypothesis: "A tighter daily cap loses no merged work",
  changes: [{ path: "attempts.perDay", after: 20 }],
  primaryMetric: "changeFailRate",
  guardrails: [{ id: "changeFailRate" }],
  window: { kind: "items", n: 15 },
}

const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (error) {
    if (error instanceof AppError) return { code: error.code, message: error.message }
    throw error
  }
  return { code: "none", message: "" }
}

describe("experiments on in-process Postgres", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  const db = () => test.db
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(async () => {
    await test.close()
  })
  beforeEach(async () => {
    // The append-only triggers spare TRUNCATE.
    await db().execute(
      sql`truncate table "hq"."experiment_events", "hq"."experiments", "hq"."tuning_proposals", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."work_items" restart identity cascade`,
    )
  })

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
  const decide = (
    experimentId: string,
    decision: "keep" | "revert",
    o: Partial<Parameters<typeof decideExperiment>[1]> = {},
  ) =>
    decideExperiment(db(), {
      experimentId,
      decision,
      founderId: FOUNDER,
      now: new Date(T0.getTime() + DAY),
      decisions: FOUNDER_DECISIONS,
      ...o,
    })
  const versions = () => db().$count(autonomyPolicies)
  const row = async (id: string) => {
    const [r] = await db().select().from(experiments).where(eq(experiments.id, id))
    if (!r) throw new Error("no such experiment")
    return r
  }
  const eventKinds = async (id: string) =>
    (await db().select().from(experimentEvents).where(eq(experimentEvents.experimentId, id))).map(
      (e) => e.kind,
    )
  const setStatus = (id: string, status: ExperimentStatus) =>
    db().update(experiments).set({ status }).where(eq(experiments.id, id))
  const auditRows = async (kind: "policy_refused" | "action_refused" | "policy_saved") =>
    db().select().from(policyAudit).where(eq(policyAudit.kind, kind))
  /** A founder's own save of the whole policy (what the Runner screen does). */
  const founderSave = async (patch: (p: PolicyConfig) => void, decisions = FOUNDER_DECISIONS) => {
    const cur = await readPolicy(db())
    const next = structuredClone(cur.policy)
    patch(next)
    return savePolicy(db(), {
      baseVersion: cur.version,
      policy: next,
      founderId: OTHER_FOUNDER,
      decisions,
      now: T0,
    })
  }
  const currentValue = async (read: (p: PolicyConfig) => unknown) =>
    read((await readPolicy(db())).policy)

  describe("startExperiment", () => {
    it("a narrowing experiment (attempts.perDay 40 to 20) saves policy version +1: running, widening false, baseline stored, applied_version = base_version + 1", async () => {
      await founderSave((p) => {
        p.attempts.perItem = 2
      })
      const before = await readPolicy(db())
      const out = await start()
      expect(out).toMatchObject({ number: 1, policyVersion: before.version + 1, widening: false })
      const r = await row(out.experimentId)
      expect(r).toMatchObject({
        status: "running",
        widening: false,
        baseVersion: before.version,
        appliedVersion: before.version + 1,
        endedVersion: null,
        scopeClass: null,
        title: BASE.title,
        hypothesis: BASE.hypothesis,
        primaryMetric: "changeFailRate",
        primaryDirection: "lower",
        windowKind: "items",
        windowN: 15,
        autoKeep: true,
        startedBy: FOUNDER,
        decision: null,
        proposalId: null,
      })
      expect(r.changes).toEqual([{ path: "attempts.perDay", before: 40, after: 20 }])
      expect(r.guardrails).toEqual([{ id: "changeFailRate", limit: 10 }])
      // the baseline is 30 days before now, as a record of every metric
      expect(r.baseline).toMatchObject({
        from: new Date(T0.getTime() - 30 * DAY).toISOString(),
        to: T0.toISOString(),
        scopeClass: null,
        metrics: { changeFailRate: { state: "no_data", value: null } },
      })
      // the saved version is the founder's, with the experiment in its note, and only that leaf moved
      const [v] = await db().select().from(autonomyPolicies).orderBy(desc(autonomyPolicies.version))
      expect(v).toMatchObject({
        version: before.version + 1,
        createdBy: FOUNDER,
        note: `Experiment #1: ${BASE.title}`,
      })
      expect((v?.config as PolicyConfig | undefined)?.attempts.perDay).toBe(20)
      expect(await eventKinds(out.experimentId)).toEqual(["started"])
      const [ev] = await db().select().from(experimentEvents)
      expect(ev).toMatchObject({ actorType: "founder", actorId: FOUNDER })
    })

    it("works over a policy never saved (version 0): base_version 0, applied_version 1", async () => {
      const out = await start()
      const r = await row(out.experimentId)
      expect([r.baseVersion, r.appliedVersion, out.policyVersion]).toEqual([0, 1, 1])
    })

    it("the baseline is the 30 days before now over the stored items, scoped to the class of an autonomy path", async () => {
      const fx = sdlcFixture()
      await seedSdlcFixture(db())
      const out = await start(
        {
          changes: [{ path: "autonomy.github_issue", after: "open_pr" }],
        },
        { now: fx.now, enforcement: ENFORCED },
      )
      const r = await row(out.experimentId)
      const window = { from: new Date(fx.now.getTime() - 30 * DAY), to: fx.now }
      const expected = computeMetricValues(fx.facts, window, { signalClass: "github_issue" })
      expect(r.scopeClass).toBe("github_issue")
      expect(r.baseline).toMatchObject({ scopeClass: "github_issue" })
      const metrics = (r.baseline as { metrics: typeof expected }).metrics
      expect(metrics.changeFailRate).toEqual(expected.changeFailRate)
      expect(metrics.itemsResolved).toEqual(expected.itemsResolved)
    })

    it("the policy version and the experiment row commit together: an experiment insert made to fail leaves no new policy version", async () => {
      await db().execute(sql`
        create function hq.t9_refuse_experiment() returns trigger language plpgsql as
        $$ begin raise exception 'refused by the test'; end $$`)
      await db().execute(
        sql`create trigger t9_refuse before insert on hq.experiments for each row execute function hq.t9_refuse_experiment()`,
      )
      try {
        await expect(start()).rejects.toThrow()
      } finally {
        await db().execute(sql`drop trigger t9_refuse on hq.experiments`)
        await db().execute(sql`drop function hq.t9_refuse_experiment()`)
      }
      expect(await versions()).toBe(0)
      expect(await db().$count(experiments)).toBe(0)
      expect(await auditRows("policy_saved")).toEqual([])
      // and nothing is stuck: the same start works afterwards
      expect((await start()).policyVersion).toBe(1)
    })

    it("a started event that fails AFTER the policy was saved rolls the saved version back: no new version, no policy_saved row, no experiment row", async () => {
      // The experiment row is inserted before savePolicy and the event after it, so a trigger on the
      // events table fails only once the version is written: this is what proves `tx` is passed.
      await db().execute(sql`
        create function hq.t9_refuse_event() returns trigger language plpgsql as
        $$ begin raise exception 'refused by the test'; end $$`)
      await db().execute(
        sql`create trigger t9_refuse_event before insert on hq.experiment_events for each row execute function hq.t9_refuse_event()`,
      )
      try {
        await expect(start()).rejects.toThrow()
      } finally {
        await db().execute(sql`drop trigger t9_refuse_event on hq.experiment_events`)
        await db().execute(sql`drop function hq.t9_refuse_event()`)
      }
      expect(await versions()).toBe(0)
      expect(await auditRows("policy_saved")).toEqual([])
      expect(await db().$count(experiments)).toBe(0)
      expect(await db().$count(experimentEvents)).toBe(0)
      expect((await start()).policyVersion).toBe(1)
    })

    it("a saved version that does not hold what the row says (a trigger rewrote it) is INTERNAL and rolls back", async () => {
      await db().execute(sql`
        create function hq.t9_rewrite_policy() returns trigger language plpgsql as
        $$ begin new.config := jsonb_set(new.config, '{attempts,perDay}', '7'); return new; end $$`)
      await db().execute(
        sql`create trigger t9_rewrite_policy before insert on hq.autonomy_policies for each row execute function hq.t9_rewrite_policy()`,
      )
      try {
        await expect(start()).rejects.toMatchObject({ code: "INTERNAL" })
      } finally {
        await db().execute(sql`drop trigger t9_rewrite_policy on hq.autonomy_policies`)
        await db().execute(sql`drop function hq.t9_rewrite_policy()`)
      }
      expect(await versions()).toBe(0)
      expect(await db().$count(experiments)).toBe(0)
      expect(await auditRows("policy_saved")).toEqual([])
    })

    it("a widening experiment (attempts.perDay 40 to 60) is accepted as widening true", async () => {
      const out = await start({ changes: [{ path: "attempts.perDay", after: 60 }] })
      expect(out.widening).toBe(true)
      expect((await row(out.experimentId)).widening).toBe(true)
      expect(await currentValue((p) => p.attempts.perDay)).toBe(60)
    })

    it("a mixed draft is widening when any one change widens", async () => {
      const out = await start({
        changes: [
          { path: "attempts.perDay", after: 20 },
          { path: "attempts.perItem", after: 5 },
        ],
      })
      expect(out.widening).toBe(true)
    })

    it.each([
      "tiers.tier1.paths",
      "flags.autoDispatch",
      "guardrails.changeFailRate.limit",
      "autonomy.manual",
      "autonomy.readiness_setup",
      "notifications.everything_else",
      "attempts.unknown",
    ])(
      "%s is not a setting an experiment may change: BAD_REQUEST and nothing is saved",
      async (path) => {
        const out = await failure(
          start({ changes: [{ path, after: 1 }] }, { enforcement: ENFORCED }),
        )
        expect(out.code).toBe("BAD_REQUEST")
        expect(out.message).not.toContain("nothing enforces")
        expect(await versions()).toBe(0)
        expect(await db().$count(experiments)).toBe(0)
      },
    )

    it.each([
      ["attempts.turnLimit", 30],
      ["headroomReservePercent", 10],
      ["autonomy.ci_failure", "open_pr"],
    ])(
      "%s is a candidate nothing enforces under the shipped enforcement: BAD_REQUEST 'nothing enforces this setting', accepted when the injected enforcement says enforced",
      async (path, after) => {
        const refused = await failure(start({ changes: [{ path, after }] }))
        expect(refused).toMatchObject({ code: "BAD_REQUEST" })
        expect(refused.message).toContain("nothing enforces this setting")
        expect(await versions()).toBe(0)
        const enforcement = { ...ENFORCED, turnLimit: "enforced" as const }
        const ok = await start({ changes: [{ path, after }] }, { enforcement })
        expect(ok.policyVersion).toBe(1)
      },
    )

    it("autonomy.sentry to auto_merge under the shipped ceiling is BAD_REQUEST 'Policy refused: autonomy.sentry', writes no experiment and exactly one policy_refused row by the founder, and no action_refused row", async () => {
      const out = await failure(
        start(
          { changes: [{ path: "autonomy.sentry", after: "auto_merge" }] },
          { enforcement: ENFORCED },
        ),
      )
      expect(out.code).toBe("BAD_REQUEST")
      expect(out.message).toMatch(/^Policy refused: autonomy\.sentry: /)
      expect(await db().$count(experiments)).toBe(0)
      expect(await db().$count(experimentEvents)).toBe(0)
      expect(await versions()).toBe(0)
      const refused = await auditRows("policy_refused")
      expect(refused).toHaveLength(1)
      expect(refused[0]).toMatchObject({ actorType: "founder", actorId: FOUNDER })
      expect(await auditRows("action_refused")).toEqual([])
    })

    it("a path held by a live experiment is CONFLICT for each live status, and is accepted once the first is kept, reverted or superseded, with before = the value then live", async () => {
      const first = await start({ changes: [{ path: "attempts.perDay", after: 60 }] })
      for (const status of LIVE_EXPERIMENT_STATUSES) {
        await setStatus(first.experimentId, status)
        const out = await failure(start({ changes: [{ path: "attempts.perDay", after: 30 }] }))
        expect(out.code, status).toBe("CONFLICT")
        expect(out.message, status).toContain("attempts.perDay")
      }
      expect(await db().$count(experiments)).toBe(1)
      for (const [i, status] of (["kept", "reverted", "superseded"] as const).entries()) {
        await setStatus(first.experimentId, status)
        const second = await start({ changes: [{ path: "attempts.perDay", after: 30 + i }] })
        const r = await row(second.experimentId)
        // the widened value 60 is what was live: it is the before of the next, never 40 again
        expect(r.changes).toEqual([
          {
            path: "attempts.perDay",
            before: await currentValueBefore(r.baseVersion),
            after: 30 + i,
          },
        ])
        await setStatus(second.experimentId, "kept")
      }
    })

    /** The value at a stored version: what the experiment saw. */
    const currentValueBefore = async (version: number) => {
      const [v] = await db()
        .select()
        .from(autonomyPolicies)
        .where(eq(autonomyPolicies.version, version))
      return (v?.config as PolicyConfig | undefined)?.attempts.perDay
    }

    it("a fourth live experiment is CONFLICT whatever mix of live statuses", async () => {
      const enforcement = {
        ...ENFORCED,
        turnLimit: "enforced" as const,
        timeoutMinutes: "enforced" as const,
      }
      const paths = [
        ["attempts.perDay", 20],
        ["attempts.perItem", 2],
        ["attempts.turnLimit", 30],
        ["attempts.timeoutMinutes", 10],
      ] as const
      const ids: string[] = []
      for (const [path, after] of paths.slice(0, 3)) {
        ids.push((await start({ changes: [{ path, after }] }, { enforcement })).experimentId)
      }
      for (const mix of [
        ["running", "awaiting_founder", "revert_failed"],
        ["revert_failed", "revert_failed", "running"],
        ["awaiting_founder", "awaiting_founder", "awaiting_founder"],
      ] as const) {
        for (const [i, status] of mix.entries()) await setStatus(ids[i] as string, status)
        const [path, after] = paths[3]
        const out = await failure(start({ changes: [{ path, after }] }, { enforcement }))
        expect(out.code, mix.join()).toBe("CONFLICT")
      }
      expect(await db().$count(experiments)).toBe(3)
      // a terminal one no longer counts
      await setStatus(ids[0] as string, "kept")
      const [path, after] = paths[3]
      expect((await start({ changes: [{ path, after }] }, { enforcement })).number).toBe(4)
    })

    it("a guardrail limit looser than the policy's is BAD_REQUEST; equal or tighter is stored", async () => {
      const loose = await failure(start({ guardrails: [{ id: "changeFailRate", limit: 11 }] }))
      expect(loose.code).toBe("BAD_REQUEST")
      const looseMin = await failure(start({ guardrails: [{ id: "stillResolved24h", limit: 80 }] }))
      expect(looseMin.code).toBe("BAD_REQUEST")
      expect(await versions()).toBe(0)
      const out = await start({
        guardrails: [
          { id: "changeFailRate", limit: 8 },
          { id: "stillResolved24h", limit: 90 },
          { id: "reworkRate" },
        ],
      })
      expect((await row(out.experimentId)).guardrails).toEqual([
        { id: "changeFailRate", limit: 8 },
        { id: "stillResolved24h", limit: 90 },
        { id: "reworkRate", limit: 10 },
      ])
    })

    it("the policy's own guardrail limits are the default and the bound (a founder tightened one)", async () => {
      await founderSave((p) => {
        p.guardrails.changeFailRate.limit = 5
      })
      expect(
        (await failure(start({ guardrails: [{ id: "changeFailRate", limit: 7 }] }))).code,
      ).toBe("BAD_REQUEST")
      const out = await start({ guardrails: [{ id: "changeFailRate" }] })
      expect((await row(out.experimentId)).guardrails).toEqual([{ id: "changeFailRate", limit: 5 }])
    })

    it("with SYSTEM_ACTOR_DECISION no a widening draft is BAD_REQUEST and a narrowing one is accepted", async () => {
      const widening = await failure(
        start({ changes: [{ path: "attempts.perDay", after: 60 }] }, { systemActor: "no" }),
      )
      expect(widening.code).toBe("BAD_REQUEST")
      expect(await versions()).toBe(0)
      const narrowing = await start({}, { systemActor: "no" })
      expect(narrowing.widening).toBe(false)
    })

    it("every path must change: a no-op path inside a multi-path draft is BAD_REQUEST", async () => {
      const out = await failure(
        start({
          changes: [
            { path: "attempts.perDay", after: 20 },
            { path: "attempts.perItem", after: 3 }, // already 3
          ],
        }),
      )
      expect(out.code).toBe("BAD_REQUEST")
      expect(out.message).toContain("attempts.perItem")
      expect(await versions()).toBe(0)
    })

    it("the data layer validates what the schema also does: shape, caps, distinct paths and guardrails, windows", async () => {
      const bad: Partial<ExperimentDraft>[] = [
        { title: "" },
        { title: "x".repeat(121) },
        { hypothesis: "" },
        { hypothesis: "h".repeat(501) },
        { changes: [] },
        {
          changes: [
            { path: "attempts.perDay", after: 20 },
            { path: "attempts.perDay", after: 10 },
          ],
        },
        {
          changes: [
            { path: "attempts.perDay", after: 20 },
            { path: "attempts.perItem", after: 2 },
            { path: "attempts.turnLimit", after: 30 },
            { path: "attempts.timeoutMinutes", after: 10 },
          ],
        },
        { changes: [{ path: "attempts.perDay", after: Number.NaN }] },
        { changes: [{ path: "attempts.perDay", after: "20" }] },
        { guardrails: [] },
        { guardrails: [{ id: "changeFailRate" }, { id: "changeFailRate" }] },
        { guardrails: [{ id: "changeFailRate", limit: Number.NaN }] },
        { guardrails: [{ id: "changeFailRate", limit: -1 }] },
        { window: { kind: "days", n: 31 } },
        { window: { kind: "days", n: 0 } },
        { window: { kind: "items", n: 101 } },
        { window: { kind: "items", n: 1.5 } },
        { primaryMetric: "nonsense" as never },
        { primaryMetric: "deployFrequency" },
      ]
      for (const draft of bad) {
        const out = await failure(start(draft, { enforcement: ENFORCED }))
        expect(out.code, JSON.stringify(draft)).toBe("BAD_REQUEST")
      }
      expect(await versions()).toBe(0)
      // the edges are accepted
      const edge = await start(
        { title: "t".repeat(120), hypothesis: "h".repeat(500), window: { kind: "days", n: 30 } },
        { enforcement: ENFORCED },
      )
      expect(edge.number).toBe(1)
    })

    it("a pending proposal of the draft's own change is linked and accepted, and the direction follows the metric", async () => {
      await db()
        .insert(tuningProposals)
        .values({
          id: "prop-1",
          kind: "experiment",
          status: "pending",
          source: "tuner",
          title: "Fewer attempts a day",
          evidence: "e",
          risk: "r",
          changes: [{ path: "attempts.perDay", before: 40, after: 20 }],
          dedupeKey: "k",
          createdAt: T0,
        })
      const out = await start({ primaryMetric: "stillResolved24h" }, { proposalId: "prop-1" })
      expect(await row(out.experimentId)).toMatchObject({
        proposalId: "prop-1",
        primaryDirection: "higher",
      })
    })

    it("an unreadable stored policy is refused and nothing is written", async () => {
      await db()
        .insert(autonomyPolicies)
        .values({
          version: 1,
          config: { nonsense: true } as never,
          createdAt: T0,
          createdBy: "x",
          note: null,
        })
      await expect(start()).rejects.toMatchObject({ name: "PolicyUnreadable" })
      expect(await db().$count(experiments)).toBe(0)
    })
  })

  describe("decideExperiment", () => {
    it("keep from running is CONFLICT and changes nothing", async () => {
      const { experimentId } = await start()
      const before = await versions()
      expect((await failure(decide(experimentId, "keep"))).code).toBe("CONFLICT")
      expect((await row(experimentId)).status).toBe("running")
      expect(await versions()).toBe(before)
    })

    it("keep is CONFLICT from every status but awaiting_founder", async () => {
      const { experimentId } = await start()
      for (const status of ["kept", "reverted", "superseded", "revert_failed"] as const) {
        await setStatus(experimentId, status)
        expect((await failure(decide(experimentId, "keep"))).code, status).toBe("CONFLICT")
      }
    })

    it("keep from awaiting_founder is kept_founder with no new policy version and the config still live", async () => {
      const { experimentId } = await start({ changes: [{ path: "attempts.perDay", after: 60 }] })
      await setStatus(experimentId, "awaiting_founder")
      const before = await versions()
      const at = new Date(T0.getTime() + 2 * DAY)
      expect(await decide(experimentId, "keep", { note: "good", now: at })).toEqual({
        status: "kept",
      })
      expect(await versions()).toBe(before)
      expect(await currentValue((p) => p.attempts.perDay)).toBe(60)
      expect(await row(experimentId)).toMatchObject({
        status: "kept",
        decision: "kept_founder",
        decisionNote: "good",
        decidedBy: FOUNDER,
        decidedAt: at,
        endedVersion: null,
      })
      expect(await eventKinds(experimentId)).toEqual(["started", "kept"])
    })

    it("revert from running restores the path to its before value as the founder and ends reverted_founder with ended_version", async () => {
      const { experimentId, policyVersion } = await start()
      expect(await currentValue((p) => p.attempts.perDay)).toBe(20)
      expect(await decide(experimentId, "revert", { note: "no thanks" })).toEqual({
        status: "reverted",
      })
      expect(await currentValue((p) => p.attempts.perDay)).toBe(40)
      const r = await row(experimentId)
      expect(r).toMatchObject({
        status: "reverted",
        decision: "reverted_founder",
        decisionNote: "no thanks",
        decidedBy: FOUNDER,
        endedVersion: policyVersion + 1,
      })
      const [newest] = await db()
        .select()
        .from(autonomyPolicies)
        .orderBy(desc(autonomyPolicies.version))
        .limit(1)
      expect(newest).toMatchObject({ version: policyVersion + 1, createdBy: FOUNDER })
      expect(await eventKinds(experimentId)).toEqual(["started", "reverted"])
    })

    it("revert is accepted from awaiting_founder and revert_failed, and CONFLICT once terminal", async () => {
      for (const status of ["awaiting_founder", "revert_failed"] as const) {
        const { experimentId } = await start()
        await setStatus(experimentId, status)
        expect(await decide(experimentId, "revert")).toEqual({ status: "reverted" })
        expect(await currentValue((p) => p.attempts.perDay)).toBe(40)
      }
      const { experimentId } = await start()
      for (const status of ["kept", "reverted", "superseded"] as const) {
        await setStatus(experimentId, status)
        expect((await failure(decide(experimentId, "revert"))).code, status).toBe("CONFLICT")
      }
    })

    it("a revert of a multi-path experiment restores every path", async () => {
      const { experimentId } = await start({
        changes: [
          { path: "attempts.perDay", after: 20 },
          { path: "attempts.perItem", after: 2 },
        ],
      })
      await decide(experimentId, "revert")
      expect(await currentValue((p) => [p.attempts.perDay, p.attempts.perItem])).toEqual([40, 3])
    })

    it("a founder revert writes every path back to its before, over a value a founder saved after the experiment started (pinned: no supersede check here)", async () => {
      const { experimentId } = await start()
      await founderSave((p) => {
        p.attempts.perDay = 30 // a founder's own later save of the experiment's path
      })
      expect(await currentValue((p) => p.attempts.perDay)).toBe(30)
      expect(await decide(experimentId, "revert")).toEqual({ status: "reverted" })
      expect(await currentValue((p) => p.attempts.perDay)).toBe(40)
      expect(await row(experimentId)).toMatchObject({ status: "reverted", decidedBy: FOUNDER })
    })

    it("a revert when every path is already back at its before saves nothing and still ends the experiment", async () => {
      const { experimentId } = await start()
      await founderSave((p) => {
        p.attempts.perDay = 40
      })
      const before = await versions()
      expect(await decide(experimentId, "revert")).toEqual({ status: "reverted" })
      expect(await versions()).toBe(before)
      expect(await row(experimentId)).toMatchObject({
        status: "reverted",
        decision: "reverted_founder",
        endedVersion: before,
      })
    })

    it("a founder revert that validatePolicy refuses is BAD_REQUEST, leaves the experiment unchanged and writes one policy_refused row by the founder", async () => {
      await founderSave((p) => {
        p.autonomy.github_issue = "open_pr"
      })
      const { experimentId } = await start()
      const before = await versions()
      const lowered: FounderDecisions = {
        ...structuredClone(FOUNDER_DECISIONS),
        levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, github_issue: "observe" },
      }
      const out = await failure(decide(experimentId, "revert", { decisions: lowered }))
      expect(out.code).toBe("BAD_REQUEST")
      expect(out.message).toMatch(/^Policy refused: autonomy\.github_issue/)
      expect(await row(experimentId)).toMatchObject({ status: "running", decision: null })
      expect(await versions()).toBe(before)
      expect(await currentValue((p) => p.attempts.perDay)).toBe(20)
      expect(await eventKinds(experimentId)).toEqual(["started"])
      const refused = await auditRows("policy_refused")
      expect(refused).toHaveLength(1)
      expect(refused[0]).toMatchObject({ actorType: "founder", actorId: FOUNDER })
    })

    it("an unknown experiment id is NOT_FOUND", async () => {
      expect((await failure(decide(crypto.randomUUID(), "revert"))).code).toBe("NOT_FOUND")
      expect((await failure(decide("not-an-id", "keep"))).code).toBe("NOT_FOUND")
    })

    it("a note over 300 characters is BAD_REQUEST", async () => {
      const { experimentId } = await start()
      const out = await failure(decide(experimentId, "revert", { note: "n".repeat(301) }))
      expect(out.code).toBe("BAD_REQUEST")
      expect((await row(experimentId)).status).toBe("running")
    })
  })

  describe("listExperimentViews", () => {
    it("a running experiment reads its progress, change text, scope and guardrails from stored rows", async () => {
      const { experimentId } = await start()
      const views = await listExperimentViews(db(), T0)
      expect(views).toHaveLength(1)
      expect(views[0]).toMatchObject({
        id: experimentId,
        number: 1,
        title: BASE.title,
        hypothesis: BASE.hypothesis,
        status: "running",
        tone: "ok",
        widening: false,
        decision: null,
        awaitingFounder: false,
        expiresAt: null,
        startedAt: T0.toISOString(),
        changeText: "attempts.perDay 40 to 20",
        scopeText: "Every class",
        progress: { done: 0, of: 15, pct: 0, label: "0 of 15 items" },
      })
      expect(views[0]?.guardrails).toEqual([
        { id: "changeFailRate", text: "Change failure rate under 10%", state: "no_data" },
      ])
    })

    it("an awaiting widening shows awaitingFounder and when the sweep restores it unless kept", async () => {
      const { experimentId } = await start({ changes: [{ path: "attempts.perDay", after: 60 }] })
      await setStatus(experimentId, "awaiting_founder")
      const at = new Date(T0.getTime() + 3 * DAY)
      await db().insert(experimentEvents).values({
        id: crypto.randomUUID(),
        experimentId,
        at,
        kind: "awaiting_founder",
        actorType: "system",
        actorId: "system:tuning",
        detail: null,
      })
      const [view] = await listExperimentViews(db(), new Date(T0.getTime() + 4 * DAY))
      expect(view).toMatchObject({
        status: "awaiting_founder",
        awaitingFounder: true,
        tone: "attention",
      })
      expect(view?.expiresAt).toBe(new Date(at.getTime() + 7 * DAY).toISOString())
    })

    it("a reverted experiment shows its decision and is never measured again; newest first", async () => {
      const a = await start()
      await decide(a.experimentId, "revert")
      const b = await start({ changes: [{ path: "attempts.perItem", after: 2 }] })
      const views = await listExperimentViews(db(), new Date(T0.getTime() + 2 * DAY))
      expect(views.map((v) => v.id)).toEqual([b.experimentId, a.experimentId])
      expect(views[1]).toMatchObject({ status: "reverted", decision: "reverted_founder" })
      expect(views[1]?.progress.label).not.toMatch(/^\d+ of /)
    })
  })

  describe("the stored row is what the policy holds", () => {
    it("after start, the saved version's value at every path equals the row's after (what a later restore checks)", async () => {
      const { experimentId } = await start({
        changes: [
          { path: "attempts.perDay", after: 20 },
          { path: "attempts.perItem", after: 2 },
        ],
      })
      const r = await row(experimentId)
      const [saved] = await db()
        .select()
        .from(autonomyPolicies)
        .where(eq(autonomyPolicies.version, r.appliedVersion))
      const cfg = saved?.config as PolicyConfig
      expect(r.changes.map((c) => [c.path, c.after])).toEqual([
        ["attempts.perDay", cfg.attempts.perDay],
        ["attempts.perItem", cfg.attempts.perItem],
      ])
      expect(DEFAULT_POLICY.attempts.perDay).toBe(40)
    })
  })
})
