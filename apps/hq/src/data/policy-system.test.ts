// The system form of savePolicy (Phase 7 Task 1): it can only narrow, or restore the paths of a
// trial whose versions line up, and every other save is a founder's. Each refusal below isolates ONE
// condition (a value inside the bounds and under the ceiling, so only that check refuses it): the
// mutants in the task's checks remove one check at a time and the matching test must fail alone.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { desc, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createFakeHq } from "../../web/src/test/fake-hq"
import { autonomyPolicyFixture } from "../../web/src/test/fixtures"
import { createHqHarness } from "../app.test.helpers"
import { autonomyPolicies, experiments, policyAudit } from "../db/schema"
import { SYSTEM_SAVE_PATHS } from "../policy/constants"
import { DEFAULT_POLICY } from "../policy/defaults"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { classifyChange } from "../policy/widening"
import type { ExperimentStatus } from "../tuning/constants"
import { createHqTestDb } from "../testing"
import { startExperiment } from "./experiments"
import {
  buildEnforcement,
  listPolicyChanges,
  PolicyRefused,
  policyValueAt,
  readPolicy,
  savePolicy,
  type SystemSave,
} from "./policy"

const T0 = new Date("2026-11-17T12:00:00Z")
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
const SYSTEM = { type: "system", id: "system:tuning" } as const
type Db = Parameters<typeof savePolicy>[0]
type Change = { path: string; before: unknown; after: unknown }

const caught = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  )

/** A founder save of the current policy with `patch` applied. */
async function founder(
  db: Db,
  patch: (p: PolicyConfig) => void,
  opts: { by?: string; decisions?: FounderDecisions; now?: Date } = {},
) {
  const current = await readPolicy(db)
  const policy = structuredClone(current.policy)
  patch(policy)
  return savePolicy(db, {
    baseVersion: current.version,
    policy,
    founderId: opts.by ?? "founder-1",
    decisions: opts.decisions ?? FOUNDER_DECISIONS,
    now: opts.now ?? at(current.version),
  })
}

const narrowInput = (changes: Change[], extra: Partial<SystemSave> = {}): SystemSave => ({
  actor: SYSTEM,
  note: "narrowing",
  decisions: FOUNDER_DECISIONS,
  now: T0,
  system: { kind: "narrow", changes },
  ...extra,
})
const restoreInput = (
  r: { from: number; applied: number; paths: string[]; experimentId?: string },
  extra: Partial<SystemSave> = {},
): SystemSave => ({
  actor: SYSTEM,
  note: "restoring",
  decisions: FOUNDER_DECISIONS,
  now: T0,
  system: {
    kind: "restore",
    experimentId: r.experimentId ?? "exp-1",
    fromVersion: r.from,
    appliedVersion: r.applied,
    paths: r.paths,
  },
  ...extra,
})

const counts = async (db: Db) => ({
  versions: (await db.select().from(autonomyPolicies)).length,
  audit: (await db.select().from(policyAudit)).length,
})

/** The save is refused as one invalid_shape violation, with no version and no audit row written. */
async function expectRefused(db: Db, input: SystemSave, message: RegExp, path?: string) {
  const before = await counts(db)
  const e = await caught(savePolicy(db, input))
  expect(e, "a PolicyRefused").toBeInstanceOf(PolicyRefused)
  const refused = e as PolicyRefused
  expect(refused.reason).toBeNull()
  expect(refused.violations).toHaveLength(1)
  expect(refused.violations[0]?.rule).toBe("invalid_shape")
  expect(refused.violations[0]?.message).toMatch(message)
  if (path !== undefined) expect(refused.violations[0]?.path).toBe(path)
  expect(await counts(db), "nothing written, nothing audited").toEqual(before)
}

/**
 * The live `experiments` row a restore must name (Task 10): its versions and, per path, the value at
 * `from` as `before` and at `applied` as `after`, as `startExperiment` writes them. Any field can be
 * overridden to make the row the one thing that differs from the call.
 */
async function liveExperiment(
  db: Db,
  o: {
    from: number
    applied: number
    paths: string[]
    id?: string
    status?: ExperimentStatus
    baseVersion?: number
    appliedVersion?: number
    changes?: Change[]
  },
) {
  const changes =
    o.changes ??
    (await Promise.all(
      o.paths.map(async (path) => ({
        path,
        before: (await policyValueAt(db, o.from, path)) ?? null,
        after: (await policyValueAt(db, o.applied, path)) ?? null,
      })),
    ))
  await db.insert(experiments).values({
    id: o.id ?? "exp-1",
    title: "A trial",
    hypothesis: "A hypothesis",
    status: o.status ?? "running",
    scopeClass: null,
    changes,
    primaryMetric: "changeFailRate",
    primaryDirection: "lower",
    guardrails: [{ id: "changeFailRate", limit: 10 }],
    windowKind: "items",
    windowN: 15,
    autoKeep: true,
    widening: false,
    baseVersion: o.baseVersion ?? o.from,
    appliedVersion: o.appliedVersion ?? o.applied,
    baseline: {},
    startedBy: "founder-1",
    startedAt: T0,
    createdAt: T0,
  })
}

const perDay = (p: PolicyConfig, n: number) => void (p.attempts.perDay = n)
const perItem = (p: PolicyConfig, n: number) => void (p.attempts.perItem = n)

