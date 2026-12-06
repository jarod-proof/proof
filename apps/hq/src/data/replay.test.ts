import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import {
  attempts,
  autonomyPolicies,
  policyAudit,
  pullRequests,
  readinessAttestations,
  readinessResults,
  workItemEvents,
  workItems,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { PolicyUnreadable, insertPolicyVersion } from "./policy"
import { WIDENING_NOTE } from "../tuning/replay"
import { tuningOperations } from "../operations/tuning"
import { loadReplayItems, replayPolicyChange } from "./replay"
import { resetSdlc } from "./sdlc.test.helpers"
import { seedAttempt, seedItem, seedPullRequest } from "./work.test.helpers"

const BASE = "http://localhost:3100"
const NOW = new Date("2026-12-03T12:00:00.000Z")
const HEAD = "a".repeat(40)
const minutes = (from: Date, n: number) => new Date(from.getTime() + n * 60_000)
const DAY_START = new Date("2026-12-02T08:00:00.000Z")

const DECIDED: FounderDecisions = {
  ...FOUNDER_DECISIONS,
  levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, ci_failure: "auto_merge" },
  autoMerge: { allowed: true, tiers: ["tier3"] },
}
// Valid under the shipped decisions (the default flags), and under DECIDED too.
const STORED: PolicyConfig = {
  ...DEFAULT_POLICY,
  autonomy: { ...DEFAULT_POLICY.autonomy, ci_failure: "open_pr" },
}
// Valid only under DECIDED: auto-merge by policy is on.
const STORED_MERGING: PolicyConfig = {
  ...STORED,
  flags: { ...STORED.flags, autoMergeByPolicy: true },
}

interface Reply {
  status: number
  body: {
    error?: { code: string; message: string }
    blocked: { message: string; violations: { path: string; rule: string }[] } | null
    evaluated: number
    days: number
    startsRefused: number
    changes: unknown[]
    mergeByPolicy: number
    headline: string
    cannotReplay: string[]
    notes: string[]
    rows: { title: string; displayId: string }[]
    rowsTotal: number
  }
}

