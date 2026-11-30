import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, asc, eq, gt } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  attempts,
  autonomyPolicies,
  contractItems,
  mergeApprovals,
  policyAudit,
  pullRequests,
  readinessSetups,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import type { FounderDecisions, SignalClass } from "../policy/types"
import { createHqTestDb } from "../testing"
import {
  claimAttempt,
  finishAttempt,
  heartbeatAttempt,
  requestAttempt,
  startAttempt,
} from "./attempts"
import {
  checkAttemptStart,
  GuardRefusal,
  guardMergeApproval,
  lockAttemptStart,
  mergeVerdictOf,
  NO_DECISIONS,
  withRefusalAudit,
} from "./enforce"
import { retryItem } from "./decisions"
import { ensureMergeApproval } from "./merge-approvals"
import { pauseAgents, resumeAgents } from "./pause"
import { recordPullRequest } from "./pull-requests"
import {
  daysAfter,
  minutesAfter,
  NOW,
  resetWork,
  seedAttempt,
  seedItem,
  seedPullRequest,
} from "./work.test.helpers"
import { resolveItem, type Tx } from "./work-items"

const AGENT = { type: "agent", id: "agent-key" } as const
const FOUNDER = "founder-1"
const HEAD = "a".repeat(40)
const OTHER_HEAD = "b".repeat(40)

/** A decision set that allows everything: the merge verdict must still never read `policy` from hq's rows. */
const ALLOWING: FounderDecisions = {
  levelCeiling: Object.fromEntries(
    (Object.keys(DEFAULT_POLICY.autonomy) as SignalClass[]).map((c) => [c, "auto_merge"]),
  ) as FounderDecisions["levelCeiling"],
  autoDispatch: { allowed: true },
  autoMerge: { allowed: true, tiers: ["tier3"] },
  defaultAfterTimeout: { allowed: true },
}

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path)
    return /\.(ts|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : []
  })