describe("the system form: narrow", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
    await founder(test.db, (p) => (p.autonomy.sentry = "open_pr")) // v1: the founder's own base
  })
  afterAll(() => test.close())

  it("a system narrow (attempts.perDay 40 to 20, before 40) is accepted: created_by 'system:tuning', one policy_saved row with actor_type system, actor_id system:tuning, detail.system narrow", async () => {
    const before = await counts(test.db)
    const saved = await savePolicy(
      test.db,
      narrowInput([{ path: "attempts.perDay", before: 40, after: 20 }], { now: at(500) }),
    )
    expect(saved).toEqual({
      version: 2,
      changes: [{ path: "attempts.perDay", before: 40, after: 20 }],
    })
    const [row] = await test.db
      .select()
      .from(autonomyPolicies)
      .where(eq(autonomyPolicies.version, 2))
    expect(row).toMatchObject({ createdBy: "system:tuning", note: "narrowing", createdAt: at(500) })
    const [audit] = await test.db.select().from(policyAudit).orderBy(desc(policyAudit.seq)).limit(1)
    expect(audit).toMatchObject({
      kind: "policy_saved",
      actorType: "system",
      actorId: "system:tuning",
      message: "narrowing",
      policyVersion: 2,
      detail: { system: "narrow", paths: ["attempts.perDay"] },
    })
    expect(audit?.detail).not.toHaveProperty("experimentId")
    expect((await counts(test.db)).audit).toBe(before.audit + 1)
    // only that leaf moved, and the change log shows the system as who
    const log = await listPolicyChanges(test.db, { limit: 1 })
    expect(log.changes[0]).toMatchObject({ version: 2, by: "system:tuning" })
    const read = await readPolicy(test.db)
    expect(read.policy).toEqual({
      ...structuredClone(DEFAULT_POLICY),
      autonomy: { ...DEFAULT_POLICY.autonomy, sentry: "open_pr" },
      attempts: { ...DEFAULT_POLICY.attempts, perDay: 20 },
    })
    expect(read.updatedBy).toBe("system:tuning")
  })

  it("a narrow of a level (autonomy.sentry open_pr to observe) and of three paths at once is accepted", async () => {
    await founder(test.db, (p) => {
      p.autonomy.github_issue = "open_pr"
      p.headroomReservePercent = 5
    })
    const read = await readPolicy(test.db)
    const saved = await savePolicy(
      test.db,
      narrowInput([
        { path: "autonomy.sentry", before: "open_pr", after: "observe" },
        { path: "autonomy.github_issue", before: "open_pr", after: "observe" },
        { path: "headroomReservePercent", before: 5, after: 30 },
      ]),
    )
    expect(saved.version).toBe(read.version + 1)
    expect(saved.changes.map((c) => c.path)).toEqual([
      "autonomy.github_issue",
      "autonomy.sentry",
      "headroomReservePercent",
    ])
  })

  // Each row isolates one check. The widening is inside every bound and under the ceiling, the stale
  // before is a narrowing, the non-candidate narrows by classifyChange: only the named check refuses.
  const refusals: [string, Change[], RegExp][] = [
    [
      "a widening (attempts.perDay 20 to 60) is not narrower: only classifyChange refuses it",
      [{ path: "attempts.perDay", before: 20, after: 60 }],
      /would not be narrower/,
    ],
    [
      "an equal value (a no-op) is not narrower",
      [{ path: "attempts.perDay", before: 20, after: 20 }],
      /would not be narrower/,
    ],
    [
      "a before that is not the current value (a stale read: it narrows 50 to 30, but the value is 20, so it would widen) is refused",
      [{ path: "attempts.perDay", before: 50, after: 30 }],
      /no longer what the change started from/,
    ],
    [
      "a path that is not a candidate is refused although classifyChange says it narrows (notifications digest to push)",
      [{ path: "notifications.everything_else", before: "digest", after: "push" }],
      /not a setting the system may change/,
    ],
    [
      "autonomy.manual (a class without a ladder) is not a candidate",
      [{ path: "autonomy.manual", before: "observe", after: "observe" }],
      /not a setting the system may change/,
    ],
    [
      "a guardrail limit is not a candidate",
      [{ path: "guardrails.changeFailRate.limit", before: 10, after: 5 }],
      /not a setting the system may change/,
    ],
    [
      "tiers, flags, sandbox tools and unknown paths are not candidates",
      [{ path: "tiers.tier1.paths", before: [], after: ["a"] }],
      /not a setting the system may change/,
    ],
    ["no change at all", [], /names 1 to 3 paths/],
    [
      "four paths at once",
      [
        { path: "attempts.perDay", before: 20, after: 10 },
        { path: "attempts.perItem", before: 3, after: 2 },
        { path: "attempts.turnLimit", before: 60, after: 50 },
        { path: "attempts.timeoutMinutes", before: 20, after: 10 },
      ],
      /names 1 to 3 paths/,
    ],
    [
      "the same path twice",
      [
        { path: "attempts.perDay", before: 20, after: 10 },
        { path: "attempts.perDay", before: 20, after: 5 },
      ],
      /named twice/,
    ],
  ]
  it.each(refusals)("%s", async (_name, changes, message) => {
    await expectRefused(test.db, narrowInput(changes), message)
  })

  it("a narrow that classifyChange accepts but validatePolicy refuses (perDay 20 to 0, below its bound) is refused with validatePolicy's own violation and writes nothing", async () => {
    const before = await counts(test.db)
    const e = await caught(
      savePolicy(test.db, narrowInput([{ path: "attempts.perDay", before: 20, after: 0 }])),
    )
    expect(e).toBeInstanceOf(PolicyRefused)
    expect((e as PolicyRefused).violations.map((v) => [v.path, v.rule])).toEqual([
      ["attempts.perDay", "budget_out_of_range"],
    ])
    expect(await counts(test.db)).toEqual(before)
  })

  it("a narrow over a stored policy that does not read is refused: a founder repairs it", async () => {
    const broken = await createHqTestDb()
    try {
      await broken.db.insert(autonomyPolicies).values({
        version: 1,
        config: { nonsense: true } as unknown as PolicyConfig,
        createdAt: T0,
        createdBy: "founder-1",
        note: null,
      })
      await expectRefused(
        broken.db,
        narrowInput([{ path: "attempts.perDay", before: 40, after: 20 }]),
        /does not read/,
      )
    } finally {
      await broken.close()
    }
  })
})

