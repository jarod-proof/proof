// The board and the factory status read in a bounded number of queries, and answer exactly what
// they answered when each item was read on its own (A19). Three things are pinned here:
//   1. a characterization: a seeded board (every state, questions, merge approvals, attempts, a
//      cycle-2 item, terminal items of today and of yesterday) whose `workBoard` and
//      `factoryStatus` JSON was recorded from the per-item code and is kept in `__fixtures__`;
//   2. the query count of a board does not grow with the item count;
//   3. the count stays under a small ceiling.
// Run in-process Postgres (PGlite) with hq's real migrations, like work-board.test.ts.
import { existsSync, readFileSync, writeFileSync } from "node:fs"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import {
  agentQuestions,
  contractItems,
  mergeApprovals,
  signals,
  spend,
  verificationWindows,
  type WorkEventKind,
  workItems,
} from "../db/schema"
import { createHqTestDb } from "../testing"
import type { VerifierKind, WorkState } from "../work/machine"
import { factoryStatus } from "./status"
import {
  forceState,
  minutesAfter,
  NOW,
  resetWork,
  seedAttempt,
  seedItem,
  seedPullRequest,
} from "./work.test.helpers"
import { currentPullRequest, toWorkItemRow } from "./work-items"
import { workBoard, workItemSummaries } from "./work-board"
import { appendEvent } from "./work-events"

const MIN = 1
const HOUR = 60
const SHA = "a".repeat(40)
const SHA2 = "b".repeat(40)

const FIXTURE = new URL("./__fixtures__/work-board.perf.expected.json", import.meta.url)

/** A test database whose every query is counted (and, with `delayMs`, held back). */
type Instrumented = {
  /** Queries since the last `reset`; the transaction's BEGIN and COMMIT are not counted. */
  count: () => number
  reset: () => void
  delayMs: number
}
type Queryable = {
  query: (...args: unknown[]) => Promise<unknown>
  exec: (...args: unknown[]) => Promise<unknown>
}
type PgliteLike = Queryable & { transaction: (fn: (tx: Queryable) => Promise<unknown>) => unknown }

function instrument(db: unknown): Instrumented {
  const client = (db as { $client: PgliteLike }).$client
  const state = { n: 0, delayMs: 0 }
  const wrap = (target: Queryable): Queryable =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver)
        if (prop !== "query" && prop !== "exec") return value
        return async (...args: unknown[]) => {
          state.n += 1
          if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs))
          return (value as (...a: unknown[]) => Promise<unknown>).apply(t, args)
        }
      },
    })
  const transaction = client.transaction.bind(client)
  client.transaction = (fn) => transaction((tx) => fn(wrap(tx)))
  const query = client.query.bind(client)
  client.query = async (...args) => {
    state.n += 1
    if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs))
    return query(...args)
  }
  return {
    count: () => state.n,
    reset: () => {
      state.n = 0
    },
    get delayMs() {
      return state.delayMs
    },
    set delayMs(ms: number) {
      state.delayMs = ms
    },
  }
}

