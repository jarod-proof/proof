import { AppError } from "@proof/errors"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { attempts, policyAudit, runs, spend, workItemEvents, workItems } from "../db/schema"
import { computeSdlc } from "../metrics/compute"
import { sdlcFixture } from "../metrics/fixture"
import type { SdlcFacts, SdlcView } from "../metrics/types"
import { DEFAULT_GUARDRAILS } from "../policy/guardrails"
import { DEFAULT_POLICY } from "../policy/defaults"
import { createHqTestDb } from "../testing"
import { createGoal } from "./goals"
import { insertPolicyVersion } from "./policy"
import { FACTS_ITEM_CAP, getSdlc, loadSdlcFacts } from "./sdlc"
import { insertBoxRun, insertSpend, resetSdlc, seedSdlcFixture, usdText } from "./sdlc.test.helpers"
import { toUnits } from "./money"
import { runCostsByRun } from "./work-board"

const EMPTY: SdlcFacts = {
  items: [],
  events: [],
  attempts: [],
  goals: [],
  connected: { sources: ["github_issue", "ci_failure", "manual"], deploys: false },
}

const tile = (view: SdlcView, id: string) =>
  view.groups.flatMap((g) => g.tiles).find((t) => t.id === id)!

describe("the SDLC facts loader and getSdlc (in-process Postgres)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(async () => {
    await test.close()
  })
  beforeEach(async () => {
    await resetSdlc(test.db)
  })
  const db = () => test.db
  const { now } = sdlcFixture()

  async function refusal(promise: Promise<unknown>): Promise<AppError> {
    try {
      await promise
    } catch (error) {
      if (error instanceof AppError) return error
      throw error
    }
    throw new Error("expected a rejection")
  }

  it("getSdlc returns the Task 4 values for the inserted fixture", async () => {
    await seedSdlcFixture(db())
    const view = await getSdlc(db(), { range: "7d", now })

    // The whole view equals the pure computation over the fixture (no goals inserted here), with
    // an empty previous period: nothing exists before 2032-01-03.
    const { facts } = sdlcFixture()
    const expected = computeSdlc(
      { ...facts, goals: [] },
      { range: "7d", now, guardrails: DEFAULT_GUARDRAILS, prevFacts: EMPTY },
    )
    expect(view).toEqual(expected)

    // And the numbers of Tasks 3-4, written out.
    expect(tile(view, "changeFailRate")).toMatchObject({
      state: "value",
      value: 20,
      n: 5,
      guardrail: { state: "breached", limit: 10 },
    })
    expect(tile(view, "reworkRate")).toMatchObject({ value: 20, n: 5 })
    expect(tile(view, "itemsResolved").value).toBe(3)
    expect(view.series.map((s) => s.count)).toEqual([0, 2, 0, 1, 0, 0, 0])
    expect(tile(view, "autoResolvedShare")).toMatchObject({ state: "value", value: 0, n: 3 })
    expect(tile(view, "autoResolvedShare").note).toContain(
      "a merge approval or a merge by a person is a touch",
    )
    expect(tile(view, "touchesPerItem")).toMatchObject({ value: 1 })
    expect(tile(view, "attemptsPerFix")).toMatchObject({
      value: 1.5,
      n: 4,
      guardrail: { state: "watch" },
    })
    expect(tile(view, "attemptsPerFix").note).toContain("25%")
    expect(tile(view, "triagePrecision")).toMatchObject({ value: 80, n: 5 })
    expect(tile(view, "costPerResolved")).toMatchObject({ value: 1.33, unit: "usd" })
    expect(tile(view, "stillResolved24h")).toMatchObject({
      value: 100,
      n: 3,
      guardrail: { state: "within" },
    })
    expect(tile(view, "signalToMerged")).toMatchObject({ value: 68.5, n: 4 })
    expect(tile(view, "leadTime")).toMatchObject({ value: 53.5, n: 4 })
    expect(tile(view, "signalToFirstAction")).toMatchObject({ value: 6, n: 5 })
    expect(tile(view, "failedRecovery")).toMatchObject({ value: 90, n: 1 })
    expect(tile(view, "deployFrequency")).toMatchObject({ state: "not_connected" })
    expect(view.sources.find((s) => s.source === "github_issue")).toMatchObject({
      items: 3,
      autoResolvedPct: 0,
      medianMinutes: 68.5,
      reopened: 1,
    })
    expect(view.sources.find((s) => s.source === "ci_failure")).toMatchObject({
      items: 2,
      medianMinutes: 70,
      reopened: 1,
    })
    expect(view.sources.find((s) => s.source === "manual")).toMatchObject({
      items: 1,
      autoResolvedPct: null,
      medianMinutes: null,
      reopened: 0,
    })
    expect(view.roles.map((r) => [r.role, r.count])).toEqual([
      ["triager", 5],
      ["fixer", 6],
      ["reviewer", 6],
      ["verifier", 4],
    ])
    expect(view.stages).toEqual([
      { stage: "triage", medianMinutes: 3.5, n: 4 },
      { stage: "plan", medianMinutes: 4.5, n: 4 },
      { stage: "attempt", medianMinutes: 32.5, n: 4 },
      { stage: "review", medianMinutes: 23.5, n: 4 },
    ])
  })

  it("the loaded facts equal the fixture's, row for row, once ids are mapped", async () => {
    const { ids } = await seedSdlcFixture(db())
    const { facts } = sdlcFixture()
    const loaded = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    const back = new Map([...ids].map(([fixtureId, id]) => [id, fixtureId]))
    const named = (id: string) => back.get(id)!
    expect(
      loaded.items.map((i) => ({ ...i, id: named(i.id) })).sort((a, b) => a.number - b.number),
    ).toEqual(facts.items)
    const key = (e: { itemId: string; at: Date; kind: string }) =>
      `${e.itemId}|${e.at.toISOString()}|${e.kind}`
    expect(
      loaded.events
        .map((e) => ({ ...e, itemId: named(e.itemId) }))
        .sort((a, b) => (key(a) < key(b) ? -1 : 1)),
    ).toEqual([...facts.events].sort((a, b) => (key(a) < key(b) ? -1 : 1)))
    expect(
      loaded.attempts
        .map((a) => ({ ...a, itemId: named(a.itemId) }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    ).toEqual([...facts.attempts].sort((a, b) => (a.id < b.id ? -1 : 1)))
    expect(loaded.connected).toEqual(facts.connected)
  })

  it("a window_closed event carries its status from detail.status, and reason is null in the row", async () => {
    await seedSdlcFixture(db())
    const rows = await db().select().from(workItemEvents)
    const closed = rows.filter((e) => e.kind === "window_closed")
    expect(closed.length).toBeGreaterThan(0)
    for (const row of closed) {
      expect(row.reason).toBeNull()
      expect(["passed", "failed", "stopped"]).toContain(row.detail?.status)
    }
    const facts = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    const reasons = facts.events.filter((e) => e.kind === "window_closed").map((e) => e.reason)
    expect([...reasons].sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "failed",
      "passed",
      "passed",
      "passed",
    ])
  })

  it("an attempt_requested event written by a policy dispatch is a system event; a founder's stays a founder's", async () => {
    const { ids } = await seedSdlcFixture(db())
    const itemId = ids.get("FAC-1")!
    const at = new Date("2032-01-03T09:06:00.000Z")
    await db()
      .insert(workItemEvents)
      .values([
        {
          id: "ev-policy",
          itemId,
          at,
          kind: "attempt_requested",
          actorType: "founder",
          actorId: "policy:3",
          detail: { origin: "policy_dispatch" },
          cycle: 1,
        },
        {
          id: "ev-founder",
          itemId,
          at,
          kind: "attempt_requested",
          actorType: "founder",
          actorId: "user_founder",
          detail: { origin: "founder_request" },
          cycle: 1,
        },
      ])
    const facts = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    const requested = facts.events.filter((e) => e.kind === "attempt_requested")
    expect(requested.map((e) => e.actor).sort((a, b) => a.localeCompare(b))).toEqual([
      "founder",
      "system",
    ])
  })

  it("a policy dispatch's attempt_requested is not a human touch: touches and the auto share do not move", async () => {
    const { ids } = await seedSdlcFixture(db())
    const request = (id: string, actorId: string) => ({
      id,
      itemId: ids.get("FAC-1")!,
      at: new Date("2032-01-03T09:06:00.000Z"),
      kind: "attempt_requested" as const,
      actorType: "founder" as const,
      actorId,
      detail: { origin: "policy_dispatch" },
      cycle: 1,
    })
    await db().insert(workItemEvents).values(request("ev-policy", "policy:3"))
    const view = await getSdlc(db(), { range: "7d", now })
    // FAC-1 keeps its one touch (the approval), so the mean stays 1 and the share 0.
    expect(tile(view, "touchesPerItem")).toMatchObject({ value: 1, n: 3 })
    expect(tile(view, "autoResolvedShare")).toMatchObject({ value: 0, n: 3 })
    // The same event with a founder's own id is a touch: FAC-1 has two, the mean is (2+1+1)/3.
    await db().insert(workItemEvents).values(request("ev-founder", "user_founder"))
    const after = await getSdlc(db(), { range: "7d", now })
    expect(tile(after, "touchesPerItem").value).toBe(1.33)
  })

  it("a founder event with a policy: id on another kind stays a founder's", async () => {
    const { ids } = await seedSdlcFixture(db())
    await db()
      .insert(workItemEvents)
      .values({
        id: "ev-odd",
        itemId: ids.get("FAC-1")!,
        at: new Date("2032-01-03T09:06:00.000Z"),
        kind: "question_answered",
        actorType: "founder",
        actorId: "policy:3",
        cycle: 1,
      })
    const facts = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    const odd = facts.events.filter((e) => e.kind === "question_answered")
    expect(odd.map((e) => e.actor)).toEqual(["founder"])
  })

  it("investigate attempts carry no cost and no run", async () => {
    await seedSdlcFixture(db())
    const rows = await db().select().from(attempts)
    for (const a of rows.filter((r) => r.kind === "investigate")) expect(a.runId).toBeNull()
    const facts = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    const investigate = facts.attempts.filter((a) => a.kind === "investigate")
    expect(investigate).toHaveLength(5)
    for (const a of investigate) {
      expect(a.costUnits).toBeNull()
      expect(a.costEstimated).toBe(false)
    }
  })

  it("an item with no run has no cost and the note counts it", async () => {
    const { ids } = await seedSdlcFixture(db())
    const from = new Date("2032-01-02T00:00:00.000Z")
    const facts = await loadSdlcFacts(db(), { from, to: now })
    // FAC-3's two fix attempts ran with no run: no cost, not zero.
    const noRun = facts.attempts.filter((a) => a.kind === "fix" && a.costUnits === null)
    expect(noRun.map((a) => a.id).sort((a, b) => a.localeCompare(b))).toEqual([
      "a-3-fix1",
      "a-3-fix2",
    ])
    // The resolved items are FAC-1, 2 and 6: their three investigations have no run.
    const view = await getSdlc(db(), { range: "7d", now })
    expect(tile(view, "costPerResolved")).toMatchObject({
      value: 1.33,
      note: "3 attempts have no run cost",
    })
    // A fix attempt with no run on a resolved item moves the count, not the cost.
    await db()
      .insert(attempts)
      .values({
        id: "fix-norun",
        itemId: ids.get("FAC-6")!,
        number: 9,
        cycle: 1,
        kind: "fix",
        status: "finished",
        result: "failed",
        startedAt: new Date("2032-01-05T12:00:00.000Z"),
        finishedAt: new Date("2032-01-05T12:05:00.000Z"),
        runId: null,
        createdAt: new Date("2032-01-05T12:00:00.000Z"),
      })
    const after = await getSdlc(db(), { range: "7d", now })
    expect(tile(after, "costPerResolved")).toMatchObject({
      value: 1.33,
      note: "4 attempts have no run cost",
    })
  })

  it("a box run's cost is the sum of its run's spend-ledger rows (asserted against inserted rows), never derived from endedAt or outcome", async () => {
    const { ids } = await seedSdlcFixture(db())
    const itemId = ids.get("FAC-4")!
    const t = new Date("2032-01-04T08:30:00.000Z")
    const addFix = async (id: string, number: number, runId: string | null) =>
      db()
        .insert(attempts)
        .values({
          id,
          itemId,
          number,
          cycle: 1,
          kind: "fix",
          status: "finished",
          result: "approved",
          startedAt: t,
          finishedAt: new Date(t.getTime() + 60_000),
          runId,
          createdAt: t,
        })
    // A box run: endedAt and outcome stay null. Three ledger rows, one an estimate.
    await insertBoxRun(db(), "run-box", t)
    await insertSpend(db(), "run-box", toUnits(0.25))
    await insertSpend(db(), "run-box", toUnits(0.5), { estimated: true })
    await insertSpend(db(), "run-box", toUnits(1.0001))
    // The same shape with end fields filled in a way that would mislead a derived cost.
    await db()
      .insert(runs)
      .values({
        id: "run-ended",
        task: "t",
        trigger: "test",
        runner: "box",
        startedAt: t,
        endedAt: new Date("2032-01-07T00:00:00.000Z"),
        outcome: "failed",
      })
    await insertSpend(db(), "run-ended", toUnits(2))
    // A run with no spend row has no cost known; a spend row of another run is not its cost.
    await insertBoxRun(db(), "run-empty", t)
    await addFix("fix-a", 90, "run-box")
    await addFix("fix-b", 91, "run-ended")
    await addFix("fix-c", 92, "run-empty")
    await addFix("fix-d", 93, null)
    const sum = (await db().select().from(spend))
      .filter((r) => r.runId === "run-box")
      .map((r) => Number(r.amountUsd))
      .reduce((a, b) => a + b, 0)
    expect(sum).toBeCloseTo(1.7501, 6)

    const facts = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    const cost = (id: string) => facts.attempts.find((a) => a.id === id)
    expect(cost("fix-a")).toMatchObject({ costUnits: toUnits(1.7501), costEstimated: true })
    expect(cost("fix-b")).toMatchObject({ costUnits: toUnits(2), costEstimated: false })
    expect(cost("fix-c")).toMatchObject({ costUnits: null, costEstimated: false })
    expect(cost("fix-d")).toMatchObject({ costUnits: null, costEstimated: false })
  })

  it("runCostsByRun sums the ledger per run and answers nothing for a run with no rows", async () => {
    await insertSpend(db(), "r1", 1_2345)
    await insertSpend(db(), "r1", 5, { estimated: true })
    await insertSpend(db(), "r2", 3_0000)
    await insertSpend(db(), "r3", 9_0000)
    const costs = await db().transaction((tx) => runCostsByRun(tx, ["r1", "r2", "r-none"]))
    expect([...costs.entries()].sort((a, b) => a[0].localeCompare(b[0]))).toEqual([
      ["r1", { units: 1_2350, estimated: true }],
      ["r2", { units: 3_0000, estimated: false }],
    ])
    expect(await db().transaction((tx) => runCostsByRun(tx, []))).toEqual(new Map())
    expect(usdText(1_2345)).toBe("1.2345")
  })

  it("mergedByPolicy is false for every item and one auto_merge_decided row (subject = the item id) makes it true for that item only; a row whose subject is not an item id counts for none", async () => {
    const { ids } = await seedSdlcFixture(db())
    const from = new Date("2032-01-02T00:00:00.000Z")
    const flags = async () => {
      const facts = await loadSdlcFacts(db(), { from, to: now })
      return Object.fromEntries(facts.items.map((i) => [i.id, i.mergedByPolicy]))
    }
    expect(Object.values(await flags())).toEqual(Array.from({ length: 6 }, () => false))

    const audit = (kind: "auto_merge_decided" | "merge_gate", subject: string | null) =>
      db()
        .insert(policyAudit)
        .values({
          at: new Date("2032-01-03T10:00:00.000Z"),
          kind,
          actorType: "policy",
          actorId: "policy:1",
          subject,
        })
    await audit("auto_merge_decided", "acme/web") // a repo, not an item id
    await audit("auto_merge_decided", "FAC-2") // the display id is not the item id either
    await audit("auto_merge_decided", null)
    await audit("merge_gate", ids.get("FAC-6")!) // another kind of row
    expect(Object.values(await flags())).toEqual(Array.from({ length: 6 }, () => false))

    await audit("auto_merge_decided", ids.get("FAC-2")!)
    const after = await flags()
    expect(after[ids.get("FAC-2")!]).toBe(true)
    expect(Object.values(after).filter(Boolean)).toHaveLength(1)

    // The variant of Task 4: with FAC-2 merged by policy the share is 33.3 and the touches 0.67.
    const view = await getSdlc(db(), { range: "7d", now })
    expect(tile(view, "autoResolvedShare")).toMatchObject({ value: 33.3, n: 3 })
    expect(tile(view, "touchesPerItem").value).toBe(0.67)
  })

  it("more than FACTS_ITEM_CAP items is BAD_REQUEST", async () => {
    expect(FACTS_ITEM_CAP).toBe(2000)
    const at = new Date("2032-01-05T00:00:00.000Z")
    const rows = Array.from({ length: FACTS_ITEM_CAP + 1 }, () => ({
      id: crypto.randomUUID(),
      title: "Bulk",
      repo: "acme/web",
      source: "github_issue" as const,
      state: "triage" as const,
      createdByType: "system" as const,
      createdById: "test",
      createdAt: at,
      updatedAt: at,
      stateChangedAt: at,
    }))
    await db().insert(workItems).values(rows)
    const error = await refusal(
      loadSdlcFacts(db(), { from: new Date("2032-01-02T00:00:00.000Z"), to: now }),
    )
    expect(error.code).toBe("BAD_REQUEST")
    expect(error.message).toBe("too many items for this range")
    expect((await refusal(getSdlc(db(), { range: "7d", now }))).code).toBe("BAD_REQUEST")
    // Exactly the cap is fine.
    await db().delete(workItems).where(eq(workItems.id, rows[0]!.id))
    const loaded = await loadSdlcFacts(db(), {
      from: new Date("2032-01-02T00:00:00.000Z"),
      to: now,
    })
    expect(loaded.items).toHaveLength(FACTS_ITEM_CAP)
  })

  it("the guardrail config comes from the stored policy: a stored limit 25 shows within for 20", async () => {
    await seedSdlcFixture(db())
    const before = await getSdlc(db(), { range: "7d", now })
    expect(tile(before, "changeFailRate")).toMatchObject({
      value: 20,
      guardrail: { state: "breached", limit: 10 },
    })
    expect(tile(before, "attemptsPerFix").guardrail).toMatchObject({ state: "watch", limit: 1.5 })

    await insertPolicyVersion(db(), {
      version: 1,
      config: {
        ...structuredClone(DEFAULT_POLICY),
        guardrails: {
          ...structuredClone(DEFAULT_GUARDRAILS),
          changeFailRate: { kind: "guardrail", direction: "max", limit: 25 },
          attemptsPerFix: { kind: "target", direction: "max", limit: 2 },
        },
      },
      createdAt: new Date("2032-01-01T00:00:00.000Z"),
      createdBy: "user_founder",
      note: null,
    })
    const after = await getSdlc(db(), { range: "7d", now })
    expect(tile(after, "changeFailRate")).toMatchObject({
      value: 20,
      guardrail: { state: "within", limit: 25 },
    })
    expect(tile(after, "attemptsPerFix").guardrail).toMatchObject({ state: "within", limit: 2 })
    // reworkRate keeps its default.
    expect(tile(after, "reworkRate").guardrail).toMatchObject({ state: "breached", limit: 10 })
  })

  it("active goals only: a draft goal is not in the view", async () => {
    await createGoal(db(), {
      name: "Fix most signals without a founder",
      metric: { source: "founder", label: "Items done", unit: "%", baseline: 0, target: 80 },
      state: "active",
      currentValue: 50,
      founderId: "user_founder",
      now: new Date("2032-01-01T00:00:00.000Z"),
    })
    await createGoal(db(), {
      name: "A draft",
      metric: { source: "items_done", label: "Done" },
      state: "draft",
      founderId: "user_founder",
      now: new Date("2032-01-01T00:00:00.000Z"),
    })
    const view = await getSdlc(db(), { range: "7d", now })
    expect(view.goals).toHaveLength(1)
    expect(view.goals[0]).toMatchObject({
      name: "Fix most signals without a founder",
      label: "Items done",
      unit: "%",
      current: 50,
      target: 80,
    })
    expect(view.goals[0]?.progressPct).toBeGreaterThan(0)
  })

  it("an empty hq is no data everywhere, never zero", async () => {
    const view = await getSdlc(db(), { range: "30d", now })
    for (const t of view.groups.flatMap((g) => g.tiles)) {
      // A count of nothing is 0; every rate and median over nothing has no value.
      if (t.id === "itemsResolved") continue
      expect(t.value, t.id).toBeNull()
      expect(["no_data", "not_connected"]).toContain(t.state)
    }
    expect(tile(view, "itemsResolved")).toMatchObject({ state: "value", value: 0 })
    expect(view.series).toHaveLength(30)
  })

  describe("the window", () => {
    const from = new Date("2032-01-04T00:00:00.000Z")

    it("loads the items with an event or a creation in [from, to) with their full history up to to", async () => {
      const { ids } = await seedSdlcFixture(db())
      const facts = await loadSdlcFacts(db(), { from, to: now })
      const loadedIds = new Set(facts.items.map((i) => i.id))
      // FAC-1 and FAC-6 have an event from 01-04: FAC-2's recurrence is 01-05, FAC-6 is 01-05;
      // FAC-4 and FAC-5 were created in the window; FAC-1 and FAC-3 finished on 01-03.
      expect(loadedIds.has(ids.get("FAC-4")!)).toBe(true)
      expect(loadedIds.has(ids.get("FAC-5")!)).toBe(true)
      expect(loadedIds.has(ids.get("FAC-6")!)).toBe(true)
      expect(loadedIds.has(ids.get("FAC-2")!)).toBe(true)
      expect(loadedIds.has(ids.get("FAC-1")!)).toBe(false)
      expect(loadedIds.has(ids.get("FAC-3")!)).toBe(false)
      // FAC-2's history from before the window comes with it (its first merge, its approvals).
      const fac2 = facts.events.filter((e) => e.itemId === ids.get("FAC-2")!)
      expect(fac2.some((e) => e.at < from && e.reason === "pull_request_merged")).toBe(true)
      expect(facts.attempts.filter((a) => a.itemId === ids.get("FAC-2")!)).toHaveLength(3)
    })

    it("an event exactly at from is in the window", async () => {
      const { ids } = await seedSdlcFixture(db())
      const itemId = ids.get("FAC-1")!
      const edge = new Date("2032-01-06T00:00:00.000Z")
      await db().insert(workItemEvents).values({
        id: "ev-edge",
        itemId,
        at: edge,
        kind: "question_answered",
        actorType: "founder",
        actorId: "user_founder",
        cycle: 1,
      })
      const win = { from: edge, to: new Date(edge.getTime() + 3_600_000) }
      expect((await loadSdlcFacts(db(), win)).items.map((i) => i.id)).toContain(itemId)
      const before = { from: new Date(edge.getTime() - 3_600_000), to: edge }
      expect((await loadSdlcFacts(db(), before)).items.map((i) => i.id)).not.toContain(itemId)
    })

    it("nothing at or after to is read: not FAC-1's 09:47 merge, not an attempt created at or after to", async () => {
      const { ids } = await seedSdlcFixture(db())
      const itemId = ids.get("FAC-1")!
      const to = new Date("2032-01-03T09:47:00.000Z") // exactly FAC-1's merge
      const attempt = (id: string, number: number, createdAt: Date) =>
        db().insert(attempts).values({
          id,
          itemId,
          number,
          cycle: 1,
          kind: "fix",
          status: "finished",
          result: "failed",
          createdAt,
        })
      await attempt("late-at-to", 90, to)
      await attempt("late-after", 91, new Date(to.getTime() + 60_000))
      await attempt("early", 92, new Date(to.getTime() - 60_000))
      const facts = await loadSdlcFacts(db(), { from: new Date("2032-01-03T00:00:00.000Z"), to })
      expect(facts.items.map((i) => i.id)).toEqual([itemId])
      const mine = facts.events.filter((e) => e.itemId === itemId)
      expect(mine.length).toBeGreaterThan(0)
      expect(mine.every((e) => e.at.getTime() < to.getTime())).toBe(true)
      expect(mine.some((e) => e.reason === "pull_request_merged")).toBe(false)
      expect(facts.attempts.map((a) => a.id).includes("early")).toBe(true)
      expect(facts.attempts.map((a) => a.id)).not.toContain("late-at-to")
      expect(facts.attempts.map((a) => a.id)).not.toContain("late-after")
      // With a later `to` the merge is there.
      const later = await loadSdlcFacts(db(), {
        from: new Date("2032-01-03T00:00:00.000Z"),
        to: new Date(to.getTime() + 1),
      })
      expect(
        later.events.some((e) => e.itemId === itemId && e.reason === "pull_request_merged"),
      ).toBe(true)
    })

    it("an audit row or a spend row written after to does not count for that period", async () => {
      const { ids } = await seedSdlcFixture(db())
      const itemId = ids.get("FAC-1")!
      const from = new Date("2032-01-03T00:00:00.000Z")
      // FAC-1's fix attempt a-1-fix has a run whose two spend rows are created 12:00 on 01-03.
      const early = new Date("2032-01-03T10:00:00.000Z")
      const cost = async (to: Date) =>
        (await loadSdlcFacts(db(), { from, to })).attempts.find((a) => a.id === "a-1-fix")
          ?.costUnits
      expect(await cost(early)).toBeNull()
      expect(await cost(new Date("2032-01-03T12:00:00.001Z"))).toBe(2_0000)
      // An auto-merge row at 11:00 is not known at 10:00.
      await db()
        .insert(policyAudit)
        .values({
          at: new Date("2032-01-03T11:00:00.000Z"),
          kind: "auto_merge_decided",
          actorType: "policy",
          actorId: "policy:1",
          subject: itemId,
        })
      const merged = async (to: Date) =>
        (await loadSdlcFacts(db(), { from, to })).items.find((i) => i.id === itemId)?.mergedByPolicy
      expect(await merged(early)).toBe(false)
      expect(await merged(new Date("2032-01-03T11:00:00.001Z"))).toBe(true)
      expect(await merged(new Date("2032-01-03T11:00:00.000Z"))).toBe(false)
    })

    it("the previous period's value comes from the previous window's own facts, with earlier history", async () => {
      await seedSdlcFixture(db())
      // 24h at 2032-01-04T12:30Z: current [01-03T13:00, now), previous [01-02T13:00, 01-03T13:00).
      const view = await getSdlc(db(), { range: "24h", now: new Date("2032-01-04T12:30:00.000Z") })
      // The previous period holds the first merges of FAC-1, 2 and 3 on the morning of 01-03.
      // FAC-3's contract failure (14:00) is after that period's end: it is not read back into it.
      expect(tile(view, "changeFailRate").previous).toBe(0)
    })

    it("a facts window read twice is the same read", async () => {
      await seedSdlcFixture(db())
      const a = await loadSdlcFacts(db(), { from, to: now })
      const b = await loadSdlcFacts(db(), { from, to: now })
      expect(b).toEqual(a)
    })
  })
})