describe("the system form: the form itself is checked at run time", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
    await founder(test.db, (p) => (p.autonomy.sentry = "open_pr"))
  })
  afterAll(() => test.close())
  const ok: Change[] = [{ path: "attempts.perDay", before: 40, after: 20 }]
  const cast = (x: unknown) => x as SystemSave

  it("an actor that is not system:tuning, a missing note, a bad clock and an unknown kind are refused", async () => {
    await expectRefused(
      test.db,
      cast({ ...narrowInput(ok), actor: { type: "system", id: "system:other" } }),
      /system:tuning and nobody else/,
    )
    await expectRefused(
      test.db,
      cast({ ...narrowInput(ok), actor: { type: "founder", id: "system:tuning" } }),
      /system:tuning and nobody else/,
    )
    await expectRefused(
      test.db,
      cast({ ...narrowInput(ok), actor: { ...SYSTEM, extra: 1 } }),
      /system:tuning and nobody else/,
    )
    await expectRefused(test.db, cast({ ...narrowInput(ok), note: "" }), /carries a note/)
    await expectRefused(
      test.db,
      cast({ ...narrowInput(ok), note: "x".repeat(501) }),
      /carries a note/,
    )
    await expectRefused(test.db, cast({ ...narrowInput(ok), now: "now" }), /carries the time/)
    await expectRefused(
      test.db,
      cast({ ...narrowInput(ok), system: { kind: "widen", changes: ok } }),
      /a narrow or a restore/,
    )
    await expectRefused(
      test.db,
      cast({ ...narrowInput(ok), system: null }),
      /a narrow or a restore/,
    )
  })

  it("a system save carries no founderId, baseVersion, policy or replaceUnreadable: handing in a config is refused, never read", async () => {
    const wide = {
      ...structuredClone(DEFAULT_POLICY),
      attempts: { ...DEFAULT_POLICY.attempts, perDay: 200 },
    }
    for (const extra of [
      { policy: wide },
      { founderId: "founder-1" },
      { baseVersion: 1 },
      { replaceUnreadable: 1 },
    ]) {
      await expectRefused(
        test.db,
        cast({ ...narrowInput(ok), ...extra }),
        /builds the policy itself/,
      )
    }
  })

  it("a founder input that carries an actor or a system key never reaches the founder path or its audit: it is refused as a system form, with no policy_refused row", async () => {
    const current = await readPolicy(test.db)
    const founderBody = {
      baseVersion: current.version,
      policy: {
        ...structuredClone(current.policy),
        attempts: { ...current.policy.attempts, perDay: 200 },
      },
      founderId: "founder-1",
      decisions: FOUNDER_DECISIONS,
      now: T0,
    }
    const before = await counts(test.db)
    for (const extra of [
      { actor: SYSTEM },
      { system: { kind: "narrow", changes: [] } },
      { actor: SYSTEM, system: { kind: "narrow", changes: ok } },
      { actor: null },
    ]) {
      const e = await caught(savePolicy(test.db, cast({ ...founderBody, ...extra })))
      expect(e, JSON.stringify(extra)).toBeInstanceOf(PolicyRefused)
    }
    expect(await counts(test.db)).toEqual(before)
    expect((await readPolicy(test.db)).policy.attempts.perDay).toBe(current.policy.attempts.perDay)
  })

  it("with a tx, a refused system save throws before any write and the transaction stays usable: a later valid save in it commits", async () => {
    const before = await counts(test.db)
    const saved = await test.db.transaction(async (tx) => {
      const e = await caught(
        savePolicy(
          test.db,
          narrowInput([{ path: "attempts.perDay", before: 40, after: 90 }], { tx }),
        ),
      )
      expect(e).toBeInstanceOf(PolicyRefused)
      expect(await counts(tx)).toEqual(before)
      return savePolicy(test.db, narrowInput(ok, { tx }))
    })
    expect(saved.version).toBe((await readPolicy(test.db)).version)
    expect((await counts(test.db)).versions).toBe(before.versions + 1)
  })

  it("a system save with a tx that the caller rolls back leaves no version and no audit row", async () => {
    const before = await counts(test.db)
    const rolled = await caught(
      test.db.transaction(async (tx) => {
        await savePolicy(
          test.db,
          narrowInput([{ path: "attempts.timeoutMinutes", before: 20, after: 10 }], { tx }),
        )
        throw new Error("the caller's own failure")
      }),
    )
    expect((rolled as Error).message).toBe("the caller's own failure")
    expect(await counts(test.db)).toEqual(before)
  })
})

