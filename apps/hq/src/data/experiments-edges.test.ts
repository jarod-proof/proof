// The edges of experiments.ts that experiments.test.ts does not reach: a direct call with a value the
// schema would have refused, a row a database edit could leave, and what a view reads off measured
// rows (the SDLC fixture written through the real tables).
import { AppError } from "@proof/errors"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { autonomyPolicies, experimentEvents, experiments, policyAudit } from "../db/schema"
import { computeMetricValues } from "../metrics/compute"
import { sdlcFixture } from "../metrics/fixture"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { EXPERIMENT_DECISIONS, type ExperimentStatus } from "../tuning/constants"
import { createHqTestDb } from "../testing"
import { decideExperiment, listExperimentViews, startExperiment } from "./experiments"
import { buildEnforcement } from "./policy"
import { seedSdlcFixture } from "./sdlc.test.helpers"

const T0 = new Date("2026-11-17T12:00:00Z")
const FOUNDER = "founder-1"
const DRAFT = {
  title: "Fewer attempts a day",
  hypothesis: "A tighter daily cap loses no merged work",
  changes: [{ path: "attempts.perDay", after: 20 }],
  primaryMetric: "changeFailRate" as const,
  guardrails: [{ id: "changeFailRate" as const }],
  window: { kind: "items" as const, n: 15 },
}

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (error) {
    if (error instanceof AppError) return { code: error.code, message: error.message }
    throw error
  }
  return { code: "none", message: "" }
}

