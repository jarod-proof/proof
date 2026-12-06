// ladderFor on in-process Postgres: the items of the last 90 days per class, Phase 5's readiness
// unlocks as get_autonomy_policy assembles them, then the pure ladderOf.
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  autonomyPolicies,
  readinessAttestations,
  readinessResults,
  workItemEvents,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { createHqTestDb } from "../testing"
import { ladderFor } from "./ladder"
import { seedAttempt, seedItem, seedPullRequest } from "./work.test.helpers"

const NOW = new Date("2026-11-17T12:00:00Z")
const DAY = 86_400_000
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

describe("ladderFor on in-process Postgres", () => {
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
      sql`truncate table "hq"."policy_audit", "hq"."autonomy_policies", "hq"."readiness_results", "hq"."readiness_attestations", "hq"."work_items" restart identity cascade`,
    )
  })

  const storePolicy = async (patch: (p: PolicyConfig) => void) => {
    const config = structuredClone(DEFAULT_POLICY)
    patch(config)
    await db().insert(autonomyPolicies).values({
      version: 1,
      config,
      createdAt: NOW,
      createdBy: "founder-1",
      note: null,
    })
  }

  const event = (
    itemId: string,
    at: Date,
    o: {
      to: "deploy" | "verify" | "done" | "reopened" | "stopped"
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

  /** An item that was correctly detected (a fix attempt), `daysAgo` days old. */
  const detected = async (
    daysAgo: number,
    source: "github_issue" | "ci_failure" = "github_issue",
  ) => {
    const item = await seedItem(db(), { source, now: ago(daysAgo), state: "plan" })
    await seedAttempt(db(), item.id, { number: 1, kind: "fix", now: ago(daysAgo) })
    return item
  }
  /** An item whose fix merged `daysAgo` days ago; `end` says how it went since. */
  const merged = async (
    daysAgo: number,
    end: "done" | "open" | "reopened",
    prNumber: number,
    source: "github_issue" | "ci_failure" = "github_issue",
  ) => {
    const item = await seedItem(db(), {
      source,
      now: ago(daysAgo),
      state: end === "done" ? "done" : end === "open" ? "verify" : "reopened",
    })
    await seedAttempt(db(), item.id, { number: 1, kind: "fix", now: ago(daysAgo) })
    await seedPullRequest(db(), item.id, {
      number: prNumber,
      state: "merged",
      mergedAt: ago(daysAgo),
    })
    const mergedAt = new Date(ago(daysAgo).getTime() + 3_600_000)
    await event(item.id, mergedAt, { to: "deploy", reason: "pull_request_merged", actor: "agent" })
    if (end === "done") {
      await event(item.id, new Date(mergedAt.getTime() + 600_000), {
        to: "done",
        reason: "window_passed",
      })
    }
    if (end === "reopened") {
      await event(item.id, new Date(mergedAt.getTime() + 600_000), {
        to: "reopened",
        reason: "recurrence",
      })
    }
    return item
  }
  const entry = async (cls: string, decisions = FOUNDER_DECISIONS) =>
    (await ladderFor(db(), { now: NOW, decisions })).find((e) => e.cls === cls)

  it("answers one entry per ladder class, in order", async () => {
    const all = await ladderFor(db(), { now: NOW, decisions: FOUNDER_DECISIONS })
    expect(all.map((e) => e.cls)).toEqual(["github_issue", "ci_failure", "sentry", "posthog"])
    expect(all.map((e) => e.connected)).toEqual([true, true, false, false])
    expect(all[2]?.progress.label).toBe("Not connected")
  })

  it("10 correct detections at observe are eligible under a ceiling allowing open_pr, and 9 are not", async () => {
    for (let i = 1; i <= 9; i += 1) await detected(i)
    const nine = await entry("github_issue", ALLOWING)
    expect(nine).toMatchObject({
      level: "observe",
      nextLevel: "open_pr",
      eligible: false,
      progress: { have: 9, need: 10, label: "9 of 10" },
    })
    await detected(10)
    const ten = await entry("github_issue", ALLOWING)
    expect(ten).toMatchObject({ eligible: true, blockedBy: null, progress: { have: 10, need: 10 } })
    expect(ten?.counted).toHaveLength(10)
    expect(ten?.anchorItemId).not.toBeNull()
    // the shipped ceiling is Open PR, which an observe class may reach: still eligible
    expect((await entry("github_issue"))?.eligible).toBe(true)
    // another class is untouched by these items
    expect((await entry("ci_failure"))?.progress.have).toBe(0)
  })

  it("20 clean merges at open_pr are blockedBy founder_decision under the shipped ceiling, and eligible when it allows auto_merge and the undo checks are attested", async () => {
    await storePolicy((p) => {
      p.autonomy.github_issue = "open_pr"
    })
    for (let i = 1; i <= 20; i += 1) await merged(i, "done", 100 + i)
    const shipped = await entry("github_issue")
    expect(shipped).toMatchObject({
      level: "open_pr",
      nextLevel: "auto_merge",
      eligible: false,
      blockedBy: "founder_decision",
      progress: { have: 20, need: 20 },
    })
    expect(shipped?.counted[0]).toEqual({
      displayId: expect.stringMatching(/^FAC-\d+$/),
      prNumber: expect.any(Number),
    })
    // the undo checks attested: a ceiling that allows auto_merge makes it eligible
    await seedUndoChecks({ attested: true })
    expect((await entry("github_issue", ALLOWING))?.eligible).toBe(true)
  })

  it("a merge still in its window is skipped, and a reopened merge breaks the run", async () => {
    await storePolicy((p) => {
      p.autonomy.github_issue = "open_pr"
    })
    for (let i = 1; i <= 5; i += 1) await merged(i, "done", 100 + i)
    await merged(6, "open", 200)
    await merged(7, "reopened", 201)
    for (let i = 8; i <= 12; i += 1) await merged(i, "done", 100 + i)
    const e = await entry("github_issue")
    expect(e?.progress).toMatchObject({ have: 5, need: 20 })
    expect(e?.counted.map((c) => c.prNumber)).toEqual([101, 102, 103, 104, 105])
  })

  it("an item stopped by a founder breaks the observe streak", async () => {
    for (let i = 1; i <= 3; i += 1) await detected(i)
    const stopped = await seedItem(db(), { source: "github_issue", now: ago(4), state: "stopped" })
    await event(stopped.id, ago(4), { to: "stopped", reason: "stopped", actor: "founder" })
    for (let i = 5; i <= 12; i += 1) await detected(i)
    expect((await entry("github_issue"))?.progress).toMatchObject({ have: 3, need: 10 })
  })

  it("an auto_merge class with 2 reopens among its newest merges is demotionDue, and 1 is not", async () => {
    await storePolicy((p) => {
      p.autonomy.github_issue = "auto_merge"
    })
    await seedUndoChecks({ attested: true })
    for (let i = 1; i <= 6; i += 1) await merged(i, "done", 100 + i)
    await merged(7, "reopened", 300)
    const one = await entry("github_issue", ALLOWING)
    expect(one).toMatchObject({ level: "auto_merge", demotionDue: false })
    expect(one?.progress.label).toBe("1 of 2 used")
    await merged(8, "reopened", 301)
    expect((await entry("github_issue", ALLOWING))?.demotionDue).toBe(true)
  })

  it("items older than 90 days are ignored", async () => {
    for (let i = 1; i <= 10; i += 1) await detected(91 + i)
    expect((await entry("github_issue", ALLOWING))?.progress.have).toBe(0)
    await detected(89)
    expect((await entry("github_issue", ALLOWING))?.progress.have).toBe(1)
  })

  /** Probe results for the undo checks, and (or not) a founder's attestation of each. */
  async function seedUndoChecks(o: { attested: boolean; revertAttested?: boolean }) {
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
      if (o.attested && (checkId !== "revert_rollback" || o.revertAttested !== false)) {
        await db()
          .insert(readinessAttestations)
          .values({
            id: crypto.randomUUID(),
            repo: "acme/web",
            checkId,
            note: "we tried it",
            attestedBy: "founder-1",
            attestedAt: ago(1),
            expiresAt: new Date(NOW.getTime() + 20 * DAY),
          })
      }
    }
  }

  it("a fresh probe pass on revert_rollback with no founder attestation leaves auto_merge not reached in the ladder; with the attestation it is reached", async () => {
    await storePolicy((p) => {
      p.autonomy.github_issue = "auto_merge"
    })
    await seedUndoChecks({ attested: true, revertAttested: false })
    // a probe or agent-written pass is never a founder's word: tier 3 stays locked, the level falls
    const unattested = await entry("github_issue", ALLOWING)
    expect(unattested).toMatchObject({ level: "open_pr", blockedBy: "readiness", eligible: false })
    await db().execute(sql`truncate table "hq"."readiness_results", "hq"."readiness_attestations"`)
    await seedUndoChecks({ attested: true })
    expect((await entry("github_issue", ALLOWING))?.level).toBe("auto_merge")
  })

  it("an item with two merge events and two pull requests counts once, from its first merge and its merged request", async () => {
    const item = await merged(10, "done", 701)
    const alone = await ladderFor(db(), { now: NOW, decisions: FOUNDER_DECISIONS })
    // a second merge (a revert and a re-land) and a second, newer, still-open request
    await event(item.id, new Date(ago(5).getTime()), {
      to: "deploy",
      reason: "pull_request_merged",
      actor: "agent",
    })
    await seedPullRequest(db(), item.id, { number: 702, state: "open", mergedAt: null })
    // the extra merge event and the extra open request change nothing the ladder counts
    expect(await ladderFor(db(), { now: NOW, decisions: FOUNDER_DECISIONS })).toEqual(alone)
  })

  it("an unreadable stored policy is not read as the defaults", async () => {
    await db()
      .insert(autonomyPolicies)
      .values({
        version: 1,
        config: { nonsense: true } as never,
        createdAt: NOW,
        createdBy: "x",
        note: null,
      })
    await expect(ladderFor(db(), { now: NOW, decisions: FOUNDER_DECISIONS })).rejects.toMatchObject(
      {
        name: "PolicyUnreadable",
      },
    )
  })
})