describe("the system form: restore", () => {
  /** v1 the founder's base (perItem 2), v2 a founder's trial (perDay 40 -> 20, the applied version). */
  async function trial() {
    const test = await createHqTestDb()
    await founder(test.db, (p) => perItem(p, 2), { by: "founder-1" })
    await founder(test.db, (p) => perDay(p, 20), { by: "founder-2" })
    return test
  }
  it("a restore (fromVersion 1, appliedVersion 2, by a founder) of attempts.perDay is accepted when no later version has the path: created_by 'system:tuning', detail.experimentId set, the new version's diff is exactly that path", async () => {
    const test = await trial()
    try {
      await liveExperiment(test.db, {
        from: 1,
        applied: 2,
        paths: ["attempts.perDay"],
        id: "exp-7",
      })
      const saved = await savePolicy(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"], experimentId: "exp-7" }),
      )
      expect(saved).toEqual({
        version: 3,
        changes: [{ path: "attempts.perDay", before: 20, after: 40 }],
      })
      const [row] = await test.db
        .select()
        .from(autonomyPolicies)
        .where(eq(autonomyPolicies.version, 3))
      expect(row?.createdBy).toBe("system:tuning")
      const [audit] = await test.db
        .select()
        .from(policyAudit)
        .orderBy(desc(policyAudit.seq))
        .limit(1)
      expect(audit).toMatchObject({
        kind: "policy_saved",
        actorType: "system",
        actorId: "system:tuning",
        detail: { system: "restore", experimentId: "exp-7", paths: ["attempts.perDay"] },
      })
      // perItem, which the trial did not touch, is still the founder's 2
      expect((await readPolicy(test.db)).policy.attempts.perItem).toBe(2)
    } finally {
      await test.close()
    }
  })

  it("a first trial on a fresh policy (fromVersion 0 is the defaults) restores to the default value, and two paths restore together", async () => {
    const test = await createHqTestDb()
    try {
      await founder(test.db, (p) => {
        perDay(p, 20)
        perItem(p, 2)
      })
      await liveExperiment(test.db, {
        from: 0,
        applied: 1,
        paths: ["attempts.perDay", "attempts.perItem"],
      })
      const saved = await savePolicy(
        test.db,
        restoreInput({ from: 0, applied: 1, paths: ["attempts.perDay", "attempts.perItem"] }),
      )
      expect(saved.changes).toEqual([
        { path: "attempts.perDay", before: 20, after: 40 },
        { path: "attempts.perItem", before: 2, after: 3 },
      ])
    } finally {
      await test.close()
    }
  })

  it("a restore is refused (PolicyRefused, no version) when a founder changed the path at version 3, or changed it and back (3, 4)", async () => {
    const test = await trial()
    try {
      await liveExperiment(test.db, { from: 1, applied: 2, paths: ["attempts.perDay"] })
      await founder(test.db, (p) => perDay(p, 30), { by: "founder-3" }) // v3
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
        /changed again in version 3/,
        "attempts.perDay",
      )
      // changed back to exactly what the trial set: the current value equals the applied one, so
      // ONLY the version history refuses this
      await founder(test.db, (p) => perDay(p, 20), { by: "founder-3" }) // v4
      expect((await readPolicy(test.db)).policy.attempts.perDay).toBe(20)
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
        /changed again in version 3/,
      )
    } finally {
      await test.close()
    }
  })

  // Phase 5 can store a config that is not an object (a string, a number) and a founder repairs it
  // with `replaceUnreadable`. The diff across such a version is one change at the root, so both the
  // corrupt version and the repair after it must count as touching every path.
  async function corruptThenRepair(db: Db, perDayAfterRepair: number, stored: unknown = "garbage") {
    await db.insert(autonomyPolicies).values({
      version: 3,
      config: stored as PolicyConfig,
      createdAt: at(3),
      createdBy: "writer",
    })
    const policy = structuredClone(DEFAULT_POLICY)
    policy.attempts.perItem = 2 // the trial's base, as the founder had it
    policy.attempts.perDay = perDayAfterRepair
    return savePolicy(db, {
      baseVersion: 3,
      replaceUnreadable: 3,
      policy,
      founderId: "founder-3",
      decisions: FOUNDER_DECISIONS,
      now: at(4),
    })
  }

  it("a restore is refused when a stored non-object version and a founder's repair came after the trial, even when the repair sets the trial's value again (only the history refuses it)", async () => {
    const test = await trial() // v1 perItem 2, v2 perDay 40 -> 20 (the applied version)
    try {
      await liveExperiment(test.db, { from: 1, applied: 2, paths: ["attempts.perDay"] })
      await corruptThenRepair(test.db, 20) // v3 a stored string, v4 the repair: perDay 20 again
      const read = await readPolicy(test.db)
      expect(read.version).toBe(4)
      expect(read.policy.attempts.perDay).toBe(20) // current equals applied: no value check can see it
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
        /changed again in version 3/,
        "attempts.perDay",
      )
      expect((await readPolicy(test.db)).policy.attempts.perDay).toBe(20)
    } finally {
      await test.close()
    }
  })

  it("the same sequence with a repair to a different value, and with a stored number, is refused too", async () => {
    const test = await trial()
    try {
      await liveExperiment(test.db, { from: 1, applied: 2, paths: ["attempts.perDay"] })
      await corruptThenRepair(test.db, 30)
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
        /changed again in version 3/,
      )
      expect((await readPolicy(test.db)).policy.attempts.perDay).toBe(30)
    } finally {
      await test.close()
    }
    const other = await trial()
    try {
      await liveExperiment(other.db, { from: 1, applied: 2, paths: ["attempts.perDay"] })
      await corruptThenRepair(other.db, 20, 42)
      await expectRefused(
        other.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
        /changed again in version 3/,
      )
    } finally {
      await other.close()
    }
  })

  it("the old-fromVersion attack: a restore that would widen past a founder's later narrowing is refused and the narrower value stays", async () => {
    const test = await createHqTestDb()
    try {
      await founder(test.db, (p) => perDay(p, 100)) // v1 the founder's base
      await founder(test.db, (p) => perDay(p, 60)) // v2 the trial
      await liveExperiment(test.db, { from: 1, applied: 2, paths: ["attempts.perDay"] })
      await founder(test.db, (p) => perDay(p, 30)) // v3 a founder narrows further
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
        /changed again in version 3/,
      )
      expect((await readPolicy(test.db)).policy.attempts.perDay).toBe(30)
    } finally {
      await test.close()
    }
  })

  // The versions alone cannot tell a trial's version from any other founder save, so a restore that
  // names a founder's own newest save of a candidate path is refused by the live `experiments` row
  // (status, base and applied version, paths, each `after`) and by nothing else. Task 10's row-check
  // mutant must make this test fail, and so must the history-check mutant (its last case).
  it("a restore naming a founder's own Runner save that no experiment made is refused: a founder narrows attempts.perDay 60 to 40 as version 9, then restore { fromVersion 8, appliedVersion 9, paths attempts.perDay } under an unknown experimentId, under a live experiment on another path and under a live experiment whose versions are 3 and 4 each throws PolicyRefused and writes no version (the attack)", async () => {
    const test = await createHqTestDb()
    try {
      for (let n = 1; n <= 7; n += 1) await founder(test.db, (p) => perItem(p, n % 2 === 0 ? 3 : 2))
      await founder(test.db, (p) => perDay(p, 60)) // v8 the founder's own save
      await founder(test.db, (p) => perDay(p, 40)) // v9 the founder narrows 60 to 40
      expect((await readPolicy(test.db)).version).toBe(9)
      const attack = (experimentId: string) =>
        restoreInput({ from: 8, applied: 9, paths: ["attempts.perDay"], experimentId })
      const stands = async () => {
        const now = await readPolicy(test.db)
        expect([now.version, now.policy.attempts.perDay]).toEqual([9, 40])
      }

      // an experiment that does not exist
      await expectRefused(test.db, attack("exp-unknown"), /no experiment has that id/i)
      await stands()
      // a live experiment, but on another path (its versions even line up)
      await liveExperiment(test.db, {
        from: 8,
        applied: 9,
        paths: ["attempts.perItem"],
        id: "exp-other-path",
      })
      await expectRefused(test.db, attack("exp-other-path"), /not one of the experiment's paths/)
      await stands()
      // a live experiment on the path, but a different pair of versions
      await liveExperiment(test.db, {
        from: 8,
        applied: 9,
        paths: ["attempts.perDay"],
        id: "exp-old-versions",
        baseVersion: 3,
        appliedVersion: 4,
      })
      await expectRefused(test.db, attack("exp-old-versions"), /not the ones named/)
      await stands()

      // the history alone: a real trial widened the path at version 8 and a founder narrowed it at 9
      // and widened it again at 10, so the current value is the trial's own again
      await liveExperiment(test.db, {
        from: 7,
        applied: 8,
        paths: ["attempts.perDay"],
        id: "exp-real",
      })
      await founder(test.db, (p) => perDay(p, 60)) // v10
      const read = await readPolicy(test.db)
      expect(read.policy.attempts.perDay).toBe(60) // equals what the trial set
      await expectRefused(
        test.db,
        restoreInput({ from: 7, applied: 8, paths: ["attempts.perDay"], experimentId: "exp-real" }),
        /changed again in version 9/,
      )
      expect((await readPolicy(test.db)).version).toBe(10)
    } finally {
      await test.close()
    }
  })

  it("a restore whose experiment row is terminal (kept, reverted, superseded), whose base_version or applied_version differs from the call, whose changes lack the path, or whose stored after or before differs is refused, and the row startExperiment made with the matching versions is accepted", async () => {
    const test = await createHqTestDb()
    try {
      await founder(test.db, (p) => perItem(p, 2)) // v1
      const { experimentId, policyVersion } = await startExperiment(test.db, {
        founderId: "founder-1",
        draft: {
          title: "A trial",
          hypothesis: "A hypothesis",
          changes: [{ path: "attempts.perDay", after: 20 }],
          primaryMetric: "changeFailRate",
          guardrails: [{ id: "changeFailRate" }],
          window: { kind: "items", n: 15 },
        },
        now: at(10),
        decisions: FOUNDER_DECISIONS,
        enforcement: buildEnforcement(false),
      })
      expect(policyVersion).toBe(2)
      const call = () =>
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"], experimentId })
      const [original] = await test.db.select().from(experiments)
      if (!original) throw new Error("no experiment row")
      const patch = (set: Partial<typeof experiments.$inferInsert>) =>
        test.db.update(experiments).set(set).where(eq(experiments.id, experimentId))
      const restoreRow = () =>
        patch({
          status: original.status,
          baseVersion: original.baseVersion,
          appliedVersion: original.appliedVersion,
          changes: original.changes,
        })

      for (const status of ["kept", "reverted", "superseded"] as const) {
        await patch({ status })
        await expectRefused(test.db, call(), /only a live one/)
        await restoreRow()
      }
      await patch({ baseVersion: 0 })
      await expectRefused(test.db, call(), /not the ones named/)
      await restoreRow()
      await patch({ appliedVersion: 3 })
      await expectRefused(test.db, call(), /not the ones named/)
      await restoreRow()
      await patch({ changes: [{ path: "attempts.perItem", before: 3, after: 2 }] })
      await expectRefused(test.db, call(), /not one of the experiment's paths/)
      await restoreRow()
      await patch({ changes: [{ path: "attempts.perDay", before: 40, after: 25 }] })
      await expectRefused(test.db, call(), /stored after differs/)
      await restoreRow()
      await patch({ changes: [{ path: "attempts.perDay", before: 30, after: 20 }] })
      await expectRefused(test.db, call(), /stored before differs/)
      await restoreRow()

      // every live status is restorable: a restore with the row patched to each is ACCEPTED (and its
      // transaction rolled back, so the next status meets the same policy), so a check narrowed to
      // "running" or to "running or awaiting" would refuse one of them and fail here
      const ROLLBACK = new Error("roll the accepted restore back")
      for (const status of ["running", "awaiting_founder", "revert_failed"] as const) {
        await patch({ status })
        let accepted: { version: number; changes: unknown } | null = null
        await expect(
          test.db.transaction(async (tx) => {
            accepted = await savePolicy(test.db, { ...call(), tx })
            throw ROLLBACK
          }),
        ).rejects.toBe(ROLLBACK)
        expect(accepted, status).toMatchObject({
          version: 3,
          changes: [{ path: "attempts.perDay", before: 20, after: 40 }],
        })
        expect((await readPolicy(test.db)).version, status).toBe(2) // nothing was left behind
        await restoreRow()
      }
      // and the row the real start made, as it stands, is accepted for good
      const saved = await savePolicy(test.db, call())
      expect(saved.changes).toEqual([{ path: "attempts.perDay", before: 20, after: 40 }])
    } finally {
      await test.close()
    }
  })

  it("a founder's later edit of the path makes the restore refuse, and a founder's edit of ANOTHER path does not", async () => {
    const test = await trial()
    try {
      await liveExperiment(test.db, { from: 1, applied: 2, paths: ["attempts.perDay"] })
      await founder(test.db, (p) => perItem(p, 4), { by: "founder-3" }) // v3: another path
      const saved = await savePolicy(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"] }),
      )
      expect(saved.changes).toEqual([{ path: "attempts.perDay", before: 20, after: 40 }])
      expect((await readPolicy(test.db)).policy.attempts.perItem).toBe(4)
    } finally {
      await test.close()
    }
  })

  it("a restore is refused when appliedVersion is not fromVersion + 1, or was made by the system, or the path did not differ between the two versions", async () => {
    const test = await trial()
    try {
      await expectRefused(
        test.db,
        restoreInput({ from: 0, applied: 2, paths: ["attempts.perDay"] }),
        /one after fromVersion/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 2, applied: 2, paths: ["attempts.perDay"] }),
        /one after fromVersion/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 1, paths: ["attempts.perDay"] }),
        /one after fromVersion/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 1.5, applied: 2.5, paths: ["attempts.perDay"] }),
        /one after fromVersion/,
      )
      // v1 -> v2 did not touch perItem (v1 set it): nothing to restore at version 2
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perItem"] }),
        /did not change in the applied version/,
      )
      // v3 is the system's (a demotion): it cannot be the applied version of a trial
      await savePolicy(test.db, narrowInput([{ path: "attempts.perDay", before: 20, after: 10 }]))
      await expectRefused(
        test.db,
        restoreInput({ from: 2, applied: 3, paths: ["attempts.perDay"] }),
        /not made by a founder/,
      )
      // versions that do not exist
      await expectRefused(
        test.db,
        restoreInput({ from: 8, applied: 9, paths: ["attempts.perDay"] }),
        /not both stored/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 3, applied: 4, paths: ["attempts.perDay"] }),
        /not both stored/,
      )
    } finally {
      await test.close()
    }
  })

  it("a restore names 1 to 3 candidate paths, each once, and an experiment", async () => {
    const test = await trial()
    try {
      const one = ["attempts.perDay"]
      await expectRefused(test.db, restoreInput({ from: 1, applied: 2, paths: [] }), /1 to 3 paths/)
      await expectRefused(
        test.db,
        restoreInput({
          from: 1,
          applied: 2,
          paths: [
            "attempts.perDay",
            "attempts.perItem",
            "attempts.turnLimit",
            "attempts.timeoutMinutes",
          ],
        }),
        /1 to 3 paths/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: [...one, ...one] }),
        /named twice/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["notifications.everything_else"] }),
        /not a setting the system may change/,
      )
      await expectRefused(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["attempts.perDay"], experimentId: "" }),
        /names the experiment/,
      )
    } finally {
      await test.close()
    }
  })

  it("a restore above a ceiling lowered since is refused with validatePolicy's violations and writes no version", async () => {
    const test = await createHqTestDb()
    try {
      await founder(test.db, (p) => (p.autonomy.sentry = "open_pr")) // v1 base: sentry at the ceiling
      await founder(test.db, (p) => (p.autonomy.sentry = "observe")) // v2 the trial narrowed it
      await liveExperiment(test.db, { from: 1, applied: 2, paths: ["autonomy.sentry"] })
      const lowered: FounderDecisions = {
        ...structuredClone(FOUNDER_DECISIONS),
        levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, sentry: "observe" },
      }
      const before = await counts(test.db)
      const e = await caught(
        savePolicy(
          test.db,
          restoreInput({ from: 1, applied: 2, paths: ["autonomy.sentry"] }, { decisions: lowered }),
        ),
      )
      expect(e).toBeInstanceOf(PolicyRefused)
      expect((e as PolicyRefused).violations.map((v) => [v.path, v.rule])).toEqual([
        ["autonomy.sentry", "level_above_founder_ceiling"],
      ])
      expect(await counts(test.db)).toEqual(before)
      // the same restore under the shipped ceiling is accepted: only the ceiling refused it
      const saved = await savePolicy(
        test.db,
        restoreInput({ from: 1, applied: 2, paths: ["autonomy.sentry"] }),
      )
      expect(saved.changes).toEqual([
        { path: "autonomy.sentry", before: "observe", after: "open_pr" },
      ])
    } finally {
      await test.close()
    }
  })
})