describe("experiments: edges and views", () => {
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
      sql`truncate table "hq"."experiment_events", "hq"."experiments", "hq"."policy_audit", "hq"."autonomy_policies", "hq"."work_items" restart identity cascade`,
    )
  })

  const start = (o: Partial<Parameters<typeof startExperiment>[1]> = {}) =>
    startExperiment(db(), {
      founderId: FOUNDER,
      draft: DRAFT,
      now: T0,
      decisions: FOUNDER_DECISIONS,
      enforcement: buildEnforcement(false),
      ...o,
    })

  it("a proposal id over 100 characters is BAD_REQUEST and nothing is written", async () => {
    expect((await code(start({ proposalId: "p".repeat(101) }))).code).toBe("BAD_REQUEST")
    expect(await db().$count(experiments)).toBe(0)
    expect(await db().$count(autonomyPolicies)).toBe(0)
  })

  it("an autonomy value that is not a level, and an autoKeep that is not a boolean, are BAD_REQUEST when called directly", async () => {
    const enforcement = buildEnforcement(true)
    const level = await code(
      start({
        enforcement,
        draft: { ...DRAFT, changes: [{ path: "autonomy.ci_failure", after: "bogus" }] },
      }),
    )
    expect(level.code).toBe("BAD_REQUEST")
    expect(level.message).toContain("observe, open_pr or auto_merge")
    const keep = await code(start({ draft: { ...DRAFT, autoKeep: "yes" as never } }))
    expect(keep.code).toBe("BAD_REQUEST")
    expect(keep.message).toContain("autoKeep")
    expect(await db().$count(experiments)).toBe(0)
  })

  it("a decision that is neither keep nor revert is BAD_REQUEST when the data function is called directly", async () => {
    const { experimentId } = await start()
    const out = await code(
      decideExperiment(db(), {
        experimentId,
        decision: "maybe" as never,
        founderId: FOUNDER,
        now: T0,
        decisions: FOUNDER_DECISIONS,
      }),
    )
    expect(out.code).toBe("BAD_REQUEST")
    expect((await db().select().from(experiments))[0]?.status).toBe("running")
  })

  it("a revert of a row naming a path the policy does not hold is BAD_REQUEST and changes nothing (a row a database edit left)", async () => {
    const { experimentId } = await start()
    await db()
      .update(experiments)
      .set({ changes: [{ path: "attempts.bogus", before: 1, after: 2 }] })
      .where(eq(experiments.id, experimentId))
    const versions = await db().$count(autonomyPolicies)
    const out = await code(
      decideExperiment(db(), {
        experimentId,
        decision: "revert",
        founderId: FOUNDER,
        now: T0,
        decisions: FOUNDER_DECISIONS,
      }),
    )
    expect(out.code).toBe("BAD_REQUEST")
    expect(out.message).toContain("attempts.bogus")
    expect(await db().$count(autonomyPolicies)).toBe(versions)
    expect((await db().select().from(experiments))[0]).toMatchObject({
      status: "running",
      decision: null,
    })
    expect(await db().$count(policyAudit)).toBe(1) // only the start's own policy_saved row
  })

  describe("listExperimentViews", () => {
    const insertRow = async (
      over: Partial<typeof experiments.$inferInsert> & { status: ExperimentStatus },
    ) => {
      const id = crypto.randomUUID()
      await db()
        .insert(experiments)
        .values({
          id,
          title: "Seeded",
          hypothesis: "h",
          scopeClass: null,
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
          startedBy: FOUNDER,
          startedAt: T0,
          createdAt: T0,
          ...over,
        })
      return id
    }

    it("reads the guardrail states and the progress of a live experiment off the measured rows", async () => {
      const fx = sdlcFixture()
      await seedSdlcFixture(db())
      const startedAt = new Date("2032-01-02T00:00:00Z")
      await insertRow({
        status: "running",
        startedAt,
        guardrails: [
          { id: "changeFailRate", limit: 10 }, // a guardrail: 20 over 5 merges breaches it
          { id: "failedRecovery", limit: 1 }, // a target: a breach only watches
          { id: "stillResolved24h", limit: 1 }, // a guardrail with a limit it clears
          { id: "attemptsPerFix", limit: 0 }, // a target nothing can be under: watch, or no_data
        ],
      })
      const [view] = await listExperimentViews(db(), fx.now)
      const window = { from: startedAt, to: fx.now }
      const m = computeMetricValues(fx.facts, window)
      expect(m.changeFailRate).toMatchObject({ state: "value", value: 20 })
      const byId = Object.fromEntries((view?.guardrails ?? []).map((g) => [g.id, g]))
      expect(byId.changeFailRate?.state).toBe("breached")
      expect(byId.changeFailRate?.text).toBe("Change failure rate under 10%")
      expect(byId.stillResolved24h?.text).toBe("Still resolved after 24 h over 1%")
      expect(byId.failedRecovery?.text).toBe("Failed change recovery under 1 min")
      expect(byId.attemptsPerFix?.text).toBe("Attempts per fix under 0")
      // a target that is breached watches, never breaches; one with too small a sample says no data
      for (const id of ["failedRecovery", "attemptsPerFix"] as const) {
        const metric = m[id]
        const expected = metric.state === "value" && (metric.n ?? 0) >= 3 ? "watch" : "no_data"
        expect(byId[id]?.state, id).toBe(expected)
      }
      const stillOk = m.stillResolved24h
      expect(byId.stillResolved24h?.state).toBe(
        stillOk.state === "value" && (stillOk.n ?? 0) >= 3 ? "within" : "no_data",
      )
      // progress counts the items with a done or reopened transition inside the window
      const concluded = new Set(
        fx.facts.events
          .filter(
            (e) =>
              e.kind === "transition" &&
              (e.toState === "done" || e.toState === "reopened") &&
              e.at >= startedAt &&
              e.at < fx.now,
          )
          .map((e) => e.itemId),
      ).size
      expect(view?.progress).toMatchObject({ done: Math.min(concluded, 15), of: 15 })
    })

    it("a scoped experiment counts only its class's items", async () => {
      const fx = sdlcFixture()
      await seedSdlcFixture(db())
      const startedAt = new Date("2032-01-02T00:00:00Z")
      await insertRow({
        status: "running",
        startedAt,
        scopeClass: "ci_failure",
        changes: [{ path: "autonomy.ci_failure", before: "observe", after: "open_pr" }],
      })
      const [view] = await listExperimentViews(db(), fx.now)
      const ids = new Set(fx.facts.items.filter((i) => i.source === "ci_failure").map((i) => i.id))
      const concluded = new Set(
        fx.facts.events
          .filter(
            (e) =>
              ids.has(e.itemId) &&
              e.kind === "transition" &&
              (e.toState === "done" || e.toState === "reopened") &&
              e.at >= startedAt &&
              e.at < fx.now,
          )
          .map((e) => e.itemId),
      ).size
      expect(view?.scopeText).toBe("Only ci_failure items")
      expect(view?.changeText).toBe("autonomy.ci_failure observe to open_pr")
      expect(view?.progress.done).toBe(Math.min(concluded, 15))
    })

    it("a baseline of a measured value is the experiment's comparison; one with no data is none", async () => {
      await seedSdlcFixture(db())
      const withBaseline = await insertRow({
        status: "running",
        startedAt: new Date("2032-01-02T00:00:00Z"),
        baseline: {
          metrics: { changeFailRate: { state: "value", value: 5, n: 9 } },
        },
      })
      const [view] = await listExperimentViews(db(), sdlcFixture().now)
      expect(view?.id).toBe(withBaseline)
      expect(view?.sofar).toContain("against a baseline of 5")
    })

    it("every terminal status and decision has a label and a tone, and a stored result is what a terminal one shows", async () => {
      const cases: [ExperimentStatus, (typeof EXPERIMENT_DECISIONS)[number] | null, string][] = [
        ["kept", "kept_auto", "ok"],
        ["kept", "kept_founder", "ok"],
        ["reverted", "reverted_guardrail", "attention"],
        ["reverted", "reverted_regressed", "attention"],
        ["reverted", "reverted_expired", "attention"],
        ["reverted", "reverted_founder", "attention"],
        ["superseded", "superseded", "attention"],
        ["revert_failed", "revert_failed", "bad"],
      ]
      for (const [status, decision] of cases) {
        await insertRow({
          status,
          decision,
          startedAt: T0,
          result: {
            progress: { done: 15, of: 15, pct: 100, label: "15 of 15 items" },
            sofar: "changeFailRate 4 against a baseline of 5",
          },
          ...(status === "revert_failed" ? { widening: true } : {}),
        })
      }
      // a live revert_failed is measured; the terminal ones show what was stored
      const views = await listExperimentViews(db(), T0)
      expect(views).toHaveLength(cases.length)
      const labels = new Set(views.map((v) => v.label))
      expect(labels.size).toBe(cases.length) // every decision reads its own label
      for (const [i, [status, decision, tone]] of cases.entries()) {
        const view = views[cases.length - 1 - i] // newest first
        expect(view, `${status}/${decision}`).toMatchObject({ status, decision, tone })
        expect(view?.label.length).toBeGreaterThan(0)
        if (status !== "revert_failed") {
          expect(view?.progress.label).toBe("15 of 15 items")
          expect(view?.sofar).toBe("changeFailRate 4 against a baseline of 5")
          expect(view?.guardrails.every((g) => g.state === "no_data")).toBe(true)
        }
      }
    })

    it("an awaiting widening with no awaiting_founder event has no expiry yet", async () => {
      await insertRow({ status: "awaiting_founder", widening: true })
      const [view] = await listExperimentViews(db(), T0)
      expect(view).toMatchObject({ awaitingFounder: true, expiresAt: null })
      expect(await db().$count(experimentEvents)).toBe(0)
    })

    it("no experiment is no views, and an unreadable stored policy is not read as the defaults", async () => {
      expect(await listExperimentViews(db(), T0)).toEqual([])
      await insertRow({ status: "kept", decision: "kept_founder" })
      await db()
        .insert(autonomyPolicies)
        .values({
          version: 1,
          config: { nonsense: true } as never,
          createdAt: T0,
          createdBy: "x",
          note: null,
        })
      await expect(listExperimentViews(db(), T0)).rejects.toMatchObject({
        name: "PolicyUnreadable",
      })
    })
  })
})