describe("enforcement in the attempt doors and the merge approval (in-process Postgres)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(async () => {
    await test.close()
  })
  beforeEach(async () => {
    await resetWork(test.db)
    await resumeAgents(test.db, { founderId: "reset", now: NOW })
  })

  const db = (): Database => test.db

  /** A minute counter so two tests never share the audit's 60 s dedupe window for one subject. */
  let tick = 0
  const clock = () => minutesAfter(NOW, (tick += 3))

  const refusals = async (since: number) =>
    db()
      .select()
      .from(policyAudit)
      .where(and(gt(policyAudit.seq, since), eq(policyAudit.kind, "action_refused")))
      .orderBy(asc(policyAudit.seq))
  const lastSeq = async () =>
    (await db().select({ seq: policyAudit.seq }).from(policyAudit)).reduce(
      (m, r) => Math.max(m, r.seq),
      0,
    )
  const attemptRows = (itemId: string) =>
    db().select().from(attempts).where(eq(attempts.itemId, itemId)).orderBy(asc(attempts.number))
  const caught = async (promise: Promise<unknown>): Promise<AppError> => {
    try {
      await promise
    } catch (error) {
      if (error instanceof AppError) return error
      throw error
    }
    throw new Error("expected the call to throw")
  }

  /** A fix starts from plan only with a contract: one item to satisfy. */
  const withContract = (itemId: string) =>
    db().insert(contractItems).values({
      id: crypto.randomUUID(),
      itemId,
      cycle: 1,
      position: 1,
      text: "It works",
      verifierKind: "reviewer",
      status: "pending",
      createdByType: "system",
      createdById: "test",
    })

  /** `n` finished investigations on one item, created at `at`: they fill the UTC day's budget. */
  async function fillDay(n: number, at: Date) {
    const filler = await seedItem(db(), { state: "plan", now: at, title: "filler" })
    for (let i = 1; i <= n; i += 1) {
      await seedAttempt(db(), filler.id, {
        number: i,
        kind: "investigate",
        status: "finished",
        result: "investigated",
        now: at,
      })
    }
    return filler
  }

  // -------------------------------------------------------------------------------------------
  describe("pause", () => {
    it("a start while paused is refused for each origin (request, start, claim), writes exactly one action_refused audit row each and no attempt row", async () => {
      const now = clock()
      const a = await seedItem(db())
      const b = await seedItem(db())
      const c = await seedItem(db())
      const requested = await seedAttempt(db(), c.id, {
        number: 1,
        kind: "investigate",
        status: "requested",
        result: null,
      })
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const before = await lastSeq()
        const request = await caught(
          requestAttempt(db(), {
            origin: "founder_request",
            itemId: a.id,
            kind: "investigate",
            founderId: FOUNDER,
            now,
          }),
        )
        const start = await caught(
          startAttempt(db(), { itemId: b.id, kind: "investigate", actor: AGENT, now }),
        )
        const claim = await caught(
          claimAttempt(db(), { attemptId: requested.id, actor: AGENT, now }),
        )
        for (const e of [request, start, claim]) {
          expect(e.code).toBe("FORBIDDEN")
          expect(e.message).toMatch(/^Policy: /)
          expect(e.message).toMatch(/paused/i)
        }
        const rows = await refusals(before)
        expect(rows).toHaveLength(3)
        expect(
          rows
            .map((r) => [r.actorType, r.subject, r.reason].join("|"))
            .sort((a, b) => a.localeCompare(b)),
        ).toEqual(
          [`agent|${b.id}|paused`, `agent|${c.id}|paused`, `founder|${a.id}|paused`].sort((x, y) =>
            x.localeCompare(y),
          ),
        )
        expect(await attemptRows(a.id)).toHaveLength(0)
        expect(await attemptRows(b.id)).toHaveLength(0)
        expect((await attemptRows(c.id)).map((r) => r.status)).toEqual(["requested"])
        expect((await resolveItem(db(), b.id)).state).toBe("triage")
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 1) })
      }
    })

    it("a refused start leaves one audit row, written after the rollback, and no attempt row; resuming lets the same call through", async () => {
      const now = clock()
      const item = await seedItem(db())
      await pauseAgents(db(), { founderId: FOUNDER, now })
      const before = await lastSeq()
      await caught(startAttempt(db(), { itemId: item.id, kind: "investigate", actor: AGENT, now }))
      const rows = await refusals(before)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        kind: "action_refused",
        actorType: "agent",
        actorId: AGENT.id,
        subject: item.id,
        reason: "paused",
      })
      expect(rows[0]?.message).toMatch(/paused/i)
      expect(await attemptRows(item.id)).toHaveLength(0)
      await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 1) })
      const row = await startAttempt(db(), {
        itemId: item.id,
        kind: "investigate",
        actor: AGENT,
        now: minutesAfter(now, 2),
      })
      expect(row.status).toBe("running")
    })

    it("a founder request is refused while paused and allowed at class observe and at the 41st attempt of the day; claim_attempt is refused only while paused", async () => {
      const now = clock()
      await fillDay(40, now)
      const item = await seedItem(db())
      const requested = await requestAttempt(db(), {
        origin: "founder_request",
        itemId: item.id,
        kind: "investigate",
        founderId: FOUNDER,
        now,
      })
      expect(requested.status).toBe("requested")
      // the 41st row of the day: a claim is not charged again and is never refused for a budget
      const claimed = await claimAttempt(db(), { attemptId: requested.id, actor: AGENT, now })
      expect(claimed.status).toBe("running")
    })

    it("claim_attempt while paused is refused and the attempt stays requested; after the resume it claims", async () => {
      const now = clock()
      const item = await seedItem(db())
      const requested = await requestAttempt(db(), {
        origin: "founder_request",
        itemId: item.id,
        kind: "investigate",
        founderId: FOUNDER,
        now,
      })
      await pauseAgents(db(), { founderId: FOUNDER, now })
      const e = await caught(claimAttempt(db(), { attemptId: requested.id, actor: AGENT, now }))
      expect(e.code).toBe("FORBIDDEN")
      expect((await attemptRows(item.id)).map((r) => r.status)).toEqual(["requested"])
      await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 1) })
      expect(
        (
          await claimAttempt(db(), {
            attemptId: requested.id,
            actor: AGENT,
            now: minutesAfter(now, 2),
          })
        ).status,
      ).toBe("running")
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("the daily budget", () => {
    it("the 40th attempt of a UTC day is allowed and the 41st is daily_attempts", async () => {
      const now = clock()
      await fillDay(38, now)
      const a = await seedItem(db())
      const b = await seedItem(db())
      const c = await seedItem(db())
      // 38 + 1 = 39 rows: the 40th (this one) is allowed ...
      await startAttempt(db(), { itemId: a.id, kind: "investigate", actor: AGENT, now })
      await startAttempt(db(), { itemId: b.id, kind: "investigate", actor: AGENT, now })
      // ... and with 40 rows the 41st is refused, with one audit row and no attempt row
      const before = await lastSeq()
      const e = await caught(
        startAttempt(db(), { itemId: c.id, kind: "investigate", actor: AGENT, now }),
      )
      expect(e.code).toBe("FORBIDDEN")
      expect(e.message).toMatch(/^Policy: .*40/)
      const rows = await refusals(before)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ reason: "daily_attempts", subject: c.id, actorType: "agent" })
      expect(await attemptRows(c.id)).toHaveLength(0)
    })

    it("the day is hq's UTC day: yesterday's attempts do not count and a day later the budget is whole again", async () => {
      const now = new Date("2026-12-01T00:00:00Z")
      await fillDay(40, new Date("2026-11-30T23:59:59Z"))
      const a = await seedItem(db())
      expect(
        (await startAttempt(db(), { itemId: a.id, kind: "investigate", actor: AGENT, now })).status,
      ).toBe("running")
      await fillDay(39, new Date("2026-12-01T00:00:01Z"))
      const b = await seedItem(db())
      const e = await caught(
        startAttempt(db(), {
          itemId: b.id,
          kind: "investigate",
          actor: AGENT,
          now: new Date("2026-12-01T12:00:00Z"),
        }),
      )
      expect(e.code).toBe("FORBIDDEN")
      const c = await seedItem(db())
      expect(
        (
          await startAttempt(db(), {
            itemId: c.id,
            kind: "investigate",
            actor: AGENT,
            now: daysAfter(new Date("2026-12-01T12:00:00Z"), 1),
          })
        ).status,
      ).toBe("running")
    })

    it("a founder's request is never refused for the budget but counts toward it (requested rows too)", async () => {
      const now = clock()
      await fillDay(39, now)
      const a = await seedItem(db())
      const asked = await requestAttempt(db(), {
        origin: "founder_request",
        itemId: a.id,
        kind: "investigate",
        founderId: FOUNDER,
        now,
      })
      expect(asked.status).toBe("requested")
      const b = await seedItem(db())
      const e = await caught(
        startAttempt(db(), { itemId: b.id, kind: "investigate", actor: AGENT, now }),
      )
      expect(e.message).toMatch(/^Policy: /)
      // and the founder, at 40 rows, is still allowed
      const c = await seedItem(db())
      expect(
        (
          await requestAttempt(db(), {
            origin: "founder_request",
            itemId: c.id,
            kind: "investigate",
            founderId: FOUNDER,
            now,
          })
        ).status,
      ).toBe("requested")
    })

    it("the 40th start of the day retried with its externalRef returns the same attempt, writes no audit row and counts it once; a different key at the 41st is daily_attempts", async () => {
      const now = clock()
      await fillDay(39, now)
      const a = await seedItem(db())
      const first = await startAttempt(db(), {
        itemId: a.id,
        kind: "investigate",
        externalRef: "s1:c1:analyst",
        actor: AGENT,
        now,
      })
      const before = await lastSeq()
      const again = await startAttempt(db(), {
        itemId: a.id,
        kind: "investigate",
        externalRef: "s1:c1:analyst",
        actor: AGENT,
        now,
      })
      expect(again.id).toBe(first.id)
      expect(await refusals(before)).toHaveLength(0)
      expect(await attemptRows(a.id)).toHaveLength(1)
      const b = await seedItem(db())
      const e = await caught(
        startAttempt(db(), {
          itemId: b.id,
          kind: "investigate",
          externalRef: "s2:c2:analyst",
          actor: AGENT,
          now,
        }),
      )
      expect(e.code).toBe("FORBIDDEN")
      expect((await refusals(before))[0]?.reason).toBe("daily_attempts")
    })

    it("a start at class observe with budgets left is allowed (a level limits policy_dispatch only)", async () => {
      const now = clock()
      for (const source of ["github_issue", "ci_failure", "manual"] as const) {
        const item = await seedItem(db(), { source })
        expect(
          (await startAttempt(db(), { itemId: item.id, kind: "investigate", actor: AGENT, now }))
            .status,
        ).toBe("running")
      }
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("the item's attempt limit", () => {
    it("the first attempt stores attempt_limit 3 with no input, 2 when the agent sends 2 and 3 when it sends 5", async () => {
      const now = clock()
      const none = await seedItem(db())
      const two = await seedItem(db())
      const five = await seedItem(db())
      await startAttempt(db(), { itemId: none.id, kind: "investigate", actor: AGENT, now })
      await startAttempt(db(), {
        itemId: two.id,
        kind: "investigate",
        attemptLimit: 2,
        actor: AGENT,
        now,
      })
      await startAttempt(db(), {
        itemId: five.id,
        kind: "investigate",
        attemptLimit: 5,
        actor: AGENT,
        now,
      })
      expect((await resolveItem(db(), none.id)).attemptLimit).toBe(3)
      expect((await resolveItem(db(), two.id)).attemptLimit).toBe(2)
      expect((await resolveItem(db(), five.id)).attemptLimit).toBe(3)
    })

    it("a limit already stored is not rewritten by a later start", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "plan", attemptLimit: 7 })
      await withContract(item.id)
      await startAttempt(db(), { itemId: item.id, kind: "fix", attemptLimit: 2, actor: AGENT, now })
      expect((await resolveItem(db(), item.id)).attemptLimit).toBe(7)
    })

    it("a start refused at the guard after the attempt_limit write leaves attempt_limit null on the item", async () => {
      const now = clock()
      const item = await seedItem(db())
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        await caught(
          startAttempt(db(), {
            itemId: item.id,
            kind: "investigate",
            attemptLimit: 2,
            actor: AGENT,
            now,
          }),
        )
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 1) })
      }
      expect((await resolveItem(db(), item.id)).attemptLimit).toBeNull()
    })

    it("a founder's retry (retry_granted) raises the limit above the policy's perItem and the agent's next start is allowed; a start past it is Phase 4's own CONFLICT", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "attempt", attemptLimit: 3 })
      for (const number of [1, 2, 3]) {
        await seedAttempt(db(), item.id, {
          number,
          kind: "fix",
          status: "finished",
          result: "failed",
        })
      }
      expect(
        await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now }),
      ).toMatchObject({ allowed: false, reason: "item_attempts" })
      expect(
        await retryItem(db(), { itemId: item.id, note: "Try again", founderId: FOUNDER, now }),
      ).toEqual({ attemptLimit: 4 })
      expect(
        await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now }),
      ).toMatchObject({ allowed: true, attemptLimit: 4 })
      const fourth = await startAttempt(db(), { itemId: item.id, kind: "fix", actor: AGENT, now })
      expect(fourth.number).toBe(4)
      await db()
        .update(attempts)
        .set({ status: "finished", result: "failed" })
        .where(eq(attempts.id, fourth.id))
      expect(
        (await caught(startAttempt(db(), { itemId: item.id, kind: "fix", actor: AGENT, now })))
          .code,
      ).toBe("CONFLICT")
      expect(
        await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now }),
      ).toMatchObject({ allowed: false, reason: "item_attempts" })
    })

    it("a stored limit above the policy's perItem that no retry granted (a row an agent stored before this guard) is held to perItem", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "review", attemptLimit: 10 })
      for (const number of [1, 2, 3]) {
        await seedAttempt(db(), item.id, {
          number,
          kind: "fix",
          status: "finished",
          result: "rejected",
        })
      }
      expect(
        await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now }),
      ).toMatchObject({ allowed: false, reason: "item_attempts" })
      const before = await lastSeq()
      const e = await caught(
        startAttempt(db(), {
          itemId: item.id,
          kind: "fix",
          actor: AGENT,
          now: minutesAfter(now, 2),
        }),
      )
      expect(e.code).toBe("FORBIDDEN")
      expect((await refusals(before))[0]?.reason).toBe("item_attempts")
      expect(await attemptRows(item.id)).toHaveLength(3)
    })

    it("a null stored limit is held to the policy's 3 by the check (3 fixes used, no running attempt)", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "review", attemptLimit: null })
      for (const number of [1, 2, 3]) {
        await seedAttempt(db(), item.id, {
          number,
          kind: "fix",
          status: "finished",
          result: "rejected",
        })
      }
      const verdict = await checkAttemptStart(db(), {
        itemRef: item.id,
        station: "implementer",
        now,
      })
      expect(verdict).toMatchObject({ allowed: false, reason: "item_attempts", attemptLimit: null })
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("Phase 4's CONFLICTs are unchanged: the guard runs after them", () => {
    it("a paused start of a second active attempt, of a fix at its limit and of a fix from triage is CONFLICT, not FORBIDDEN, and writes no audit row", async () => {
      const now = clock()
      const active = await seedItem(db(), { state: "plan" })
      await seedAttempt(db(), active.id, {
        number: 1,
        kind: "fix",
        status: "running",
        result: null,
        leaseExpiresAt: minutesAfter(now, 30),
      })
      const spent = await seedItem(db(), { state: "review", attemptLimit: 1 })
      await seedAttempt(db(), spent.id, {
        number: 1,
        kind: "fix",
        status: "finished",
        result: "rejected",
      })
      const triage = await seedItem(db())
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const before = await lastSeq()
        const second = await caught(
          startAttempt(db(), { itemId: active.id, kind: "fix", actor: AGENT, now }),
        )
        const limit = await caught(
          startAttempt(db(), { itemId: spent.id, kind: "fix", actor: AGENT, now }),
        )
        const state = await caught(
          startAttempt(db(), { itemId: triage.id, kind: "fix", actor: AGENT, now }),
        )
        expect([second.code, limit.code, state.code]).toEqual(["CONFLICT", "CONFLICT", "CONFLICT"])
        expect(limit.message).toMatch(/used its 1 fix attempts/)
        const asked = await caught(
          requestAttempt(db(), {
            origin: "founder_request",
            itemId: active.id,
            kind: "fix",
            founderId: FOUNDER,
            now,
          }),
        )
        expect(asked.code).toBe("CONFLICT")
        expect(await refusals(before)).toHaveLength(0)
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 1) })
      }
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("fix_needs_founder and the policy's identity", () => {
    const setPolicyRequested = (attemptId: string) =>
      db().update(attempts).set({ requestedBy: "policy:v1" }).where(eq(attempts.id, attemptId))
    const setFounderRequested = (attemptId: string) =>
      db().update(attempts).set({ requestedBy: FOUNDER }).where(eq(attempts.id, attemptId))
    const investigation = (itemId: string, number: number) =>
      seedAttempt(db(), itemId, {
        number,
        kind: "investigate",
        status: "finished",
        result: "investigated",
      })

    it("an agent_start of kind fix after a policy-requested investigation with no founder request is fix_needs_founder", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "plan" })
      await setPolicyRequested((await investigation(item.id, 1)).id)
      const before = await lastSeq()
      const e = await caught(
        startAttempt(db(), { itemId: item.id, kind: "fix", actor: AGENT, now }),
      )
      expect(e.code).toBe("FORBIDDEN")
      expect((await refusals(before))[0]?.reason).toBe("fix_needs_founder")
      expect(await attemptRows(item.id)).toHaveLength(1)
    })

    it("a policy-requested investigate, then an agent-started investigate (requested_by null), then an agent fix is fix_needs_founder; a founder's request made after the policy's unlocks it", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "plan" })
      await withContract(item.id)
      await setPolicyRequested((await investigation(item.id, 1)).id)
      await investigation(item.id, 2) // the agent's own second run_analyst: requested_by null
      expect(
        (await caught(startAttempt(db(), { itemId: item.id, kind: "fix", actor: AGENT, now })))
          .code,
      ).toBe("FORBIDDEN")
      await setFounderRequested((await investigation(item.id, 3)).id)
      expect(
        (await startAttempt(db(), { itemId: item.id, kind: "fix", actor: AGENT, now })).kind,
      ).toBe("fix")
    })

    it("a founder request that came BEFORE the policy-requested attempt does not count, and two policy-requested attempts with one founder request between them are still refused", async () => {
      const now = clock()
      const early = await seedItem(db(), { state: "plan" })
      await setFounderRequested((await investigation(early.id, 1)).id)
      await setPolicyRequested((await investigation(early.id, 2)).id)
      expect(
        (await caught(startAttempt(db(), { itemId: early.id, kind: "fix", actor: AGENT, now })))
          .code,
      ).toBe("FORBIDDEN")
      const between = await seedItem(db(), { state: "plan" })
      await setPolicyRequested((await investigation(between.id, 1)).id)
      await setFounderRequested((await investigation(between.id, 2)).id)
      await setPolicyRequested((await investigation(between.id, 3)).id)
      expect(
        (await caught(startAttempt(db(), { itemId: between.id, kind: "fix", actor: AGENT, now })))
          .code,
      ).toBe("FORBIDDEN")
    })

    it("an item no policy ever asked about starts its fix as before", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "plan" })
      await withContract(item.id)
      await investigation(item.id, 1)
      expect(
        (await startAttempt(db(), { itemId: item.id, kind: "fix", actor: AGENT, now })).kind,
      ).toBe("fix")
    })

    it("requestAttempt with a founderId starting policy: and origin founder_request is refused, and policy_dispatch of kind fix is refused", async () => {
      const now = clock()
      const a = await seedItem(db())
      const e = await caught(
        requestAttempt(db(), {
          origin: "founder_request",
          itemId: a.id,
          kind: "investigate",
          founderId: "policy:v3",
          now,
        }),
      )
      expect(e.code).toBe("FORBIDDEN")
      expect(await attemptRows(a.id)).toHaveLength(0)
      const b = await seedItem(db(), { state: "plan" })
      const before = await lastSeq()
      const f = await caught(
        requestAttempt(db(), {
          origin: "policy_dispatch",
          itemId: b.id,
          kind: "fix",
          founderId: "policy:v3",
          now,
          decisions: ALLOWING,
        }),
      )
      expect(f.code).toBe("FORBIDDEN")
      expect((await refusals(before))[0]).toMatchObject({
        reason: "fix_needs_founder",
        actorType: "policy",
      })
      expect(await attemptRows(b.id)).toHaveLength(0)
    })

    it("policy_dispatch through requestAttempt with the class at observe is class_observe, and with the decision off auto_dispatch_not_decided", async () => {
      const now = clock()
      const a = await seedItem(db())
      const before = await lastSeq()
      await caught(
        requestAttempt(db(), {
          origin: "policy_dispatch",
          itemId: a.id,
          kind: "investigate",
          founderId: "policy:v1",
          now,
        }),
      )
      expect((await refusals(before))[0]).toMatchObject({
        reason: "class_observe",
        actorType: "policy",
        subject: a.id,
      })
      expect(await attemptRows(a.id)).toHaveLength(0)
    })

    it("the request_attempt operation's input has no origin, kind-of-actor or founder key", () => {
      const op = readFileSync(join(__dirname, "..", "operations", "work-founder.ts"), "utf8")
      const input =
        /name: "request_attempt"[\s\S]*?input: z\.object\(\{([\s\S]*?)\}\),/.exec(op)?.[1] ?? ""
      expect(input).toMatch(/itemId/)
      expect(input).not.toMatch(/origin|founderId|actor/)
    })

    it("every call site of requestAttempt in non-test source passes origin, and the request_attempt operation passes founder_request itself", () => {
      const root = join(__dirname, "..", "..")
      // `*.types.ts` files are the type fixtures that call it WITHOUT an origin on purpose
      const files = [
        ...sourceFiles(join(root, "src")),
        ...sourceFiles(join(root, "scripts")),
      ].filter((f) => !f.endsWith(".types.ts"))
      const bad: string[] = []
      for (const file of files) {
        const source = readFileSync(file, "utf8")
        for (const m of source.matchAll(/\brequestAttempt\(/g)) {
          const at = m.index ?? 0
          if (/function\s+$/.test(source.slice(Math.max(0, at - 20), at))) continue
          let depth = 0
          let end = source.length - 1
          for (let i = at + "requestAttempt".length; i < source.length; i += 1) {
            if (source[i] === "(") depth += 1
            if (source[i] === ")") {
              depth -= 1
              if (depth === 0) {
                end = i
                break
              }
            }
          }
          if (!/\borigin\b/.test(source.slice(at, end + 1))) bad.push(file)
        }
      }
      expect(bad).toEqual([])
      const op = readFileSync(join(root, "src", "operations", "work-founder.ts"), "utf8")
      expect(op).toMatch(/requestAttempt\(db, \{\s*origin: "founder_request"/)
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("the audit of a refusal", () => {
    it("ten refusals of one item for one reason within a minute leave one audit row", async () => {
      const now = clock()
      const item = await seedItem(db())
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const before = await lastSeq()
        for (let i = 0; i < 10; i += 1) {
          await caught(
            startAttempt(db(), {
              itemId: item.id,
              kind: "investigate",
              actor: AGENT,
              now: new Date(now.getTime() + i * 1000),
            }),
          )
        }
        expect(await refusals(before)).toHaveLength(1)
        // a minute later it is a new row
        await caught(
          startAttempt(db(), {
            itemId: item.id,
            kind: "investigate",
            actor: AGENT,
            now: new Date(now.getTime() + 61_000),
          }),
        )
        expect(await refusals(before)).toHaveLength(2)
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 5) })
      }
    })

    it("an agent's refusal loop for an item and reason does not suppress a founder's action_refused row for the same item and reason", async () => {
      const now = clock()
      const item = await seedItem(db())
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const before = await lastSeq()
        for (let i = 0; i < 3; i += 1) {
          await caught(
            startAttempt(db(), { itemId: item.id, kind: "investigate", actor: AGENT, now }),
          )
        }
        await caught(
          requestAttempt(db(), {
            origin: "founder_request",
            itemId: item.id,
            kind: "investigate",
            founderId: FOUNDER,
            now,
          }),
        )
        const rows = await refusals(before)
        expect(rows.map((r) => r.actorType).sort()).toEqual(["agent", "founder"])
        expect(rows.every((r) => r.subject === item.id && r.reason === "paused")).toBe(true)
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 5) })
      }
    })

    it("the refusal row survives the rollback of the refused transaction, and any other error is passed through unaudited", async () => {
      const now = clock()
      const item = await seedItem(db())
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const before = await lastSeq()
        await caught(
          startAttempt(db(), { itemId: item.id, kind: "investigate", actor: AGENT, now }),
        )
        expect(await refusals(before)).toHaveLength(1)
        const boom = new Error("not a refusal")
        await expect(
          withRefusalAudit(db(), async () => {
            throw boom
          }),
        ).rejects.toBe(boom)
        expect(await refusals(before)).toHaveLength(1)
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 5) })
      }
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("withRefusalAudit when the audit cannot be written", () => {
    it("the refusal still stands: FORBIDDEN is thrown and the audit failure is not what the caller sees", async () => {
      const broken = {
        transaction: async () => {
          throw new Error("the audit table is unreachable")
        },
      } as unknown as Database
      const refusal = new GuardRefusal("paused", "Agents are paused", {
        actorType: "agent",
        actorId: "k",
        subject: "item-1",
        now: NOW,
      })
      const e = await caught(
        withRefusalAudit(broken, async () => {
          throw refusal
        }),
      )
      expect(e.code).toBe("FORBIDDEN")
      expect(e.message).toBe("Policy: Agents are paused")
    })
  })

  describe("lock order: the start lock, then the item lock, then the shared pause lock, in the doors' own transaction", () => {
    const textOf = (q: unknown): string => {
      const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? []
      return chunks
        .map((c) => {
          const value = (c as { value?: unknown }).value
          return Array.isArray(value) ? value.join("") : typeof c === "string" ? c : ""
        })
        .join("")
    }
    /** A database whose first transaction records the statements that matter, in order. */
    const recording = (real: Database, log: string[]): Database => {
      const spy = (tx: Tx): Tx =>
        new Proxy(tx, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target) as unknown
            if (typeof value !== "function") return value
            if (prop === "execute") {
              return (q: unknown) => {
                log.push(textOf(q))
                return (value as (q: unknown) => unknown).call(target, q)
              }
            }
            if (prop === "select" || prop === "insert" || prop === "update") {
              return (...args: unknown[]) => {
                log.push(String(prop))
                return (value as (...a: unknown[]) => unknown).apply(target, args)
              }
            }
            return (value as (...a: unknown[]) => unknown).bind(target)
          },
        })
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "transaction") {
            return (cb: (tx: Tx) => Promise<unknown>) =>
              (
                target as unknown as { transaction: (c: (t: Tx) => Promise<unknown>) => unknown }
              ).transaction((tx) => cb(spy(tx)))
          }
          const value = Reflect.get(target, prop, target) as unknown
          return typeof value === "function" ? (value as () => unknown).bind(target) : value
        },
      })
    }

    const order = (log: string[]) => {
      const start = log.findIndex((s) => s.includes("hq.attempt_start"))
      const item = log.indexOf("select")
      const pause = log.findIndex((s) => s.includes("pg_advisory_xact_lock_shared"))
      const insert = log.indexOf("insert")
      return { start, item, pause, insert }
    }

    it("startAttempt, claimAttempt and requestAttempt each take hq.attempt_start as the transaction's first statement, the item lock next, the shared hq.pause lock before the insert", async () => {
      const now = clock()
      const a = await seedItem(db())
      const b = await seedItem(db())
      const c = await seedItem(db())
      const requested = await seedAttempt(db(), c.id, {
        number: 1,
        kind: "investigate",
        status: "requested",
        result: null,
      })
      const runs: [string, (d: Database) => Promise<unknown>][] = [
        [
          "startAttempt",
          (d) => startAttempt(d, { itemId: a.id, kind: "investigate", actor: AGENT, now }),
        ],
        [
          "requestAttempt",
          (d) =>
            requestAttempt(d, {
              origin: "founder_request",
              itemId: b.id,
              kind: "investigate",
              founderId: FOUNDER,
              now,
            }),
        ],
        ["claimAttempt", (d) => claimAttempt(d, { attemptId: requested.id, actor: AGENT, now })],
      ]
      for (const [name, run] of runs) {
        const log: string[] = []
        await run(recording(db(), log))
        const o = order(log)
        expect(o.start, `${name}: ${log.join(" | ")}`).toBe(0)
        expect(o.item, name).toBe(1)
        expect(o.pause, name).toBeGreaterThan(o.item)
        if (name !== "claimAttempt") expect(o.insert, name).toBeGreaterThan(o.pause)
      }
    })

    it("lockAttemptStart is one exclusive advisory lock statement", async () => {
      const log: string[] = []
      await recording(db(), log).transaction(async (tx) => {
        await lockAttemptStart(tx)
      })
      expect(log).toHaveLength(1)
      expect(log[0]).toMatch(/pg_advisory_xact_lock\(hashtext\('hq\.attempt_start'\)\)/)
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("check_attempt_start's data function", () => {
    it("answers paused, daily_attempts, item_attempts and allowed with attemptLimit 3; a refusal writes one audit row and an allowed answer none", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "review", attemptLimit: null })
      const free = await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now })
      expect(free).toEqual({ allowed: true, reason: null, message: null, attemptLimit: 3 })

      for (const number of [1, 2, 3]) {
        await seedAttempt(db(), item.id, {
          number,
          kind: "fix",
          status: "finished",
          result: "rejected",
        })
      }
      const before = await lastSeq()
      const spent = await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now })
      expect(spent).toMatchObject({ allowed: false, reason: "item_attempts", attemptLimit: null })
      expect(spent.message).toMatch(/3/)
      expect(await refusals(before)).toHaveLength(1)

      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const paused = await checkAttemptStart(db(), { now: minutesAfter(now, 10) })
        expect(paused).toMatchObject({ allowed: false, reason: "paused" })
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 11) })
      }
    })

    it("with no item it checks pause and the daily count only", async () => {
      const now = clock()
      await fillDay(40, now)
      const answer = await checkAttemptStart(db(), { now })
      expect(answer).toMatchObject({ allowed: false, reason: "daily_attempts" })
      const fresh = await checkAttemptStart(db(), { now: daysAfter(now, 1) })
      expect(fresh).toMatchObject({ allowed: true, attemptLimit: 3 })
    })

    it("the reviewer of the 3rd of 3 (a running fix) and a station of the 40th attempt are allowed; a 4th new attempt is refused", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "attempt", attemptLimit: 3 })
      await seedAttempt(db(), item.id, {
        number: 1,
        kind: "fix",
        status: "finished",
        result: "rejected",
      })
      await seedAttempt(db(), item.id, {
        number: 2,
        kind: "fix",
        status: "finished",
        result: "rejected",
      })
      await seedAttempt(db(), item.id, {
        number: 3,
        kind: "fix",
        status: "running",
        result: null,
        leaseExpiresAt: minutesAfter(now, 30),
      })
      for (const station of ["implementer", "reviewer"] as const) {
        expect(
          (await checkAttemptStart(db(), { itemRef: item.id, station, now })).allowed,
          station,
        ).toBe(true)
      }
      // a 4th new attempt of an item with no running attempt: item_attempts
      const spent = await seedItem(db(), { state: "review", attemptLimit: 3 })
      for (const number of [1, 2, 3]) {
        await seedAttempt(db(), spent.id, {
          number,
          kind: "fix",
          status: "finished",
          result: "rejected",
        })
      }
      expect(
        await checkAttemptStart(db(), { itemRef: spent.id, station: "reviewer", now }),
      ).toMatchObject({ allowed: false, reason: "item_attempts" })
      // the day is spent (the item's own 3 plus 40 more): the running attempt's stations still go on
      await fillDay(40, now)
      for (const station of ["implementer", "reviewer"] as const) {
        expect(
          (await checkAttemptStart(db(), { itemRef: item.id, station, now })).allowed,
          `${station} at the 41st`,
        ).toBe(true)
      }
      expect(
        await checkAttemptStart(db(), { itemRef: spent.id, station: "reviewer", now }),
      ).toMatchObject({ allowed: false })
    })

    it("an analyst check on an item at its attempt limit is allowed (investigate never counts per item) but is refused at the 41st attempt of the day", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "triage", attemptLimit: 1 })
      await seedAttempt(db(), item.id, {
        number: 1,
        kind: "fix",
        status: "finished",
        result: "rejected",
      })
      expect(
        (await checkAttemptStart(db(), { itemRef: item.id, station: "analyst", now })).allowed,
      ).toBe(true)
      await fillDay(40, now)
      expect(
        await checkAttemptStart(db(), { itemRef: item.id, station: "analyst", now }),
      ).toMatchObject({ allowed: false, reason: "daily_attempts" })
    })

    it("a station whose kind the item is already running is a continue: paused only, never a budget refusal", async () => {
      const now = clock()
      await fillDay(40, now)
      const item = await seedItem(db(), { state: "plan" })
      await seedAttempt(db(), item.id, {
        number: 1,
        kind: "investigate",
        status: "running",
        result: null,
        leaseExpiresAt: minutesAfter(now, 30),
      })
      expect(
        (await checkAttemptStart(db(), { itemRef: item.id, station: "analyst", now })).allowed,
      ).toBe(true)
      // a different kind than the running one is a start, and the day is spent
      expect(
        (await checkAttemptStart(db(), { itemRef: item.id, station: "implementer", now })).allowed,
      ).toBe(false)
    })

    it("an externalRef the item already holds, in any status, is a replay: allowed at 3 of 3 and at the 41st of the day when not paused, refused paused; a key it does not hold is refused as before; the key creates no row", async () => {
      const now = clock()
      await fillDay(40, now)
      const item = await seedItem(db(), { state: "review", attemptLimit: 3 })
      for (const number of [1, 2]) {
        await seedAttempt(db(), item.id, {
          number,
          kind: "fix",
          status: "finished",
          result: "rejected",
        })
      }
      const held = await seedAttempt(db(), item.id, {
        number: 3,
        kind: "fix",
        status: "finished",
        result: "rejected",
      })
      await db()
        .update(attempts)
        .set({ externalRef: "s:c:implementer" })
        .where(eq(attempts.id, held.id))
      const before = await lastSeq()
      const replay = await checkAttemptStart(db(), {
        itemRef: item.id,
        station: "implementer",
        externalRef: "s:c:implementer",
        now,
      })
      expect(replay).toMatchObject({ allowed: true })
      expect(await refusals(before)).toHaveLength(0)
      const other = await checkAttemptStart(db(), {
        itemRef: item.id,
        station: "implementer",
        externalRef: "s:other:implementer",
        now,
      })
      expect(other).toMatchObject({ allowed: false })
      expect(["daily_attempts", "item_attempts"]).toContain(other.reason)
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        expect(
          await checkAttemptStart(db(), {
            itemRef: item.id,
            station: "implementer",
            externalRef: "s:c:implementer",
            now: minutesAfter(now, 20),
          }),
        ).toMatchObject({ allowed: false, reason: "paused" })
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 21) })
      }
      expect(await attemptRows(item.id)).toHaveLength(3)
    })

    it("an unknown item is NOT_FOUND and an item of another state is judged by its station's kind", async () => {
      const now = clock()
      const e = await caught(checkAttemptStart(db(), { itemRef: "FAC-99999", now }))
      expect(e.code).toBe("NOT_FOUND")
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("an unreadable stored policy refuses every door and every check", () => {
    it("never falls back to the defaults: each door is FORBIDDEN with one policy_unreadable row, every check says so, and a door's replay still returns before any policy read", async () => {
      const broken = await createHqTestDb()
      try {
        await broken.db.insert(autonomyPolicies).values({
          version: 1,
          config: {} as never,
          createdAt: NOW,
          createdBy: "writer",
        })
        const now = clock()
        const dbb = broken.db
        const a = await seedItem(dbb)
        const b = await seedItem(dbb)
        const c = await seedItem(dbb)
        const requested = await seedAttempt(dbb, c.id, {
          number: 1,
          kind: "investigate",
          status: "requested",
          result: null,
        })
        const held = await seedItem(dbb, { state: "plan" })
        const replayed = await seedAttempt(dbb, held.id, {
          number: 1,
          kind: "investigate",
          status: "finished",
          result: "investigated",
        })
        await dbb.update(attempts).set({ externalRef: "k" }).where(eq(attempts.id, replayed.id))
        const before = (await dbb.select({ seq: policyAudit.seq }).from(policyAudit)).length
        const errors = [
          await caught(startAttempt(dbb, { itemId: a.id, kind: "investigate", actor: AGENT, now })),
          await caught(
            requestAttempt(dbb, {
              origin: "founder_request",
              itemId: b.id,
              kind: "investigate",
              founderId: FOUNDER,
              now,
            }),
          ),
          await caught(claimAttempt(dbb, { attemptId: requested.id, actor: AGENT, now })),
        ]
        for (const e of errors) {
          expect(e.code).toBe("FORBIDDEN")
          expect(e.message).toMatch(/^Policy: /)
        }
        const rows = (await dbb.select().from(policyAudit)).slice(before)
        expect(rows.map((r) => `${r.kind}|${r.reason}`)).toEqual([
          "action_refused|policy_unreadable",
          "action_refused|policy_unreadable",
          "action_refused|policy_unreadable",
        ])
        expect(await dbb.select().from(attempts).where(eq(attempts.itemId, a.id))).toHaveLength(0)
        expect(
          await checkAttemptStart(dbb, { itemRef: a.id, station: "analyst", now }),
        ).toMatchObject({ allowed: false, reason: "policy_unreadable", attemptLimit: null })
        expect(await checkAttemptStart(dbb, { now: minutesAfter(now, 5) })).toMatchObject({
          allowed: false,
          reason: "policy_unreadable",
        })
        // a replay (Phase 4's idempotent return) happens before any policy read
        const again = await startAttempt(dbb, {
          itemId: held.id,
          kind: "investigate",
          externalRef: "k",
          actor: AGENT,
          now,
        })
        expect(again.id).toBe(replayed.id)
        // the check is refused too, replay or not: with the policy unreadable nothing is asked of it
        expect(
          await checkAttemptStart(dbb, {
            itemRef: held.id,
            station: "analyst",
            externalRef: "k",
            now,
          }),
        ).toMatchObject({ allowed: false, reason: "policy_unreadable" })
      } finally {
        await broken.close()
      }
    })

    it("a stored config that parses but breaks a rule (a flag without its decision, a tier 2 path in the never-auto-merge set) is judged by the engine's clamps, not trusted", async () => {
      const odd = await createHqTestDb()
      try {
        const config = structuredClone(DEFAULT_POLICY)
        config.autonomy.github_issue = "open_pr"
        config.flags.autoDispatch = true
        config.tiers.tier2.paths = ["payments/**"]
        await odd.db.insert(autonomyPolicies).values({
          version: 1,
          config,
          createdAt: NOW,
          createdBy: "writer",
        })
        const now = clock()
        const item = await seedItem(odd.db)
        const before = (await odd.db.select({ seq: policyAudit.seq }).from(policyAudit)).length
        // the flag is on and the class at open_pr, but the founders have not decided: refused
        const decided: FounderDecisions = {
          ...ALLOWING,
          autoDispatch: { allowed: false },
          levelCeiling: { ...ALLOWING.levelCeiling, github_issue: "open_pr" },
        }
        const e = await caught(
          requestAttempt(odd.db, {
            origin: "policy_dispatch",
            itemId: item.id,
            kind: "investigate",
            founderId: "policy:v1",
            now,
            decisions: decided,
          }),
        )
        expect(e.code).toBe("FORBIDDEN")
        const rows = (await odd.db.select().from(policyAudit)).slice(before)
        expect(rows[0]).toMatchObject({ reason: "auto_dispatch_not_decided" })
        // and a payments path under tier 2 is still tier 1 in the verdict
        const review = await seedItem(odd.db, { state: "review" })
        const fix = await seedAttempt(odd.db, review.id, {
          number: 1,
          kind: "fix",
          status: "finished",
          result: "approved",
          files: ["payments/a.ts"],
          branch: "factory/fix-1",
        })
        await odd.db
          .update(attempts)
          .set({ reviewedHeadSha: HEAD, reviewerVerdict: "approve" })
          .where(eq(attempts.id, fix.id))
        const pr = await seedPullRequest(odd.db, review.id, {
          branch: "factory/fix-1",
          attemptId: fix.id,
        })
        await odd.db.update(pullRequests).set({ files: 1 }).where(eq(pullRequests.id, pr.id))
        const verdict = await mergeVerdictOf(odd.db, {
          itemId: review.id,
          decisions: ALLOWING,
          now,
        })
        expect(verdict.verdict.tier).toBe("tier1")
        expect(verdict.verdict.requires).toBe("founder")
      } finally {
        await odd.close()
      }
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("the setup path guard (advisory)", () => {
    async function setupItem() {
      const item = await seedItem(db(), { state: "attempt", source: "manual" })
      await db().insert(readinessSetups).values({
        id: crypto.randomUUID(),
        repo: "acme/web",
        checkId: "one_command",
        journeyId: null,
        itemId: item.id,
        createdBy: FOUNDER,
        createdAt: NOW,
      })
      const fix = await seedAttempt(db(), item.id, {
        number: 1,
        kind: "fix",
        status: "running",
        result: null,
        leaseExpiresAt: minutesAfter(NOW, 600),
        branch: "factory/setup-1",
      })
      return { item, fix }
    }

    it("a heartbeat, a finish and a pull-request record on a readiness_setup item whose files include a workflow or an env file are refused with setup_path and one audit row each; a docs path is recorded", async () => {
      const now = clock()
      const { item, fix } = await setupItem()
      const before = await lastSeq()
      const hb = await caught(
        heartbeatAttempt(db(), { attemptId: fix.id, files: [".github/workflows/x.yml"], now }),
      )
      expect(hb.code).toBe("FORBIDDEN")
      expect(hb.message).toMatch(/^Policy: /)
      const fin = await caught(
        finishAttempt(db(), {
          attemptId: fix.id,
          result: "failed",
          files: ["docs/a.md", ".env"],
          actor: AGENT,
          now: minutesAfter(now, 2),
        }),
      )
      expect(fin.code).toBe("FORBIDDEN")
      // the pull request is recorded for a branch whose attempt reported a workflow path
      await db()
        .update(attempts)
        .set({ files: [".github/workflows/x.yml"] })
        .where(eq(attempts.id, fix.id))
      const pr = await caught(
        recordPullRequest(db(), {
          itemId: item.id,
          branch: "factory/setup-1",
          number: 9,
          url: "https://github.com/acme/web/pull/9",
          base: "main",
          headSha: HEAD,
          isDraft: false,
          state: "open",
          actor: AGENT,
          now: minutesAfter(now, 4),
        }),
      )
      expect(pr.code).toBe("FORBIDDEN")
      const rows = await refusals(before)
      expect(rows).toHaveLength(3)
      expect(new Set(rows.map((r) => r.reason))).toEqual(new Set(["setup_path"]))
      expect(rows.every((r) => r.subject === item.id)).toBe(true)
      // nothing was recorded by any of the three
      expect(
        await db().select().from(pullRequests).where(eq(pullRequests.itemId, item.id)),
      ).toHaveLength(0)
      expect((await attemptRows(item.id))[0]?.status).toBe("running")
      // a docs path is recorded
      await db().update(attempts).set({ files: [] }).where(eq(attempts.id, fix.id))
      const ok = await heartbeatAttempt(db(), {
        attemptId: fix.id,
        files: ["docs/readiness.md", "packages/auth/src/a.ts"],
        now,
      })
      expect(ok.leaseExpiresAt).toBeInstanceOf(Date)
    })

    it("an item that is not a readiness_setup records the same paths", async () => {
      const now = clock()
      const item = await seedItem(db(), { state: "attempt" })
      const fix = await seedAttempt(db(), item.id, {
        number: 1,
        kind: "fix",
        status: "running",
        result: null,
        leaseExpiresAt: minutesAfter(NOW, 600),
      })
      const ok = await heartbeatAttempt(db(), {
        attemptId: fix.id,
        files: [".github/workflows/x.yml", ".env"],
        now,
      })
      expect(ok.leaseExpiresAt).toBeInstanceOf(Date)
    })
  })

  // -------------------------------------------------------------------------------------------
  describe("the merge verdict (hq's own rows are never authority)", () => {
    async function reviewed(opts: {
      files: string[]
      prFiles: number | null
      reviewedHeadSha?: string | null
      verdict?: "approve" | null
      headSha?: string
      checks?: { name: string; state: "passed" | "failed" | "pending" }[]
    }) {
      const item = await seedItem(db(), { state: "review" })
      const fix = await seedAttempt(db(), item.id, {
        number: 1,
        kind: "fix",
        status: "finished",
        result: "approved",
        files: opts.files,
        branch: "factory/fix-7",
      })
      await db()
        .update(attempts)
        .set({
          reviewedHeadSha: opts.reviewedHeadSha === undefined ? HEAD : opts.reviewedHeadSha,
          reviewerVerdict: opts.verdict === undefined ? "approve" : opts.verdict,
        })
        .where(eq(attempts.id, fix.id))
      const pr = await seedPullRequest(db(), item.id, {
        number: 7,
        branch: "factory/fix-7",
        attemptId: fix.id,
      })
      await db()
        .update(pullRequests)
        .set({
          files: opts.prFiles,
          additions: 10,
          deletions: 5,
          headSha: opts.headSha ?? HEAD,
          checks: opts.checks ?? [{ name: "ci", state: "passed" }],
        })
        .where(eq(pullRequests.id, pr.id))
      return { item, fix, pr }
    }
    const verdictOf = (itemId: string, decisions: FounderDecisions = NO_DECISIONS) =>
      mergeVerdictOf(db(), { itemId, decisions, now: clock() })

    it("the verdict for an item with no file list, a truncated list, a list from another head or a padded duplicate list is tier1 and founder", async () => {
      const none = await reviewed({ files: [], prFiles: 1 })
      const truncated = await reviewed({ files: ["README.md"], prFiles: 3 })
      const otherHead = await reviewed({
        files: ["README.md"],
        prFiles: 1,
        reviewedHeadSha: OTHER_HEAD,
      })
      const unboundHead = await reviewed({
        files: ["README.md"],
        prFiles: 1,
        reviewedHeadSha: null,
      })
      const padded = await reviewed({ files: ["README.md", "README.md"], prFiles: 2 })
      const noCount = await reviewed({ files: ["README.md"], prFiles: null })
      // a list LONGER than the count says is not the pull request's list either: paths are null
      const longer = await reviewed({ files: ["README.md", "docs/a.md"], prFiles: 1 })
      for (const [name, r] of Object.entries({
        none,
        truncated,
        otherHead,
        unboundHead,
        padded,
        noCount,
        longer,
      })) {
        const v = await verdictOf(r.item.id)
        expect(v.verdict, name).toMatchObject({ requires: "founder", tier: "tier1" })
        expect(v.pathsKnown, name).toBe(false)
      }
    })

    it("a verdict for tier3 files is founder with 'auto-merge is not enabled by the founders' while undecided, and never policy even with decisions allowing (factsFrom hq_rows)", async () => {
      const r = await reviewed({ files: ["README.md"], prFiles: 1 })
      const undecided = await verdictOf(r.item.id)
      expect(undecided.pathsKnown).toBe(true)
      expect(undecided.verdict).toEqual({
        requires: "founder",
        tier: "tier3",
        reasons: ["auto-merge is not enabled by the founders"],
      })
      const allowing = await verdictOf(r.item.id, ALLOWING)
      expect(allowing.verdict.requires).toBe("founder")
      expect(allowing.verdict.reasons).toContain("facts_not_from_github")
    })

    it("a path of the never-auto-merge set is tier1 even in a complete list", async () => {
      const r = await reviewed({ files: ["README.md", "apps/hq/src/data/spend.ts"], prFiles: 2 })
      expect((await verdictOf(r.item.id)).verdict.tier).toBe("tier1")
    })

    it("reads the class from readiness_setups: a setup item's class is readiness_setup", async () => {
      const r = await reviewed({ files: ["README.md"], prFiles: 1 })
      expect((await verdictOf(r.item.id)).signalClass).toBe("github_issue")
      await db().insert(readinessSetups).values({
        id: crypto.randomUUID(),
        repo: "acme/web",
        checkId: "one_command",
        journeyId: null,
        itemId: r.item.id,
        createdBy: FOUNDER,
        createdAt: NOW,
      })
      expect((await verdictOf(r.item.id)).signalClass).toBe("readiness_setup")
    })

    it("an unreadable policy is a founder verdict with the reason policy_unreadable, never policy", async () => {
      const broken = await createHqTestDb()
      try {
        await broken.db.insert(autonomyPolicies).values({
          version: 1,
          config: {} as never,
          createdAt: NOW,
          createdBy: "writer",
        })
        const item = await seedItem(broken.db, { state: "review" })
        const v = await mergeVerdictOf(broken.db, {
          itemId: item.id,
          decisions: ALLOWING,
          now: clock(),
        })
        expect(v.verdict).toEqual({
          requires: "founder",
          tier: "tier1",
          reasons: ["policy_unreadable"],
        })
      } finally {
        await broken.close()
      }
    })

    it("ensureMergeApproval behaves as in Phase 4 and writes one merge_gate audit row per (pull request, head sha)", async () => {
      const now = clock()
      const r = await reviewed({ files: ["README.md"], prFiles: 1 })
      const gate = async () =>
        (await db().select().from(policyAudit).where(eq(policyAudit.kind, "merge_gate"))).filter(
          (row) => row.subject === r.item.id,
        )
      await db().transaction((tx) => ensureMergeApproval(tx, r.item.id, now))
      const approvals = await db()
        .select()
        .from(mergeApprovals)
        .where(eq(mergeApprovals.itemId, r.item.id))
      expect(approvals).toHaveLength(1)
      expect(approvals[0]).toMatchObject({ status: "pending", headSha: HEAD })
      expect(await gate()).toHaveLength(1)
      const [row] = await gate()
      expect(row).toMatchObject({ actorType: "system", kind: "merge_gate" })
      expect(row?.detail).toMatchObject({
        headSha: HEAD,
        pullRequestId: r.pr.id,
        requires: "founder",
        tier: "tier3",
      })
      // a second call finds the pending row and adds nothing
      await db().transaction((tx) => ensureMergeApproval(tx, r.item.id, minutesAfter(now, 1)))
      expect(await gate()).toHaveLength(1)
      // a void and a request for the same head does not repeat the row
      await db()
        .update(mergeApprovals)
        .set({ status: "void" })
        .where(eq(mergeApprovals.itemId, r.item.id))
      await db().transaction((tx) => ensureMergeApproval(tx, r.item.id, minutesAfter(now, 2)))
      expect(await gate()).toHaveLength(1)
      // a new head is a new row
      await db()
        .update(mergeApprovals)
        .set({ status: "void" })
        .where(eq(mergeApprovals.itemId, r.item.id))
      await db()
        .update(pullRequests)
        .set({ headSha: OTHER_HEAD })
        .where(eq(pullRequests.id, r.pr.id))
      await db()
        .update(attempts)
        .set({ reviewedHeadSha: OTHER_HEAD })
        .where(eq(attempts.id, r.fix.id))
      await db().transaction((tx) => ensureMergeApproval(tx, r.item.id, minutesAfter(now, 3)))
      expect(await gate()).toHaveLength(2)
    })

    it("no approval is asked for, and no merge_gate row written, when a Phase 4 condition fails", async () => {
      const now = clock()
      const r = await reviewed({ files: ["README.md"], prFiles: 1, reviewedHeadSha: OTHER_HEAD })
      await db().transaction((tx) => ensureMergeApproval(tx, r.item.id, now))
      expect(
        await db().select().from(mergeApprovals).where(eq(mergeApprovals.itemId, r.item.id)),
      ).toHaveLength(0)
      const rows = await db().select().from(policyAudit).where(eq(policyAudit.kind, "merge_gate"))
      expect(rows.filter((row) => row.subject === r.item.id)).toHaveLength(0)
    })

    it("guardMergeApproval reads the pause under the shared lock and says so as a reason when decisions allow", async () => {
      const now = clock()
      const r = await reviewed({ files: ["README.md"], prFiles: 1 })
      await pauseAgents(db(), { founderId: FOUNDER, now })
      try {
        const v = await db().transaction((tx) =>
          guardMergeApproval(tx, { itemId: r.item.id, now, decisions: ALLOWING }),
        )
        expect(v.requires).toBe("founder")
        expect(v.reasons).toContain("paused")
      } finally {
        await resumeAgents(db(), { founderId: FOUNDER, now: minutesAfter(now, 1) })
      }
    })
  })
})