describe("every system version changes exactly what it names (50 seeded random sequences)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  // A linear congruential generator: no dependency, the same sequences every run.
  const lcg = (seed: number) => {
    let s = seed >>> 0
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return s / 2 ** 32
    }
  }
  const BOUNDS: Record<string, [number, number]> = {
    "attempts.perItem": [1, 10],
    "attempts.perDay": [1, 200],
    "attempts.turnLimit": [1, 200],
    "attempts.timeoutMinutes": [1, 120],
    headroomReservePercent: [0, 90],
    "autoMerge.maxDiffLines": [1, 400],
  }
  const LEVELS_UNDER_CEILING = ["observe", "open_pr"]

  const valueAt = (p: PolicyConfig, path: string): unknown =>
    path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], p)
  const setValue = (p: PolicyConfig, path: string, value: unknown) => {
    const keys = path.split(".")
    const last = keys.pop() as string
    ;(
      keys.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], p) as Record<
        string,
        unknown
      >
    )[last] = value
  }

  it("a narrow changes exactly its paths and only narrows; a restore changes exactly its paths to their value at fromVersion; a refusal writes nothing", async () => {
    const stats = { narrow: 0, restore: 0, refused: 0, founder: 0 }
    for (let sequence = 1; sequence <= 50; sequence += 1) {
      const rnd = lcg(sequence * 7919)
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T
      const randomValue = (path: string): unknown => {
        const bounds = BOUNDS[path]
        return bounds
          ? bounds[0] + Math.floor(rnd() * (bounds[1] - bounds[0] + 1))
          : pick(LEVELS_UNDER_CEILING)
      }
      for (let step = 0; step < 6; step += 1) {
        const current = await readPolicy(test.db)
        const roll = rnd()
        const before = await counts(test.db)
        if (roll < 0.35) {
          // a founder save of one or two candidate paths (it may widen: it is a founder's)
          const paths = [pick(SYSTEM_SAVE_PATHS), pick(SYSTEM_SAVE_PATHS)]
          const policy = structuredClone(current.policy)
          for (const path of paths) setValue(policy, path, randomValue(path))
          const e = await caught(
            savePolicy(test.db, {
              baseVersion: current.version,
              policy,
              founderId: `founder-${1 + Math.floor(rnd() * 2)}`,
              decisions: FOUNDER_DECISIONS,
              now: at(sequence * 100 + step),
            }),
          )
          if (e === null) stats.founder += 1
          continue
        }
        if (roll < 0.7) {
          const paths = [...new Set([pick(SYSTEM_SAVE_PATHS), pick(SYSTEM_SAVE_PATHS)])]
          const changes: Change[] = paths.map((path) => ({
            path,
            before: rnd() < 0.9 ? valueAt(current.policy, path) : randomValue(path),
            after: randomValue(path),
          }))
          const e = await caught(savePolicy(test.db, narrowInput(changes, { now: at(sequence) })))
          if (e === null) {
            stats.narrow += 1
            const log = (await listPolicyChanges(test.db, { limit: 1 })).changes[0]
            expect(log?.by).toBe("system:tuning")
            expect(log?.changes.map((c) => c.path).sort()).toEqual(paths.sort())
            for (const c of log?.changes ?? []) expect(classifyChange(c), c.path).toBe("narrows")
          } else {
            expect(e, JSON.stringify(changes)).toBeInstanceOf(PolicyRefused)
            stats.refused += 1
            expect(await counts(test.db)).toEqual(before)
          }
          continue
        }
        // a restore: half the time of the newest version's own paths (so it can succeed)
        const newest = (await listPolicyChanges(test.db, { limit: 1 })).changes[0]
        const candidates = (newest?.changes ?? [])
          .map((c) => c.path)
          .filter((p) => SYSTEM_SAVE_PATHS.includes(p))
        const applied =
          rnd() < 0.8 && newest ? newest.version : 1 + Math.floor(rnd() * current.version)
        const paths =
          rnd() < 0.5 && candidates.length > 0 ? candidates.slice(0, 3) : [pick(SYSTEM_SAVE_PATHS)]
        // the live row of the trial this restore says it ends, as startExperiment would have made it
        const experimentId = `exp-${sequence}-${step}`
        await liveExperiment(test.db, { from: applied - 1, applied, paths, id: experimentId })
        const e = await caught(
          savePolicy(
            test.db,
            restoreInput(
              { from: applied - 1, applied, paths, experimentId },
              { now: at(sequence) },
            ),
          ),
        )
        if (e === null) {
          stats.restore += 1
          const log = (await listPolicyChanges(test.db, { limit: 1 })).changes[0]
          expect(log?.by).toBe("system:tuning")
          expect(log?.changes.map((c) => c.path).sort()).toEqual([...paths].sort())
          for (const c of log?.changes ?? []) {
            expect(c.after, c.path).toEqual(await policyValueAt(test.db, applied - 1, c.path))
          }
        } else {
          expect(e).toBeInstanceOf(PolicyRefused)
          stats.refused += 1
          expect(await counts(test.db)).toEqual(before)
        }
      }
    }
    // the property would pass vacuously if nothing were ever accepted or refused
    expect(stats.narrow).toBeGreaterThan(10)
    expect(stats.restore).toBeGreaterThan(10)
    expect(stats.refused).toBeGreaterThan(30)
    expect(stats.founder).toBeGreaterThan(30)
    // and the stored history agrees: every system version holds 1 to 3 candidate paths
    const log = await listPolicyChanges(test.db, { limit: 50 })
    for (const row of log.changes.filter((c) => c.by === "system:tuning")) {
      expect(row.changes.length).toBeGreaterThanOrEqual(1)
      expect(row.changes.length).toBeLessThanOrEqual(3)
      for (const c of row.changes) expect(SYSTEM_SAVE_PATHS).toContain(c.path)
    }
  }, 600_000)
})