describe("the board and the factory status (in-process Postgres, A19)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  let queries: Instrumented
  let uuid = 0
  beforeAll(async () => {
    test = await createHqTestDb()
    queries = instrument(test.db)
  })
  afterAll(async () => {
    await test.close()
  })
  beforeEach(async () => {
    // Stable ids, so the recorded JSON does not change from run to run.
    uuid = 0
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
      uuid += 1
      return `00000000-0000-4000-8000-${String(uuid).padStart(12, "0")}`
    })
    await resetWork(test.db)
    await test.db.delete(spend)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })
  const db = () => test.db

  // ---- seeding ---------------------------------------------------------------------------------
  async function seedSignal(itemId: string, summary: string, at: Date = NOW) {
    await db()
      .insert(signals)
      .values({
        id: crypto.randomUUID(),
        source: "github_issue",
        externalId: crypto.randomUUID(),
        dedupeKey: `key-${itemId}`,
        repo: "acme/web",
        title: "A signal",
        summary,
        url: "https://github.com/acme/web/issues/1",
        payload: null,
        occurredAt: at,
        receivedAt: at,
        itemId,
        recordedByType: "agent",
        recordedById: "agent-key",
      })
  }

  async function seedApproval(
    itemId: string,
    pullRequestId: string,
    o: { status?: "pending" | "approved" | "void"; headSha?: string; requestedAt?: Date } = {},
  ) {
    await db()
      .insert(mergeApprovals)
      .values({
        id: crypto.randomUUID(),
        itemId,
        pullRequestId,
        headSha: o.headSha ?? SHA,
        status: o.status ?? "pending",
        requestedAt: o.requestedAt ?? NOW,
        decidedBy: o.status === "approved" ? "founder-1" : null,
        decidedAt: o.status === "approved" ? NOW : null,
      })
  }

  async function seedQuestion(
    itemId: string,
    o: { createdAt?: Date; status?: "open" | "answered" | "withdrawn"; prompt?: string } = {},
  ) {
    await db()
      .insert(agentQuestions)
      .values({
        id: crypto.randomUUID(),
        itemId,
        prompt: o.prompt ?? "Which way?",
        options: [
          { id: "a", label: "Option A" },
          { id: "b", label: "Option B", detail: "More work" },
        ],
        defaultOptionId: "a",
        status: o.status ?? "open",
        createdAt: o.createdAt ?? NOW,
      })
  }

  async function seedContract(
    itemId: string,
    kinds: { kind: VerifierKind; status?: "pending" | "passing" | "failing"; cycle?: number }[],
  ) {
    let position = 0
    for (const k of kinds) {
      await db()
        .insert(contractItems)
        .values({
          id: crypto.randomUUID(),
          itemId,
          cycle: k.cycle ?? 1,
          position: ++position,
          text: `Contract ${k.kind}`,
          verifierKind: k.kind,
          status: k.status ?? "pending",
          evidence: k.status === "passing" ? "It held." : null,
          checkedAt: k.status ? NOW : null,
          createdByType: "agent",
          createdById: "agent-key",
        })
    }
  }

  async function seedWindow(
    itemId: string,
    o: {
      startsAt: Date
      endsAt: Date
      status?: "running" | "passed" | "failed" | "stopped"
      cycle?: number
    },
  ) {
    await db()
      .insert(verificationWindows)
      .values({
        id: crypto.randomUUID(),
        itemId,
        cycle: o.cycle ?? 1,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        status: o.status ?? "running",
      })
  }

  async function event(
    itemId: string,
    kind: WorkEventKind,
    at: Date,
    o: { fromState?: WorkState; toState?: WorkState; reason?: string; cycle?: number } = {},
  ) {
    await db().transaction((tx) =>
      appendEvent(tx, {
        itemId,
        at,
        kind,
        fromState: o.fromState ?? null,
        toState: o.toState ?? null,
        actor: { type: "system", id: "hq" },
        reason: o.reason ?? null,
        note: null,
        detail: null,
        cycle: o.cycle ?? 1,
      }),
    )
  }

  /** The recorded scenario: every shape the board and the status read, in a fixed order. */
  async function seedScenario() {
    const mk = (state: WorkState, title: string, o: Parameters<typeof seedItem>[1] = {}) =>
      seedItem(db(), { state, title, ...o })

    // triage / signal, with and without a signal row
    const triage = await mk("triage", "triage with a signal")
    await seedSignal(triage.id, "GitHub issue #1 opened by octo")
    await mk("signal", "a bare signal", { repo: "Acme/Docs" })

    // plan with a contract and a requested attempt
    const plan = await mk("plan", "plan with a contract", { attemptLimit: 3 })
    await seedContract(plan.id, [{ kind: "ci" }, { kind: "signal_recurrence" }])
    await seedAttempt(db(), plan.id, { number: 1, kind: "fix", status: "requested", result: null })

    // attempt: a fresh running one, a stale one (stuck), an exhausted budget
    const running = await mk("attempt", "attempt running", { attemptLimit: 3 })
    await seedAttempt(db(), running.id, {
      number: 1,
      status: "running",
      result: null,
      leaseExpiresAt: minutesAfter(NOW, 30 * MIN),
    })
    const stale = await mk("attempt", "attempt stale", { now: minutesAfter(NOW, -2 * HOUR) })
    await seedAttempt(db(), stale.id, {
      number: 1,
      status: "running",
      result: null,
      leaseExpiresAt: minutesAfter(NOW, -10 * MIN),
    })
    const exhausted = await mk("attempt", "attempt exhausted", {
      attemptLimit: 2,
      now: minutesAfter(NOW, -3 * HOUR),
    })
    await seedAttempt(db(), exhausted.id, { number: 1, result: "failed" })
    await seedAttempt(db(), exhausted.id, {
      number: 2,
      result: "rejected",
      now: minutesAfter(NOW, -HOUR),
    })

    // questions: two open (the oldest shows), one answered, one behind a merge approval
    const asking = await mk("attempt", "asking a question", { now: minutesAfter(NOW, -4 * HOUR) })
    await seedQuestion(asking.id, { createdAt: minutesAfter(NOW, -90 * MIN), prompt: "Newer?" })
    await seedQuestion(asking.id, { createdAt: minutesAfter(NOW, -120 * MIN), prompt: "Oldest?" })
    await seedQuestion(asking.id, { status: "answered", prompt: "Settled" })

    // review: pending approval, approved but none waiting, no pull request, a stale head
    const merge = await mk("review", "merge approval waits", { now: minutesAfter(NOW, -5 * HOUR) })
    const mergeFix = await seedAttempt(db(), merge.id, {
      number: 1,
      result: "approved",
      branch: "factory/fix-7",
    })
    const mergePr = await seedPullRequest(db(), merge.id, {
      number: 7,
      branch: "factory/fix-7",
      attemptId: mergeFix.id,
    })
    await seedApproval(merge.id, mergePr.id, { requestedAt: minutesAfter(NOW, -45 * MIN) })
    await seedQuestion(merge.id, { prompt: "Hidden behind the approval" })
    await seedSignal(merge.id, "second signal", minutesAfter(NOW, -HOUR))
    await seedSignal(merge.id, "first signal wins", minutesAfter(NOW, -6 * HOUR))

    const noApproval = await mk("review", "approved fix, no approval")
    await seedAttempt(db(), noApproval.id, { number: 1, result: "approved", branch: "factory/f-8" })
    await seedPullRequest(db(), noApproval.id, { number: 8, branch: "factory/f-8" })

    const noPr = await mk("review", "approved fix, no pull request")
    await seedAttempt(db(), noPr.id, { number: 1, result: "approved" })

    const stalePr = await mk("review", "approval for an old head")
    await seedAttempt(db(), stalePr.id, { number: 1, result: "approved", branch: "factory/f-9" })
    const stalePrRow = await seedPullRequest(db(), stalePr.id, { number: 9, branch: "factory/f-9" })
    await seedApproval(stalePr.id, stalePrRow.id, { status: "void", headSha: SHA2 })

    // cycle 2: a pull request of cycle 1 (by attempt) and of cycle 2 (by branch); two on one branch
    const cycle2 = await mk("review", "second cycle", { cycle: 2, now: minutesAfter(NOW, -HOUR) })
    const oldFix = await seedAttempt(db(), cycle2.id, {
      number: 1,
      cycle: 1,
      result: "approved",
      branch: "factory/old",
    })
    await seedAttempt(db(), cycle2.id, {
      number: 2,
      cycle: 2,
      result: "approved",
      branch: "factory/new",
    })
    await seedPullRequest(db(), cycle2.id, {
      number: 20,
      branch: "factory/old",
      attemptId: oldFix.id,
      openedAt: minutesAfter(NOW, -10 * MIN),
    })
    await seedPullRequest(db(), cycle2.id, {
      number: 21,
      branch: "factory/new",
      openedAt: minutesAfter(NOW, -30 * MIN),
    })
    await seedPullRequest(db(), cycle2.id, {
      number: 22,
      branch: "factory/new",
      openedAt: minutesAfter(NOW, -20 * MIN),
    })

    // deploy with a merged pull request merged today (the observed move and GitHub's merged_at)
    const deploy = await mk("deploy", "deploying", { now: minutesAfter(NOW, -2 * HOUR) })
    await seedAttempt(db(), deploy.id, { number: 1, result: "approved", branch: "factory/dep" })
    await seedPullRequest(db(), deploy.id, {
      number: 30,
      branch: "factory/dep",
      state: "merged",
      mergedAt: minutesAfter(NOW, -2 * HOUR),
    })
    await event(deploy.id, "transition", minutesAfter(NOW, -2 * HOUR), {
      fromState: "review",
      toState: "deploy",
      reason: "pull_request_merged",
    })
    // a pull request merged today that is no longer the item's current one
    const oldMerge = await mk("triage", "merged elsewhere", { now: minutesAfter(NOW, -HOUR) })
    await seedAttempt(db(), oldMerge.id, { number: 1, cycle: 1, branch: "factory/x" })
    await seedPullRequest(db(), oldMerge.id, {
      number: 31,
      branch: "factory/x",
      state: "merged",
      mergedAt: minutesAfter(NOW, -3 * HOUR),
      openedAt: minutesAfter(NOW, -5 * HOUR),
    })

    // an item that is NOT on the board (stopped yesterday) whose pull request merged today: it is
    // loaded only for `resolvedToday`
    const offBoard = await mk("stopped", "off the board, merged today", {
      now: minutesAfter(NOW, -13 * HOUR),
    })
    await seedAttempt(db(), offBoard.id, { number: 1, branch: "factory/off" })
    await seedPullRequest(db(), offBoard.id, {
      number: 32,
      branch: "factory/off",
      state: "merged",
      mergedAt: minutesAfter(NOW, -HOUR),
    })

    // verify: window ended with a failing contract, window ended with none, window still running
    const ended = await mk("verify", "window ended", { now: minutesAfter(NOW, -26 * HOUR + 1) })
    await forceState(db(), ended.id, "verify", minutesAfter(NOW, -3 * HOUR))
    await seedContract(ended.id, [
      { kind: "ci", status: "passing" },
      { kind: "signal_recurrence", status: "pending" },
    ])
    await seedWindow(ended.id, {
      startsAt: minutesAfter(NOW, -30 * HOUR),
      endsAt: minutesAfter(NOW, -HOUR),
    })
    const endedBare = await mk("verify", "window ended, no contract", {
      now: minutesAfter(NOW, -4 * HOUR),
    })
    await seedWindow(endedBare.id, {
      startsAt: minutesAfter(NOW, -30 * HOUR),
      endsAt: minutesAfter(NOW, -2 * HOUR),
    })
    const watching = await mk("verify", "window running", { now: minutesAfter(NOW, -HOUR) })
    await seedContract(watching.id, [{ kind: "signal_recurrence" }])
    await seedWindow(watching.id, {
      startsAt: minutesAfter(NOW, -HOUR),
      endsAt: minutesAfter(NOW, 23 * HOUR),
    })

    // done today (verified today), done with a recurrence contract, stopped, reopened
    const done = await mk("done", "done and verified", { now: minutesAfter(NOW, -90 * MIN) })
    await seedContract(done.id, [
      { kind: "ci", status: "passing" },
      { kind: "reviewer", status: "failing" },
    ])
    await seedWindow(done.id, {
      startsAt: minutesAfter(NOW, -30 * HOUR),
      endsAt: minutesAfter(NOW, -2 * HOUR),
      status: "passed",
    })
    await event(done.id, "transition", minutesAfter(NOW, -90 * MIN), {
      fromState: "verify",
      toState: "done",
      reason: "verification_passed",
    })
    const doneRecur = await mk("done", "done with recurrence", {
      now: minutesAfter(NOW, -80 * MIN),
    })
    await seedContract(doneRecur.id, [{ kind: "signal_recurrence", status: "passing" }])
    const doneBare = await mk("done", "done, no contract", { now: minutesAfter(NOW, -70 * MIN) })
    await seedSignal(doneBare.id, "signal of a done item")
    const stopped = await mk("stopped", "stopped today", { now: minutesAfter(NOW, -60 * MIN) })
    await seedAttempt(db(), stopped.id, {
      number: 1,
      status: "running",
      result: null,
      leaseExpiresAt: minutesAfter(NOW, 10 * MIN),
    })
    await seedPullRequest(db(), stopped.id, { number: 40, state: "closed" })
    const reopened = await mk("reopened", "reopened today", { now: minutesAfter(NOW, -50 * MIN) })
    await event(reopened.id, "transition", minutesAfter(NOW, -50 * MIN), {
      fromState: "done",
      toState: "reopened",
      reason: "signal_recurred",
    })

    // changed yesterday: none of these may show
    await mk("done", "done yesterday", { now: minutesAfter(NOW, -13 * HOUR) })
    await mk("stopped", "stopped yesterday", { now: minutesAfter(NOW, -14 * HOUR) })
    await mk("reopened", "reopened yesterday", { now: minutesAfter(NOW, -15 * HOUR) })
  }

  const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value))
  /** Every item, in `FAC-` order: what the list operation hands to `workItemSummaries`. */
  const allItems = async () =>
    (await db().select().from(workItems).orderBy(workItems.number)).map(toWorkItemRow)

  // ---- 1. the characterization ------------------------------------------------------------------
  describe("the recorded board and status", () => {
    it("answers exactly what the per-item reads answered", async () => {
      await seedScenario()
      const actual = asJson({
        board: await workBoard(db(), NOW),
        boardClaim: await workBoard(db(), NOW, { dispatch: "claim" }),
        status: await factoryStatus(db(), NOW),
        list: await workItemSummaries(db(), await allItems(), NOW),
      })
      if (!existsSync(FIXTURE)) {
        writeFileSync(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`)
        throw new Error(`recorded ${FIXTURE.pathname}: review it, format it, run again`)
      }
      // Byte for byte: the same keys in the same order, not just equal values.
      const recorded = JSON.stringify(JSON.parse(readFileSync(FIXTURE, "utf8")))
      expect(JSON.stringify(actual)).toBe(recorded)
    })

    it("the recorded board has the shapes it is meant to pin", async () => {
      await seedScenario()
      const board = await workBoard(db(), NOW)
      const titles = board.columns.flatMap((c) => c.items.map((i) => i.title))
      expect(titles).toContain("done and verified")
      expect(titles).not.toContain("done yesterday")
      expect(titles).not.toContain("stopped yesterday")
      expect(titles).not.toContain("reopened yesterday")
      expect(board.needsYou.map((n) => n.kind).sort()).toEqual([
        "agent_question",
        "attempt_budget",
        "merge_approval",
        "stuck_attempt",
      ])
      expect(board.stats.resolvedToday).toBeGreaterThan(0)
      expect(board.stats.verifiedToday).toBeGreaterThan(0)
      expect(board.stats.reopened).toBeGreaterThan(0)
      const status = await factoryStatus(db(), NOW)
      expect(status.work?.pendingMergeApprovals).toBe(1)
      expect(status.work?.openQuestions).toBe(3)
    })
  })

  // The board picks each item's pull request in memory; `currentPullRequest` picks it in SQL.
  describe("the pull request of the current cycle", () => {
    it("is the one currentPullRequest picks, for every item of the scenario", async () => {
      await seedScenario()
      const board = await workBoard(db(), NOW)
      const cards = board.columns.flatMap((c) => c.items)
      expect(cards.length).toBeGreaterThan(20)
      let withPullRequest = 0
      for (const row of await db().select().from(workItems)) {
        const card = cards.find((c) => c.id === row.id)
        if (!card) continue
        const sql = await currentPullRequest(db() as never, toWorkItemRow(row))
        expect(card.pullRequest?.number ?? null, card.title).toBe(sql?.number ?? null)
        if (sql) withPullRequest += 1
      }
      expect(withPullRequest).toBeGreaterThan(5)
    })

    // One item of cycle 2 per rule. Its NEWEST pull request is the one the rule is about; an older
    // pull request (70, on a branch no attempt reported) always qualifies. So the answer is the
    // newest when the rule lets it count, and 70 when it does not: a flipped rule changes it.
    const OLDER = minutesAfter(NOW, -60)
    const NEWEST = minutesAfter(NOW, -10)
    async function oddItem(title: string) {
      const item = await seedItem(db(), { state: "review", title, cycle: 2 })
      await seedAttempt(db(), item.id, { number: 1, cycle: 2, result: "approved", branch: "cur" })
      await seedPullRequest(db(), item.id, { number: 70, branch: "q", openedAt: OLDER })
      return item
    }
    async function expectCurrent(title: string, number: number) {
      const board = await workBoard(db(), NOW)
      const card = board.columns.flatMap((c) => c.items).find((i) => i.title === title)
      expect(card?.pullRequest?.number, title).toBe(number)
      const row = (await db().select().from(workItems)).find((r) => r.title === title)
      if (!row) throw new Error(`no item ${title}`)
      const sql = await currentPullRequest(db() as never, toWorkItemRow(row))
      expect(sql?.number, `${title} (SQL)`).toBe(number)
    }

    it("counts a pull request that remembers ANOTHER item's attempt of this cycle", async () => {
      const other = await seedItem(db(), { state: "attempt", title: "owns the attempt", cycle: 2 })
      const theirs = await seedAttempt(db(), other.id, { number: 1, cycle: 2, branch: "t" })
      const item = await oddItem("links to another item")
      await seedPullRequest(db(), item.id, {
        number: 71,
        branch: "x",
        attemptId: theirs.id,
        openedAt: NEWEST,
      })
      await expectCurrent("links to another item", 71)
    })

    it("skips a pull request that remembers an attempt that does not exist", async () => {
      const item = await oddItem("links to nothing")
      await seedPullRequest(db(), item.id, {
        number: 72,
        branch: "x",
        attemptId: "no-such-attempt",
        openedAt: NEWEST,
      })
      await expectCurrent("links to nothing", 70)
    })

    it("skips a pull request that remembers an attempt of another cycle", async () => {
      const item = await oddItem("links to an old cycle")
      const old = await seedAttempt(db(), item.id, { number: 2, cycle: 1, branch: "x" })
      await seedPullRequest(db(), item.id, {
        number: 73,
        branch: "x",
        attemptId: old.id,
        openedAt: NEWEST,
      })
      await expectCurrent("links to an old cycle", 70)
    })

    it("skips an attempt-less pull request on a branch only another cycle reported", async () => {
      const item = await oddItem("branch of an old cycle")
      await seedAttempt(db(), item.id, { number: 2, cycle: 1, branch: "z" })
      await seedPullRequest(db(), item.id, { number: 74, branch: "z", openedAt: NEWEST })
      await expectCurrent("branch of an old cycle", 70)
    })

    it("counts an attempt-less pull request on a branch the current cycle reported", async () => {
      const item = await oddItem("branch of this cycle")
      await seedAttempt(db(), item.id, { number: 2, cycle: 1, branch: "s" })
      await seedAttempt(db(), item.id, { number: 3, cycle: 2, branch: "s" })
      await seedPullRequest(db(), item.id, { number: 75, branch: "s", openedAt: NEWEST })
      await expectCurrent("branch of this cycle", 75)
    })

    it("counts an attempt-less pull request on a branch no attempt reported", async () => {
      const item = await oddItem("branch nobody reported")
      await seedPullRequest(db(), item.id, { number: 76, branch: "n", openedAt: NEWEST })
      await expectCurrent("branch nobody reported", 76)
    })

    it("does not match a branch against an attempt with no branch", async () => {
      const item = await oddItem("attempt without a branch")
      await seedAttempt(db(), item.id, { number: 2, cycle: 1, branch: null })
      await seedPullRequest(db(), item.id, { number: 77, branch: "w", openedAt: NEWEST })
      await expectCurrent("attempt without a branch", 77)
    })
  })

  // ---- 2. the query count ------------------------------------------------------------------------
  /** `n` items of the shapes that cost queries: facts, pull requests, approvals, questions. */
  async function seedMany(n: number) {
    for (let i = 0; i < n; i++) {
      const at = minutesAfter(NOW, -i)
      switch (i % 6) {
        case 0: {
          const item = await seedItem(db(), { state: "review", now: at })
          const fix = await seedAttempt(db(), item.id, {
            number: 1,
            result: "approved",
            branch: `b-${i}`,
          })
          const pr = await seedPullRequest(db(), item.id, {
            number: 100 + i,
            branch: `b-${i}`,
            attemptId: fix.id,
          })
          await seedApproval(item.id, pr.id)
          break
        }
        case 1: {
          const item = await seedItem(db(), { state: "attempt", now: at })
          await seedQuestion(item.id)
          break
        }
        case 2: {
          const item = await seedItem(db(), { state: "verify", now: at })
          await seedContract(item.id, [{ kind: "ci" }])
          await seedWindow(item.id, {
            startsAt: minutesAfter(at, -30 * HOUR),
            endsAt: minutesAfter(at, -HOUR),
          })
          break
        }
        case 3: {
          const item = await seedItem(db(), { state: "stopped", now: at })
          await seedSignal(item.id, "a signal")
          // Merged today: the resolved-today read looks at every such pull request.
          await seedPullRequest(db(), item.id, {
            number: 200 + i,
            branch: `m-${i}`,
            state: "merged",
            mergedAt: at,
          })
          break
        }
        case 4: {
          const item = await seedItem(db(), { state: "done", now: at })
          await seedContract(item.id, [{ kind: "ci", status: "passing" }])
          break
        }
        default: {
          const item = await seedItem(db(), { state: "attempt", attemptLimit: 1, now: at })
          await seedAttempt(db(), item.id, { number: 1, result: "failed" })
        }
      }
    }
  }

  async function countsFor(n: number) {
    await resetWork(db())
    await seedMany(n)
    queries.reset()
    await workBoard(db(), NOW)
    const board = queries.count()
    queries.reset()
    await factoryStatus(db(), NOW)
    const status = queries.count()
    const items = await allItems()
    queries.reset()
    await workItemSummaries(db(), items, NOW)
    const list = queries.count()
    return { board, status, list }
  }

  describe("the number of queries", () => {
    it("does not grow with the number of items", async () => {
      const few = await countsFor(3)
      const many = await countsFor(30)
      expect(few.board).toBeGreaterThan(0)
      expect(many.board).toBe(few.board)
      expect(many.status).toBe(few.status)
      expect(many.list).toBe(few.list)
    })

    it("stays under a small ceiling", async () => {
      const many = await countsFor(30)
      expect(many.board).toBeLessThanOrEqual(20)
      expect(many.status).toBeLessThanOrEqual(32)
      expect(many.list).toBeLessThanOrEqual(12)
    })
  })
})