describe("replay on past incidents (PGlite)", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founder: TestPerson

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: () => NOW })
    founder = await hq.signUp("founder@example.com")
    // Tier 3 reached in acme/web: the two undo checks pass and a founder attested both.
    for (const checkId of ["feature_flags", "revert_rollback", "preview_deploys"] as const) {
      await hq.db.insert(readinessResults).values({
        id: `r-${checkId}`,
        repo: "acme/web",
        checkId,
        status: "pass",
        detail: "d",
        evidence: [],
        probedAt: NOW,
        recordedBy: "agent",
      })
    }
    for (const checkId of ["feature_flags", "revert_rollback"] as const) {
      await hq.db.insert(readinessAttestations).values({
        id: `a-${checkId}`,
        repo: "acme/web",
        checkId,
        note: "yes",
        attestedBy: "founder-1",
        attestedAt: NOW,
        expiresAt: minutes(NOW, 60 * 24 * 20),
      })
    }
  })
  afterAll(() => hq.close())
  beforeEach(async () => {
    await resetSdlc(hq.db)
  })

  /** One closed incident: an item, its one fix attempt and (when `pr`) the pull request it opened. */
  async function incident(o: {
    n: number
    at?: Date
    cls?: "github_issue" | "ci_failure"
    files?: string[]
    repo?: string
    title?: string
    state?: "done" | "reopened" | "stopped" | "review"
    pr?: boolean
    prState?: "merged" | "open" | "closed"
  }) {
    const at = o.at ?? minutes(DAY_START, o.n)
    const files = o.files ?? ["tests/a.test.ts"]
    const item = await seedItem(hq.db, {
      source: o.cls ?? "ci_failure",
      state: o.state ?? "done",
      title: o.title ?? `Incident ${o.n}`,
      repo: o.repo,
      now: at,
    })
    const attempt = await seedAttempt(hq.db, item.id, {
      number: 1,
      now: at,
      files,
      result: "approved",
    })
    await hq.db
      .update(attempts)
      .set({ reviewedHeadSha: HEAD, reviewerVerdict: "approve" })
      .where(eq(attempts.id, attempt.id))
    if (o.pr !== false) {
      const pr = await seedPullRequest(hq.db, item.id, {
        number: 100 + o.n,
        openedAt: at,
        repo: o.repo,
      })
      await hq.db
        .update(pullRequests)
        .set({
          files: files.length,
          additions: 30,
          deletions: 20,
          checks: [{ name: "ci", state: "passed" }],
          state: o.prState ?? "merged",
          mergedAt: o.prState === undefined || o.prState === "merged" ? at : null,
        })
        .where(eq(pullRequests.id, pr.id))
    }
    return item
  }

  const savePolicyRow = (config: PolicyConfig) =>
    insertPolicyVersion(hq.db, {
      version: 1,
      config,
      createdAt: NOW,
      createdBy: "founder-1",
      note: null,
    })

  const replay = (
    changes: { path: string; after: unknown }[],
    decisions: FounderDecisions = FOUNDER_DECISIONS,
    days = 7,
  ) => replayPolicyChange(hq.db, { changes, days, now: NOW, decisions })

  const call = async (
    body: unknown,
    as: { key: string } | { cookie: string } = founder,
  ): Promise<Reply> => {
    const headers: Record<string, string> = { origin: BASE, "content-type": "application/json" }
    if ("key" in as) headers["x-api-key"] = as.key
    else headers.cookie = as.cookie
    const res = await hq.app.request(`${BASE}/v1/tuning/replay`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as Reply["body"] }
  }

  describe("loadReplayItems", () => {
    it("builds merge facts as GitHub's facts: not paused, from github, the newest fix's files", async () => {
      await incident({ n: 1 })
      const [item] = await loadReplayItems(hq.db, { days: 7, now: NOW })
      expect(item?.merge).toEqual({
        signalClass: "ci_failure",
        paused: false,
        factsFrom: "github",
        paths: ["tests/a.test.ts"],
        fileCount: 1,
        reviewedHeadSha: HEAD,
        headSha: HEAD,
        ciAllPassed: true,
        reviewerVerdict: "approve",
        diffLines: 50,
      })
      expect(item).toMatchObject({
        cls: "ci_failure",
        outcome: "done",
        attemptsToday: 0,
        itemAttemptsUsed: 0,
        displayId: "FAC-1",
      })
    })

    it("paths are null when the file list is unknown, an item without a pull request has no merge facts", async () => {
      await incident({ n: 1, files: [] })
      await incident({ n: 2, pr: false })
      const items = await loadReplayItems(hq.db, { days: 7, now: NOW })
      expect(items[0]?.merge).toMatchObject({ paths: null, fileCount: 0, factsFrom: "github" })
      expect(items[1]?.merge).toBeNull()
    })

    it("counts the attempts on the same UTC day before each start, and only the window's items", async () => {
      for (let n = 1; n <= 3; n++) await incident({ n, pr: false })
      await incident({ n: 9, at: new Date("2026-11-01T10:00:00Z"), pr: false })
      const items = await loadReplayItems(hq.db, { days: 7, now: NOW })
      expect(items.map((i) => i.attemptsToday)).toEqual([0, 1, 2])
    })

    it("reads an item's outcome from its state", async () => {
      await incident({ n: 1, state: "reopened" })
      await incident({ n: 2, state: "stopped" })
      await incident({ n: 3, state: "review" })
      const items = await loadReplayItems(hq.db, { days: 7, now: NOW })
      expect(items.map((i) => i.outcome)).toEqual(["reopened", "stopped", "open"])
    })
  })

  describe("replayPolicyChange", () => {
    it("raising autonomy.ci_failure to auto_merge under the undecided FOUNDER_DECISIONS: 200 with blocked holding level_above_founder_ceiling, mergeByPolicy 0, and the report says the ceiling blocks it", async () => {
      await savePolicyRow(STORED)
      for (let n = 1; n <= 3; n++) await incident({ n })
      const res = await call({
        changes: [{ path: "autonomy.ci_failure", after: "auto_merge" }],
        days: 7,
      })
      expect(res.status).toBe(200)
      expect(res.body.blocked?.violations.map((v) => v.rule)).toContain(
        "level_above_founder_ceiling",
      )
      expect(res.body.mergeByPolicy).toBe(0)
      expect(res.body.rows).toEqual([])
      expect(res.body.headline).toContain("ceiling")
    })

    it("with the founders' decision and tier 3 reached, 14 ci_failure merges go by policy and the 15th (paths unknown) stays with a founder", async () => {
      await savePolicyRow(STORED_MERGING)
      for (let n = 1; n <= 14; n++) await incident({ n })
      await incident({ n: 15, files: [] })
      const report = await replay([{ path: "autonomy.ci_failure", after: "auto_merge" }], DECIDED)
      expect(report.blocked).toBeNull()
      expect(report.mergeByPolicy).toBe(14)
      expect(report.mergeByPolicyLaterReopened).toBe(0)
      expect(report.mergeStaysFounder).toEqual({
        total: 1,
        tiers: { tier1: 1 },
        reasons: { files_unknown: 1 },
      })
      expect(report.evaluated).toBe(15)
      expect(report.rows.map((r) => r.displayId)).not.toContain("FAC-15")
    })

    it("attempts.perDay 40 to 5 with six attempts on one fixture day refuses the sixth start", async () => {
      for (let n = 1; n <= 6; n++) await incident({ n, pr: false })
      const report = await replay([{ path: "attempts.perDay", after: 5 }])
      expect(report.startsRefused).toBe(1)
      expect(report.rows.map((r) => r.displayId)).toEqual(["FAC-6"])
    })

    it("attempts.turnLimit 60 to 30 is listed in cannotReplay and changes no row", async () => {
      for (let n = 1; n <= 3; n++) await incident({ n })
      const report = await replay([{ path: "attempts.turnLimit", after: 30 }])
      expect(report.cannotReplay).toEqual(["attempts.turnLimit"])
      expect(report.rows).toEqual([])
      expect(report.startsRefused).toBe(0)
    })

    it("an autonomy.sentry change on an org with Sentry not connected has evaluated 0 and says Not connected", async () => {
      for (let n = 1; n <= 3; n++) await incident({ n })
      const report = await replay([{ path: "autonomy.sentry", after: "open_pr" }])
      expect(report.evaluated).toBe(0)
      expect(report.notes.join(" ")).toContain("Not connected")
      expect(report.rows).toEqual([])
    })

    it("is identical on a second run and does not read Date.now", async () => {
      for (let n = 1; n <= 8; n++) await incident({ n })
      const changes = [{ path: "attempts.perDay", after: 3 }]
      const first = await replay(changes)
      const real = Date.now
      // PGlite reads the clock itself: only a read from the replay's own code fails the test.
      Date.now = () => {
        if (/(?:data|tuning)\/replay\.ts/.test(new Error().stack ?? "")) {
          throw new Error("the replay read the clock")
        }
        return real()
      }
      try {
        expect(await replay(changes)).toEqual(first)
      } finally {
        Date.now = real
      }
    })

    it("holds at most 50 rows, counts the rest, and serves titles as plain text", async () => {
      const evil = "<img src=x onerror=alert(1)>\u0007 bad"
      await savePolicyRow({ ...STORED, attempts: { ...STORED.attempts, perDay: 100 } })
      for (let n = 1; n <= 60; n++) await incident({ n, pr: false, title: evil })
      const res = await call({ changes: [{ path: "attempts.perDay", after: 5 }], days: 7 })
      expect(res.status).toBe(200)
      expect(res.body.rows).toHaveLength(50)
      expect(res.body.rows[0]?.title).toBe("<img src=x onerror=alert(1)> bad")
      expect(res.body.rowsTotal).toBe(55)
    })

    it("an unreadable stored policy throws PolicyUnreadable", async () => {
      await hq.db.execute(
        sql`insert into "hq"."autonomy_policies" (version, config, created_at, created_by) values (1, '{"nope":true}'::jsonb, ${NOW.toISOString()}, 'f')`,
      )
      await expect(replay([{ path: "attempts.perDay", after: 5 }])).rejects.toBeInstanceOf(
        PolicyUnreadable,
      )
    })
  })

  describe("replay_policy_change", () => {
    const count = async () => ({
      items: await hq.db.$count(workItems),
      attempts: await hq.db.$count(attempts),
      prs: await hq.db.$count(pullRequests),
      events: await hq.db.$count(workItemEvents),
      policies: await hq.db.$count(autonomyPolicies),
      audit: await hq.db.$count(policyAudit),
    })

    it("replay_policy_change writes nothing", async () => {
      await savePolicyRow(STORED)
      for (let n = 1; n <= 4; n++) await incident({ n })
      const before = await count()
      for (const change of [
        { path: "attempts.perDay", after: 2 },
        { path: "autonomy.ci_failure", after: "auto_merge" },
        { path: "autonomy.sentry", after: "open_pr" },
      ]) {
        expect((await call({ changes: [change], days: 7 })).status).toBe(200)
      }
      expect(await count()).toEqual(before)
    })

    it("a key holding only hq_run:read gets 200; one without it, and no session, do not", async () => {
      const body = { changes: [{ path: "attempts.perDay", after: 5 }], days: 7 }
      expect(
        (await call(body, { key: await hq.keyFor(founder, { hq_run: ["read"] }) })).status,
      ).toBe(200)
      expect(
        (await call(body, { key: await hq.keyFor(founder, { hq_spend: ["read"] }) })).status,
      ).toBe(403)
      expect((await call(body, { cookie: "" })).status).toBe(401)
    })

    it("a path outside the candidates is BAD_REQUEST, so are duplicates, no change and a bad window", async () => {
      for (const body of [
        { changes: [{ path: "tiers.tier1.paths", after: [] }], days: 7 },
        { changes: [{ path: "flags.autoDispatch", after: true }], days: 7 },
        { changes: [{ path: "autonomy.manual", after: "open_pr" }], days: 7 },
        { changes: [], days: 7 },
        {
          changes: [
            { path: "attempts.perDay", after: 5 },
            { path: "attempts.perDay", after: 6 },
          ],
          days: 7,
        },
        { changes: [{ path: "attempts.perDay", after: 5 }], days: 0 },
        { changes: [{ path: "attempts.perDay", after: 5 }], days: 91 },
      ]) {
        const res = await call(body)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(res.body.error?.code).toBe("BAD_REQUEST")
      }
    })

    it("a refused change is blocked, not an error, and replays as the policy it is: after is before", async () => {
      for (let n = 1; n <= 6; n++) await incident({ n })
      const res = await call({ changes: [{ path: "attempts.perDay", after: -4 }], days: 7 })
      expect(res.status).toBe(200)
      expect(res.body.blocked).not.toBeNull()
      expect(res.body.evaluated).toBe(0)
      expect(res.body.startsRefused).toBe(0)
      expect(res.body.rows).toEqual([])
      expect(res.body.changes).toEqual([])
    })

    it("an omitted days is 30", async () => {
      await incident({ n: 1, at: new Date("2026-11-10T09:00:00Z"), pr: false })
      const res = await call({ changes: [{ path: "attempts.perDay", after: 5 }] })
      expect(res.status).toBe(200)
      expect(res.body.days).toBe(30)
      expect(res.body.evaluated).toBe(1)
      const week = await call({ changes: [{ path: "attempts.perDay", after: 5 }], days: 7 })
      expect(week.body.evaluated).toBe(0)
    })

    it("only a merged pull request is a merge: an open or closed one adds none and a note says so", async () => {
      await savePolicyRow(STORED_MERGING)
      await incident({ n: 1 })
      await incident({ n: 2, prState: "open" })
      await incident({ n: 3, prState: "closed" })
      const report = await replay([{ path: "autonomy.ci_failure", after: "auto_merge" }], DECIDED)
      expect(report.mergeByPolicy).toBe(1)
      expect(report.notes.join(" ")).toContain("2 items have a pull request that was never merged")
    })

    it("an item in a repo with no readiness results stays with a founder: its own repo is locked, not borrowed", async () => {
      await savePolicyRow(STORED_MERGING)
      await incident({ n: 1 })
      await incident({ n: 2, repo: "acme/unready" })
      const report = await replay([{ path: "autonomy.ci_failure", after: "auto_merge" }], DECIDED)
      expect(report.mergeByPolicy).toBe(1)
      expect(report.mergeStaysFounder.reasons).toMatchObject({ readiness: 1 })
    })

    it("says what the record cannot: a widening, the worst repo's readiness, founder requests", async () => {
      await incident({ n: 1, pr: false })
      const wide = await replay([{ path: "attempts.perDay", after: 50 }])
      expect(wide.notes).toContain(WIDENING_NOTE)
      expect(wide.notes.join(" ")).toContain("a founder asked for are replayed as the agent's own")
      const level = await replay([{ path: "autonomy.ci_failure", after: "auto_merge" }], DECIDED)
      expect(level.notes.join(" ")).toContain("fewest reached checks")
      const narrow = await replay([{ path: "attempts.perDay", after: 5 }])
      expect(narrow.notes).not.toContain(WIDENING_NOTE)
    })

    it("is a read-only POST in OpenAPI, llms.txt and MCP hints", async () => {
      const doc = (await (await hq.app.request(`${BASE}/openapi.json`)).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      expect(doc.paths["/v1/tuning/replay"]?.post).toBeDefined()
      expect(await (await hq.app.request(`${BASE}/llms.txt`)).text()).toContain(
        "replay_policy_change",
      )
    })
  })

  it("the replay's data and rules never import FOUNDER_DECISIONS; the operation does", () => {
    const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8")
    expect(src("./replay.ts")).not.toContain("FOUNDER_DECISIONS")
    expect(src("../tuning/replay.ts")).not.toContain("FOUNDER_DECISIONS")
    expect(src("../operations/tuning.ts")).toContain("FOUNDER_DECISIONS")
  })

  it("the replay reads no clock of its own: now comes in", () => {
    const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8")
    for (const file of ["./replay.ts", "../tuning/replay.ts"]) {
      expect(src(file), file).not.toMatch(/Date\.now|new Date\(\s*\)/)
    }
  })

  it("replay_policy_change declares itself read-only and idempotent", () => {
    const op = tuningOperations({ db: hq.db, now: () => NOW }).find(
      (o) => o.name === "replay_policy_change",
    )
    expect(op?.hints).toMatchObject({ readOnly: true, idempotent: true })
  })
})