describe("through the operations", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let cred: { cookie: string }
  let founderId: string
  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    const person = await hq.signUp("founder@example.com")
    cred = { cookie: person.cookie }
    founderId = person.userId
  })
  afterAll(() => hq.close())
  const current = async () => {
    const body = (await hq.call(cred, "GET", "/v1/autonomy/policy")).body as unknown as {
      version: number
      policy: PolicyConfig
    }
    return body
  }

  it("update_autonomy_policy given an actor or system key in its input never produces a system save: created_by is the founder's id", async () => {
    const { version, policy } = await current()
    const next = structuredClone(policy)
    next.attempts.perDay = 33
    const res = await hq.call(cred, "POST", "/v1/autonomy/policy", {
      baseVersion: version,
      policy: next,
      actor: { type: "system", id: "system:tuning" },
      system: {
        kind: "restore",
        experimentId: "exp-1",
        fromVersion: 0,
        appliedVersion: 1,
        paths: ["attempts.perDay"],
      },
    })
    expect(res.status).toBe(200)
    const [row] = await hq.db
      .select()
      .from(autonomyPolicies)
      .orderBy(desc(autonomyPolicies.version))
      .limit(1)
    expect(row?.version).toBe(version + 1)
    expect(row?.createdBy).toBe(founderId)
    const [audit] = await hq.db
      .select()
      .from(policyAudit)
      .where(eq(policyAudit.kind, "policy_saved"))
      .orderBy(desc(policyAudit.seq))
      .limit(1)
    expect(audit).toMatchObject({ actorType: "founder", detail: { paths: ["attempts.perDay"] } })
    expect(audit?.detail).not.toHaveProperty("system")
  })

  it("an input body without guardrails is invalid_shape: update_autonomy_policy is BAD_REQUEST, validate_autonomy_policy answers 200 with the violation, and the stored limits are unchanged", async () => {
    // tighten a limit first, so a reset to the default (10) would show
    const first = await current()
    const tight = structuredClone(first.policy)
    tight.guardrails.changeFailRate.limit = 5
    const saved = await hq.call(cred, "POST", "/v1/autonomy/policy", {
      baseVersion: first.version,
      policy: tight,
    })
    expect(saved.status).toBe(200)
    const { version, policy } = await current()
    expect(policy.guardrails.changeFailRate.limit).toBe(5)

    const { guardrails: _g, ...old } = { ...policy, attempts: { ...policy.attempts, perDay: 31 } }
    const update = await hq.call(cred, "POST", "/v1/autonomy/policy", {
      baseVersion: version,
      policy: old,
    })
    expect(update.status).toBe(400)
    expect(update.body.error.message).toMatch(/^Policy refused: guardrails: /)

    const validate = await hq.call(cred, "POST", "/v1/autonomy/policy/validation", { policy: old })
    expect(validate.status).toBe(200)
    expect(validate.body).toMatchObject({
      ok: false,
      violations: [{ path: "guardrails", rule: "invalid_shape" }],
    })

    const after = await current()
    expect(after.version).toBe(version)
    expect(after.policy.guardrails.changeFailRate.limit).toBe(5)
  })

  it("the web fake refuses a body without guardrails exactly as hq does: the same status, message and hint for update and validate", async () => {
    const fixture = autonomyPolicyFixture()
    const { guardrails: _g, ...old } = fixture.policy
    const fake = createFakeHq()
    const BASE = "http://localhost:3100"
    const post = (path: string, body: unknown) =>
      fake.fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify(body),
      })
    const real = await current()
    const realUpdate = await hq.call(cred, "POST", "/v1/autonomy/policy", {
      baseVersion: real.version,
      policy: old,
    })
    const fakeUpdate = await post("/v1/autonomy/policy", { baseVersion: 0, policy: old })
    const fakeUpdateBody = (await fakeUpdate.json()) as {
      error: { message: string; hint?: string; code: string }
    }
    expect(realUpdate.status).toBe(400)
    expect(fakeUpdate.status).toBe(realUpdate.status)
    expect(fakeUpdateBody.error.message).toBe(realUpdate.body.error.message)
    expect(fakeUpdateBody.error.message).toMatch(/^Policy refused: guardrails: /)
    expect(fakeUpdateBody.error.hint).toBe((realUpdate.body.error as { hint?: string }).hint)
    expect(fakeUpdateBody.error.code).toBe(realUpdate.body.error.code)

    const realValidate = await hq.call(cred, "POST", "/v1/autonomy/policy/validation", {
      policy: old,
    })
    const fakeValidate = await post("/v1/autonomy/policy/validation", { policy: old })
    expect(fakeValidate.status).toBe(realValidate.status)
    expect(await fakeValidate.json()).toEqual(realValidate.body)
  })
})

describe("only the sweep builds a system save", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const web = fileURLToPath(new URL("../../web/src", import.meta.url))
  // a quoted system actor id, or a system form's kind: backticked prose does not match
  const BUILDS_SYSTEM_SAVE = /["']system:tuning["']|\bkind:\s*["'](?:narrow|restore)["']/
  const ALLOWED = new Set([
    "data/policy.ts", // the form itself
    "data/policy.types.ts", // its type-level checks
    "data/experiment-sweep.ts", // Task 10: the only caller
  ])

  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full, out)
      else if (/\.(ts|tsx)$/.test(name)) out.push(full)
    }
    return out
  }

  it("data/experiment-sweep.ts is the only other file that names the system actor or builds a narrow or restore", () => {
    // the pattern itself is live: it matches what a builder would write
    expect(BUILDS_SYSTEM_SAVE.test(`actor: { type: "system", id: "system:tuning" }`)).toBe(true)
    expect(BUILDS_SYSTEM_SAVE.test(`system: { kind: "restore", experimentId }`)).toBe(true)
    expect(BUILDS_SYSTEM_SAVE.test("a note about `system:tuning` in prose")).toBe(false)

    const files = [...walk(root), ...walk(web)].filter(
      (f) => !/\.test\.(ts|tsx)$/.test(f) && !f.endsWith(".test.helpers.ts"),
    )
    // the scan reads the tree: a path change that emptied it must not pass
    expect(files.length).toBeGreaterThan(100)
    expect(files.some((f) => f.endsWith("data/policy.ts"))).toBe(true)
    // the scan sees the one file it allows: were the sweep's file renamed or moved, this fails
    // instead of the allowed set quietly naming nothing
    expect(
      BUILDS_SYSTEM_SAVE.test(readFileSync(join(root, "data/experiment-sweep.ts"), "utf8")),
    ).toBe(true)
    const offenders = files
      .filter((f) => BUILDS_SYSTEM_SAVE.test(readFileSync(f, "utf8")))
      .map((f) => f.replace(`${root}`, "").replace(/^\/?/, ""))
      .filter((f) => !ALLOWED.has(f) && !f.startsWith("../web/"))
    expect(offenders).toEqual([])
    const webOffenders = files.filter(
      (f) => f.startsWith(web) && BUILDS_SYSTEM_SAVE.test(readFileSync(f, "utf8")),
    )
    expect(webOffenders).toEqual([])
  })
})
