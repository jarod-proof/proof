// The policy store on in-process Postgres (PGlite): versioned saves, the change log, the audit, and
// what reads back. The postgres-only behaviours (two saves of one baseVersion) are in
// policy-race.test.ts. Every database here is its own: the policy tables are append-only, so a test
// cannot clean up after itself.
import { createHash } from "node:crypto"

import { AppError } from "@proof/errors"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  autonomyPolicies,
  policyAudit,
  readinessAttestations,
  readinessResults,
} from "../db/schema"
import { DEFAULT_POLICY } from "../policy/defaults"
import { diffPolicy } from "../policy/diff"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { DEFAULT_GUARDRAILS } from "../policy/guardrails"
import type { FounderDecisions, PolicyConfig } from "../policy/types"
import { validatePolicy } from "../policy/validate"
import { createHqTestDb } from "../testing"
import {
  appendAudit,
  AUDIT_DEDUPE_SECONDS,
  auditPolicyRefusal,
  listAudit,
  readPauseState,
} from "./policy-audit"
import {
  buildEnforcement,
  decisionsHash,
  insertPolicyVersion,
  listPolicyChanges,
  loadUnlocks,
  PolicyRefused,
  PolicyUnreadable,
  readPolicy,
  policyPathHistory,
  policyValueAt,
  savePolicy,
} from "./policy"

const T0 = new Date("2026-11-17T12:00:00Z")
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
const FOUNDER = "founder-1"
// What the founders decided today, pinned in policy/decisions.test.ts, computed there the same way.
const DECIDED_HASH = "b4db50d3991f9454d86de162a8ec78504baad2344f562e64e46bdc03e34a11dc"

/** A decision set that lets every class reach Open PR (the shipped one) and lets a test go lower. */
const decide = (patch: Partial<FounderDecisions> = {}): FounderDecisions => ({
  ...structuredClone(FOUNDER_DECISIONS),
  ...patch,
})

const withLevel = (patch: Partial<PolicyConfig["autonomy"]>): PolicyConfig => ({
  ...structuredClone(DEFAULT_POLICY),
  autonomy: { ...DEFAULT_POLICY.autonomy, ...patch },
})

const save = (
  db: Parameters<typeof savePolicy>[0],
  baseVersion: number,
  policy: unknown,
  extra: { note?: string; decisions?: FounderDecisions; now?: Date; founderId?: string } = {},
) =>
  savePolicy(db, {
    baseVersion,
    policy,
    note: extra.note,
    founderId: extra.founderId ?? FOUNDER,
    decisions: extra.decisions ?? FOUNDER_DECISIONS,
    now: extra.now ?? T0,
  })

const refusedRows = (db: Parameters<typeof savePolicy>[0]) =>
  db.select().from(policyAudit).where(eq(policyAudit.kind, "policy_refused"))
const versions = async (db: Parameters<typeof savePolicy>[0]) =>
  (await db.select().from(autonomyPolicies)).length
const allAudit = (db: Parameters<typeof savePolicy>[0]) => db.select().from(policyAudit)

const caught = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  )

describe("readPolicy and savePolicy", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  it("no stored version reads as DEFAULT_POLICY at version 0, as a copy a caller may change", async () => {
    const read = await readPolicy(test.db)
    expect(read).toEqual({ version: 0, policy: DEFAULT_POLICY, updatedAt: null, updatedBy: null })
    expect(read.policy).not.toBe(DEFAULT_POLICY)
    expect(Object.isFrozen(read.policy)).toBe(false)
    expect(Object.isFrozen(read.policy.autonomy)).toBe(false)
    read.policy.autonomy.sentry = "open_pr"
    expect(DEFAULT_POLICY.autonomy.sentry).toBe("observe")
    expect((await readPolicy(test.db)).policy.autonomy.sentry).toBe("observe")
  })

  it("a first save is version 1 and a second is 2 with the diff before and after", async () => {
    const first = await save(test.db, 0, withLevel({ sentry: "open_pr" }), { note: "start" })
    expect(first).toEqual({
      version: 1,
      changes: [{ path: "autonomy.sentry", before: "observe", after: "open_pr" }],
    })
    const next = withLevel({ sentry: "open_pr", manual: "open_pr" })
    next.attempts.perDay = 25
    const second = await save(test.db, 1, next, { now: at(60) })
    expect(second.version).toBe(2)
    expect(second.changes).toEqual([
      { path: "attempts.perDay", before: 40, after: 25 },
      { path: "autonomy.manual", before: "observe", after: "open_pr" },
    ])
    const read = await readPolicy(test.db)
    expect(read).toMatchObject({ version: 2, updatedBy: FOUNDER, updatedAt: at(60) })
    expect(read.policy).toEqual(next)
  })

  it("every policy_saved row records who, the version, the changed paths and the pinned decisionsHash", async () => {
    const rows = await test.db
      .select()
      .from(policyAudit)
      .where(eq(policyAudit.kind, "policy_saved"))
      .orderBy(policyAudit.seq)
    expect(rows.map((r) => r.policyVersion)).toEqual([1, 2])
    expect(rows[0]).toMatchObject({ actorType: "founder", actorId: FOUNDER, at: T0 })
    for (const row of rows) expect(row.detail?.decisionsHash).toBe(DECIDED_HASH)
    expect(rows[1]?.detail?.paths).toEqual(["attempts.perDay", "autonomy.manual"])
    // the pinned literal is what the engine's own test computes: keys sorted at every level
    expect(decisionsHash(FOUNDER_DECISIONS)).toBe(DECIDED_HASH)
  })

  it("a stale baseVersion is CONFLICT and writes nothing, whatever the policy says", async () => {
    const before = { versions: await versions(test.db), audit: (await allAudit(test.db)).length }
    for (const policy of [withLevel({ ci_failure: "open_pr" }), { dailyCapUsd: 1 }, "x", null]) {
      const e = await caught(save(test.db, 1, policy))
      expect(e).toBeInstanceOf(AppError)
      expect((e as AppError).code).toBe("CONFLICT")
    }
    expect({ versions: await versions(test.db), audit: (await allAudit(test.db)).length }).toEqual(
      before,
    )
    // a base ahead of the store is stale too
    expect(((await caught(save(test.db, 9, withLevel({})))) as AppError).code).toBe("CONFLICT")
  })

  it("saving the same policy is BAD_REQUEST and writes nothing", async () => {
    const before = { versions: await versions(test.db), audit: (await allAudit(test.db)).length }
    const current = (await readPolicy(test.db)).policy
    const e = await caught(save(test.db, 2, current))
    expect(e).toBeInstanceOf(AppError)
    expect((e as AppError).code).toBe("BAD_REQUEST")
    expect({ versions: await versions(test.db), audit: (await allAudit(test.db)).length }).toEqual(
      before,
    )
  })

  it("a policy above the ceiling is BAD_REQUEST 'Policy refused: autonomy.sentry: ...', with no new version and one policy_refused row", async () => {
    const before = await versions(test.db)
    const refusedBefore = (await refusedRows(test.db)).length
    const e = (await caught(save(test.db, 2, withLevel({ sentry: "auto_merge" })))) as AppError
    expect(e).toBeInstanceOf(AppError)
    expect(e.code).toBe("BAD_REQUEST")
    expect(e.message).toMatch(/^Policy refused: autonomy\.sentry: /)
    expect(e.hint).toContain("autonomy.sentry")
    expect(await versions(test.db)).toBe(before)
    const rows = (await refusedRows(test.db)).slice(refusedBefore)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: "founder",
      actorId: FOUNDER,
      at: T0,
      reason: null,
      policyVersion: 2,
    })
    const detail = rows[0]?.detail as { violations: { path: string; rule: string }[] }
    expect(detail.violations.map((v) => v.path)).toContain("autonomy.sentry")
  })

  it("a root dailyCapUsd, a tiers.tier1.gate, a wrong shape, a string and null are each refused with one policy_refused row and no version", async () => {
    const bodies: unknown[] = [
      { ...structuredClone(DEFAULT_POLICY), dailyCapUsd: 5 },
      (() => {
        const p = structuredClone(DEFAULT_POLICY) as unknown as {
          tiers: { tier1: Record<string, unknown> }
        }
        p.tiers.tier1.gate = "off"
        return p
      })(),
      { autonomy: 7 },
      "auto_merge everything",
      null,
    ]
    for (const body of bodies) {
      const versionsBefore = await versions(test.db)
      const refusedBefore = (await refusedRows(test.db)).length
      const e = (await caught(save(test.db, 2, body))) as AppError
      expect(e.code, JSON.stringify(body)).toBe("BAD_REQUEST")
      expect(e.message, JSON.stringify(body)).toMatch(/^Policy refused: /)
      expect(await versions(test.db)).toBe(versionsBefore)
      expect((await refusedRows(test.db)).length).toBe(refusedBefore + 1)
    }
  })

  it("a refusal stores capped violations, never the raw body: no key name, string or array of the input is kept whole", async () => {
    const body: Record<string, unknown> = { ...structuredClone(DEFAULT_POLICY) }
    for (let i = 0; i < 320; i += 1) body[`${"k".repeat(400)}${i}`] = "SECRET-BODY-TEXT".repeat(100)
    const refusedBefore = (await refusedRows(test.db)).length
    const e = (await caught(save(test.db, 2, body))) as AppError
    expect(e.code).toBe("BAD_REQUEST")
    expect(e.message.length).toBeLessThan(400)
    expect((e.hint ?? "").length).toBeLessThan(20_000)
    const row = (await refusedRows(test.db)).slice(refusedBefore)[0]
    expect(row?.message?.length ?? 0).toBeLessThanOrEqual(300)
    const json = JSON.stringify(row?.detail)
    expect(json).not.toContain("SECRET-BODY-TEXT")
    expect(json.length).toBeLessThan(20_000)
    const detail = row?.detail as {
      violations: { path: string; message: string }[]
      total: number
    }
    expect(detail.violations.length).toBeLessThanOrEqual(20)
    expect(detail.total).toBeGreaterThan(300)
    for (const v of detail.violations) {
      expect(v.path.length).toBeLessThanOrEqual(200)
      expect(v.message.length).toBeLessThanOrEqual(300)
    }
  })

  it("an over-long note is refused and writes nothing", async () => {
    const before = { versions: await versions(test.db), audit: (await allAudit(test.db)).length }
    const e = (await caught(
      save(test.db, 2, withLevel({ posthog: "open_pr" }), { note: "n".repeat(501) }),
    )) as AppError
    expect(e.code).toBe("BAD_REQUEST")
    expect({ versions: await versions(test.db), audit: (await allAudit(test.db)).length }).toEqual(
      before,
    )
  })

  it("stores the VALIDATED policy: an input that changes between the check and the write is not what is stored", async () => {
    const candidate = (flip: () => string) => {
      const p = structuredClone(DEFAULT_POLICY)
      Object.defineProperty(p.autonomy, "readiness_setup", {
        enumerable: true,
        configurable: true,
        get: flip,
      })
      return p
    }
    // how often the engine reads the property: the stand-in turns hostile just after that
    let reads = 0
    validatePolicy(
      candidate(() => {
        reads += 1
        return "open_pr"
      }),
      { decisions: FOUNDER_DECISIONS, unlocks: null },
    )
    expect(reads).toBeGreaterThan(0)
    let n = 0
    const hostile = candidate(() => (++n <= reads ? "open_pr" : "auto_merge"))
    const { version } = await save(test.db, 2, hostile)
    const [row] = await test.db
      .select()
      .from(autonomyPolicies)
      .where(eq(autonomyPolicies.version, version))
    expect(row?.config.autonomy.readiness_setup).toBe("open_pr")
    expect((await readPolicy(test.db)).policy.autonomy.readiness_setup).toBe("open_pr")
    expect(JSON.stringify(row?.config)).not.toContain("auto_merge")
  })

  it("a save made under a lowered ceiling is judged against the decisions passed in", async () => {
    const lower = decide({
      levelCeiling: { ...FOUNDER_DECISIONS.levelCeiling, github_issue: "observe" },
    })
    const current = (await readPolicy(test.db)).policy
    const next = { ...current, autonomy: { ...current.autonomy, github_issue: "open_pr" as const } }
    const e = (await caught(
      save(test.db, (await readPolicy(test.db)).version, next, { decisions: lower }),
    )) as AppError
    expect(e.message).toMatch(/^Policy refused: autonomy\.github_issue: /)
  })

  it("a PolicyRefused thrown from savePolicy({ tx }) and passed to auditPolicyRefusal after the caller's rollback leaves one policy_refused row (not action_refused) and BAD_REQUEST 'Policy refused: ...'", async () => {
    const version = (await readPolicy(test.db)).version
    const refusedBefore = (await refusedRows(test.db)).length
    const actionBefore = (
      await test.db.select().from(policyAudit).where(eq(policyAudit.kind, "action_refused"))
    ).length
    let refused: PolicyRefused | null = null
    try {
      await test.db.transaction(async (tx) => {
        await savePolicy(test.db, {
          baseVersion: version,
          policy: withLevel({ sentry: "auto_merge" }),
          founderId: FOUNDER,
          decisions: FOUNDER_DECISIONS,
          now: T0,
          tx,
        })
      })
    } catch (e) {
      if (e instanceof PolicyRefused) refused = e
      else throw e
    }
    expect(refused).toBeInstanceOf(PolicyRefused)
    expect(refused?.reason).toBeNull()
    expect(refused?.violations.map((v) => v.path)).toContain("autonomy.sentry")
    // the caller's transaction rolled back: nothing of the failed save was written yet
    expect((await refusedRows(test.db)).length).toBe(refusedBefore)
    const e = (await caught(
      auditPolicyRefusal(test.db, refused as PolicyRefused, { type: "founder", id: FOUNDER }),
    )) as AppError
    expect(e.code).toBe("BAD_REQUEST")
    expect(e.message).toMatch(/^Policy refused: autonomy\.sentry: /)
    expect((await refusedRows(test.db)).length).toBe(refusedBefore + 1)
    expect(
      (await test.db.select().from(policyAudit).where(eq(policyAudit.kind, "action_refused")))
        .length,
    ).toBe(actionBefore)
  })

  it("with a tx, a refused founder save (autonomy.sentry auto_merge) throws PolicyRefused before any write, writes no audit row itself, and the transaction stays usable: a later insert in the same tx commits", async () => {
    const version = (await readPolicy(test.db)).version
    const audit = (await allAudit(test.db)).length
    const marker = await test.db.transaction(async (tx) => {
      const refused = await caught(
        savePolicy(test.db, {
          baseVersion: version,
          policy: withLevel({ sentry: "auto_merge" }),
          founderId: FOUNDER,
          decisions: FOUNDER_DECISIONS,
          now: T0,
          tx,
        }),
      )
      expect(refused).toBeInstanceOf(PolicyRefused)
      // nothing was written and the audit was not touched inside the caller's transaction
      expect(await versions(tx)).toBe(version)
      expect((await allAudit(tx)).length).toBe(audit)
      // the transaction is not aborted: this insert and a following valid save both go through
      await tx.insert(policyAudit).values({
        kind: "policy_saved",
        actorType: "founder",
        actorId: FOUNDER,
        message: "marker",
        at: T0,
      })
      const later = withLevel({})
      later.attempts.perDay = 41
      return savePolicy(test.db, {
        baseVersion: version,
        policy: later,
        founderId: FOUNDER,
        decisions: FOUNDER_DECISIONS,
        now: T0,
        tx,
      })
    })
    expect(marker.version).toBe(version + 1)
    expect((await readPolicy(test.db)).version).toBe(version + 1)
    expect((await allAudit(test.db)).filter((r) => r.message === "marker")).toHaveLength(1)
  })

  it("the refusal of savePolicy({ tx }), audited by the caller after its rollback, leaves one policy_refused row with the founder as actor and the same message and hint as the founder form without tx", async () => {
    const db = await createHqTestDb()
    try {
      const body = withLevel({ sentry: "auto_merge" })
      // the founder form without a tx audits its own refusal and throws
      const direct = (await caught(save(db.db, 0, body))) as AppError
      expect(direct.code).toBe("BAD_REQUEST")
      const [directRow] = await refusedRows(db.db)
      expect(await refusedRows(db.db)).toHaveLength(1)
      // the tx form throws PolicyRefused after its rollback; the caller maps it with the helper
      let refused: PolicyRefused | null = null
      try {
        await db.db.transaction((tx) =>
          savePolicy(db.db, {
            baseVersion: 0,
            policy: body,
            founderId: FOUNDER,
            decisions: FOUNDER_DECISIONS,
            now: T0,
            tx,
          }),
        )
      } catch (e) {
        if (e instanceof PolicyRefused) refused = e
        else throw e
      }
      expect(refused).toBeInstanceOf(PolicyRefused)
      expect(await refusedRows(db.db)).toHaveLength(1) // nothing audited by savePolicy itself
      const mapped = (await caught(
        auditPolicyRefusal(db.db, refused as PolicyRefused, {
          type: "founder",
          id: FOUNDER,
        }),
      )) as AppError
      const rows = await refusedRows(db.db)
      expect(rows).toHaveLength(2)
      expect(rows[1]).toMatchObject({
        kind: "policy_refused",
        actorType: "founder",
        actorId: FOUNDER,
      })
      expect(rows[1]?.actorType).toBe(directRow?.actorType)
      expect(mapped.code).toBe("BAD_REQUEST")
      expect(mapped.message).toBe(direct.message)
      expect(mapped.message).toMatch(/^Policy refused: autonomy\.sentry: /)
      expect(mapped.hint).toBe(direct.hint)
      expect(mapped.hint).toBeTruthy()
      expect(await versions(db.db)).toBe(0)
    } finally {
      await db.close()
    }
  })

  it("savePolicy({ tx }) saves inside the caller's transaction and the policy_saved row goes with it", async () => {
    const version = (await readPolicy(test.db)).version
    const rolledBack = await caught(
      test.db.transaction(async (tx) => {
        await savePolicy(test.db, {
          baseVersion: version,
          policy: withLevel({ posthog: "open_pr" }),
          founderId: FOUNDER,
          decisions: FOUNDER_DECISIONS,
          now: T0,
          tx,
        })
        throw new Error("the caller's own failure")
      }),
    )
    expect((rolledBack as Error).message).toBe("the caller's own failure")
    expect((await readPolicy(test.db)).version).toBe(version)
    const saved = await test.db.transaction((tx) =>
      savePolicy(test.db, {
        baseVersion: version,
        policy: withLevel({ posthog: "open_pr" }),
        founderId: FOUNDER,
        decisions: FOUNDER_DECISIONS,
        now: T0,
        tx,
      }),
    )
    expect(saved.version).toBe(version + 1)
  })

  describe("auditPolicyRefusal", () => {
    const refusal = () =>
      new PolicyRefused({
        reason: null,
        violations: [
          { path: "autonomy.sentry", rule: "level_above_founder_ceiling", message: "no" },
        ],
      })

    it("with actor { type: 'system', id: 'system:tuning' } and opts { subject: 'exp-1', now } writes one policy_refused row with those, and throws the founder form's text and hint", async () => {
      const before = (await refusedRows(test.db)).length
      const asFounder = (await caught(
        auditPolicyRefusal(test.db, refusal(), { type: "founder", id: FOUNDER }),
      )) as AppError
      const when = at(3600)
      const asSystem = (await caught(
        auditPolicyRefusal(
          test.db,
          refusal(),
          { type: "system", id: "system:tuning" },
          { subject: "exp-1", now: when },
        ),
      )) as AppError
      expect([asSystem.code, asSystem.message, asSystem.hint]).toEqual([
        asFounder.code,
        asFounder.message,
        asFounder.hint,
      ])
      const rows = (await refusedRows(test.db)).slice(before)
      expect(rows).toHaveLength(2)
      expect(rows[1]).toMatchObject({
        kind: "policy_refused",
        actorType: "system",
        actorId: "system:tuning",
        subject: "exp-1",
        at: when,
      })
      // opts omitted: no subject, the call's clock
      expect(rows[0]?.subject).toBeNull()
      expect(Math.abs((rows[0]?.at.getTime() ?? 0) - Date.now())).toBeLessThan(60_000)
    })

    it("a refusal that is not a violation (policy_unreadable) carries its reason and still throws BAD_REQUEST 'Policy refused: ...'", async () => {
      const before = (await refusedRows(test.db)).length
      const e = (await caught(
        auditPolicyRefusal(
          test.db,
          new PolicyRefused({ reason: "policy_unreadable", violations: [] }),
          { type: "founder", id: FOUNDER },
          { now: T0 },
        ),
      )) as AppError
      expect(e.code).toBe("BAD_REQUEST")
      expect(e.message).toMatch(/^Policy refused: /)
      const row = (await refusedRows(test.db)).slice(before)[0]
      expect(row?.reason).toBe("policy_unreadable")
    })

    it("a policy_refused row is never deduped: the same refusal twice in one second writes twice", async () => {
      const before = (await refusedRows(test.db)).length
      for (let i = 0; i < 2; i += 1) {
        await caught(
          auditPolicyRefusal(test.db, refusal(), { type: "founder", id: FOUNDER }, { now: T0 }),
        )
      }
      expect((await refusedRows(test.db)).length).toBe(before + 2)
    })
  })

  it("the change log lists who, when, note and before/after, newest first, and pages", async () => {
    // versions so far: 1 .. n; add two more with distinct notes
    const base = await readPolicy(test.db)
    await save(
      test.db,
      base.version,
      withLevel({ ...base.policy.autonomy, ci_failure: "open_pr" }),
      {
        note: "ci too",
        founderId: "founder-2",
        now: at(7200),
      },
    )
    const page1 = await listPolicyChanges(test.db, { limit: 2 })
    expect(page1.changes).toHaveLength(2)
    expect(page1.changes[0]).toMatchObject({
      version: base.version + 1,
      at: at(7200),
      by: "founder-2",
      note: "ci too",
      changes: [{ path: "autonomy.ci_failure", before: "observe", after: "open_pr" }],
    })
    expect(page1.changes.map((c) => c.version)).toEqual([base.version + 1, base.version])
    expect(page1.nextCursor).not.toBeNull()
    const page2 = await listPolicyChanges(test.db, { limit: 2, cursor: page1.nextCursor ?? "" })
    expect(page2.changes[0]?.version).toBe(base.version - 1)
    // version 1's before is the defaults
    const all = await listPolicyChanges(test.db, { limit: 50 })
    const first = all.changes.at(-1)
    expect(first).toMatchObject({
      version: 1,
      by: FOUNDER,
      note: "start",
      changes: [{ path: "autonomy.sentry", before: "observe", after: "open_pr" }],
    })
    expect(all.nextCursor).toBeNull()
    const listed = all.changes.map((c) => c.version)
    expect(listed).toEqual(listed.slice().sort((a, b) => b - a))
  })

  it("a bad cursor is BAD_REQUEST", async () => {
    const e = (await caught(listPolicyChanges(test.db, { cursor: "nonsense" }))) as AppError
    expect(e.code).toBe("BAD_REQUEST")
  })
})

describe("guardrails in the stored policy", () => {
  const GUARDRAILS_FREE = (p: PolicyConfig): unknown => {
    const { guardrails: _g, ...rest } = p
    return rest
  }
  const withLimit = (p: PolicyConfig, id: keyof PolicyConfig["guardrails"], limit: number) => ({
    ...p,
    guardrails: { ...p.guardrails, [id]: { ...p.guardrails[id], limit } },
  })

  it("a founder save changing guardrails.changeFailRate.limit 10 to 15 is version +1 with that diff", async () => {
    const test = await createHqTestDb()
    try {
      const saved = await save(test.db, 0, withLimit(DEFAULT_POLICY, "changeFailRate", 15))
      expect(saved).toEqual({
        version: 1,
        changes: [{ path: "guardrails.changeFailRate.limit", before: 10, after: 15 }],
      })
      expect((await readPolicy(test.db)).policy.guardrails.changeFailRate.limit).toBe(15)
    } finally {
      await test.close()
    }
  })

  it("a stored config without guardrails reads as DEFAULT_GUARDRAILS and diffPolicy against the same config with defaults is empty", async () => {
    const test = await createHqTestDb()
    try {
      await test.db.transaction((tx) =>
        insertPolicyVersion(tx, {
          version: 1,
          config: GUARDRAILS_FREE(withLevel({ sentry: "open_pr" })) as PolicyConfig,
          createdAt: T0,
          createdBy: FOUNDER,
          note: null,
        }),
      )
      const read = await readPolicy(test.db)
      expect(read.policy.guardrails).toEqual(DEFAULT_GUARDRAILS)
      expect(read.policy.guardrails).not.toBe(DEFAULT_GUARDRAILS)
      expect(diffPolicy(read.policy, withLevel({ sentry: "open_pr" }))).toEqual([])
      // the change log's version 1 diff shows the level only, never the filled-in guardrails
      const log = await listPolicyChanges(test.db)
      expect(log.changes[0]?.changes).toEqual([
        { path: "autonomy.sentry", before: "observe", after: "open_pr" },
      ])
      // and a save over it starts from those defaults: only what the founder changed is a diff
      const next = await save(test.db, 1, withLimit(read.policy, "reworkRate", 8))
      expect(next.changes).toEqual([{ path: "guardrails.reworkRate.limit", before: 10, after: 8 }])
    } finally {
      await test.close()
    }
  })

  it("a body without guardrails is refused invalid_shape and can never reset a tightened limit: the stored limit stays", async () => {
    const test = await createHqTestDb()
    try {
      await save(test.db, 0, withLimit(DEFAULT_POLICY, "changeFailRate", 5))
      const stored = (await readPolicy(test.db)).policy
      expect(stored.guardrails.changeFailRate.limit).toBe(5)
      // the old client's body: the stored policy minus the key, with a real change in it
      const body = GUARDRAILS_FREE({ ...stored, attempts: { ...stored.attempts, perDay: 30 } })
      const e = (await caught(save(test.db, 1, body))) as AppError
      expect(e.code).toBe("BAD_REQUEST")
      expect(e.message).toMatch(/^Policy refused: guardrails: /)
      const [row] = await refusedRows(test.db)
      expect(JSON.stringify(row?.detail)).toContain("invalid_shape")
      expect(await versions(test.db)).toBe(1)
      const after = await readPolicy(test.db)
      expect(after.version).toBe(1)
      expect(after.policy.guardrails.changeFailRate.limit).toBe(5)
    } finally {
      await test.close()
    }
  })

  it("policyValueAt reads a path at a version (0 is the defaults, a stored version without a later key reads it as the defaults) and policyPathHistory lists the versions after N that changed a path, oldest first", async () => {
    const test = await createHqTestDb()
    try {
      const day = (p: PolicyConfig, perDay: number) => ({
        ...p,
        attempts: { ...p.attempts, perDay },
      })
      let current = structuredClone(DEFAULT_POLICY)
      const steps: [PolicyConfig, string][] = [
        [day(current, 25), "founder-a"], // v1 perDay 40 -> 25
        [
          { ...day(current, 25), attempts: { ...current.attempts, perDay: 25, perItem: 2 } },
          "founder-b",
        ], // v2
        [day(current, 40), "founder-c"], // v3 perDay 25 -> 40, perItem back to 3
      ]
      let version = 0
      for (const [policy, founderId] of steps) {
        await save(test.db, version, policy, { founderId, now: at(version * 60) })
        version += 1
        current = policy
      }
      expect(await policyValueAt(test.db, 0, "attempts.perDay")).toBe(40)
      expect(await policyValueAt(test.db, 1, "attempts.perDay")).toBe(25)
      expect(await policyValueAt(test.db, 2, "attempts.perItem")).toBe(2)
      expect(await policyValueAt(test.db, 3, "attempts.perDay")).toBe(40)
      expect(await policyValueAt(test.db, 3, "guardrails.changeFailRate.limit")).toBe(10)
      expect(await policyValueAt(test.db, 4, "attempts.perDay")).toBeUndefined()
      expect(await policyValueAt(test.db, 1, "attempts.nope")).toBeUndefined()
      expect(await policyValueAt(test.db, -1, "attempts.perDay")).toBeUndefined()
      // perDay changed at 1 and (back) at 3; perItem at 2 and back at 3
      expect(await policyPathHistory(test.db, "attempts.perDay", 0)).toEqual([
        { version: 1, by: "founder-a" },
        { version: 3, by: "founder-c" },
      ])
      expect(await policyPathHistory(test.db, "attempts.perDay", 1)).toEqual([
        { version: 3, by: "founder-c" },
      ])
      expect(await policyPathHistory(test.db, "attempts.perDay", 3)).toEqual([])
      expect(await policyPathHistory(test.db, "attempts.perItem", 0)).toEqual([
        { version: 2, by: "founder-b" },
        { version: 3, by: "founder-c" },
      ])
      expect(await policyPathHistory(test.db, "autonomy.sentry", 0)).toEqual([])
    } finally {
      await test.close()
    }
  })
})

describe("policyPathHistory over a stored config that is not an object", () => {
  it("lists a stored string and a stored number, and the founder's repair after each, for every path (a change at the root touches all)", async () => {
    const test = await createHqTestDb()
    try {
      const raw = (version: number, config: unknown) =>
        test.db.insert(autonomyPolicies).values({
          version,
          config: config as PolicyConfig,
          createdAt: at(version),
          createdBy: "writer",
        })
      const repair = (version: number, by: string) =>
        savePolicy(test.db, {
          baseVersion: version,
          replaceUnreadable: version,
          policy: withLevel({ sentry: "open_pr" }),
          founderId: by,
          decisions: FOUNDER_DECISIONS,
          now: at(version + 1),
        })
      await save(test.db, 0, withLevel({ sentry: "open_pr" }), { founderId: "f-1" }) // v1
      await raw(2, "garbage") // v2: a string
      await repair(2, "f-2") // v3: the repair, the same values as v1
      await raw(4, 7) // v4: a number
      await repair(4, "f-3") // v5: the repair
      for (const path of [
        "autonomy.sentry",
        "attempts.perDay",
        "guardrails.changeFailRate.limit",
      ]) {
        expect(await policyPathHistory(test.db, path, 1), path).toEqual([
          { version: 2, by: "writer" },
          { version: 3, by: "f-2" },
          { version: 4, by: "writer" },
          { version: 5, by: "f-3" },
        ])
        expect(await policyPathHistory(test.db, path, 3), path).toEqual([
          { version: 4, by: "writer" },
          { version: 5, by: "f-3" },
        ])
        expect(await policyPathHistory(test.db, path, 5), path).toEqual([])
      }
    } finally {
      await test.close()
    }
  })
})

describe("an unreadable stored policy", () => {
  it("a stored {} throws PolicyUnreadable, never the defaults", async () => {
    const test = await createHqTestDb()
    try {
      await test.db.transaction((tx) =>
        insertPolicyVersion(tx, {
          version: 1,
          config: {} as PolicyConfig,
          createdAt: T0,
          createdBy: FOUNDER,
          note: null,
        }),
      )
      await expect(readPolicy(test.db)).rejects.toBeInstanceOf(PolicyUnreadable)
      // and a save over it is refused as policy_unreadable, not applied as a diff against defaults
      const e = (await caught(save(test.db, 1, withLevel({ sentry: "open_pr" })))) as AppError
      expect(e.code).toBe("BAD_REQUEST")
      const rows = await refusedRows(test.db)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.reason).toBe("policy_unreadable")
      expect(await versions(test.db)).toBe(1)
    } finally {
      await test.close()
    }
  })

  const broken: [string, (p: PolicyConfig) => unknown][] = [
    ["an unknown key", (p) => ({ ...p, dailyCapUsd: 3 })],
    ["a missing section", (p) => ({ ...p, autonomy: undefined })],
    ["a wrong type", (p) => ({ ...p, headroomReservePercent: "10" })],
    ["a fractional perItem", (p) => ({ ...p, attempts: { ...p.attempts, perItem: 2.5 } })],
    ["a perDay above its range", (p) => ({ ...p, attempts: { ...p.attempts, perDay: 9999 } })],
    ["a perItem of 0", (p) => ({ ...p, attempts: { ...p.attempts, perItem: 0 } })],
    ["a negative turnLimit", (p) => ({ ...p, attempts: { ...p.attempts, turnLimit: -1 } })],
    [
      "a timeout above its range",
      (p) => ({ ...p, attempts: { ...p.attempts, timeoutMinutes: 121 } }),
    ],
    ["a fractional reserve", (p) => ({ ...p, headroomReservePercent: 1.5 })],
    ["a reserve above 90", (p) => ({ ...p, headroomReservePercent: 91 })],
    ["maxDiffLines above 400", (p) => ({ ...p, autoMerge: { maxDiffLines: 401 } })],
    [
      "defaultAfterMinutes below 5",
      (p) => ({ ...p, flags: { ...p.flags, defaultAfterMinutes: 4 } }),
    ],
    ["an unknown level", (p) => ({ ...p, autonomy: { ...p.autonomy, sentry: "yolo" } })],
    ["guardrails stored as null", (p) => ({ ...p, guardrails: null })],
    [
      "a guardrails key missing one id (never filled per id)",
      (p) => ({
        ...p,
        guardrails: { ...p.guardrails, reworkRate: undefined },
      }),
    ],
    [
      "a guardrail limit above its range",
      (p) => ({
        ...p,
        guardrails: {
          ...p.guardrails,
          changeFailRate: { ...p.guardrails.changeFailRate, limit: 500 },
        },
      }),
    ],
    [
      "a guardrail with its direction flipped",
      (p) => ({
        ...p,
        guardrails: {
          ...p.guardrails,
          changeFailRate: { ...p.guardrails.changeFailRate, direction: "min" },
        },
      }),
    ],
  ]
  it("each broken stored config throws PolicyUnreadable: the newest version decides, so one database holds them all in turn", async () => {
    const test = await createHqTestDb()
    try {
      let version = 0
      // a readable one first, so the loop shows each case turning the reading unreadable
      await test.db.transaction((tx) =>
        insertPolicyVersion(tx, {
          version: (version += 1),
          config: structuredClone(DEFAULT_POLICY),
          createdAt: T0,
          createdBy: FOUNDER,
          note: null,
        }),
      )
      expect((await readPolicy(test.db)).version).toBe(1)
      for (const [name, make] of broken) {
        await test.db.transaction((tx) =>
          insertPolicyVersion(tx, {
            version: (version += 1),
            config: make(structuredClone(DEFAULT_POLICY)) as PolicyConfig,
            createdAt: T0,
            createdBy: FOUNDER,
            note: null,
          }),
        )
        await expect(readPolicy(test.db), name).rejects.toBeInstanceOf(PolicyUnreadable)
      }
    } finally {
      await test.close()
    }
  })

  it("a stored row at version 0 or below is unreadable: no version <= 0 is ever stored or trusted", async () => {
    const test = await createHqTestDb()
    try {
      await test.db.insert(autonomyPolicies).values({
        version: 0,
        config: structuredClone(DEFAULT_POLICY),
        createdAt: T0,
        createdBy: FOUNDER,
      })
      await expect(readPolicy(test.db)).rejects.toBeInstanceOf(PolicyUnreadable)
    } finally {
      await test.close()
    }
  })

  it("a stored config above a ceiling lowered since reads, unclamped (effectiveLevel clamps it), not unreadable", async () => {
    const test = await createHqTestDb()
    try {
      await test.db.insert(autonomyPolicies).values({
        version: 1,
        config: withLevel({ sentry: "auto_merge", github_issue: "open_pr" }),
        createdAt: T0,
        createdBy: FOUNDER,
      })
      const read = await readPolicy(test.db)
      expect(read.version).toBe(1)
      expect(read.policy.autonomy.sentry).toBe("auto_merge")
    } finally {
      await test.close()
    }
  })

  it("a version primary-key conflict (autonomy_policies_pkey) is CONFLICT", async () => {
    const test = await createHqTestDb()
    try {
      const row = {
        version: 1,
        config: structuredClone(DEFAULT_POLICY),
        createdAt: T0,
        createdBy: FOUNDER,
        note: null,
      }
      await test.db.transaction((tx) => insertPolicyVersion(tx, row))
      const e = (await caught(
        test.db.transaction((tx) => insertPolicyVersion(tx, row)),
      )) as AppError
      expect(e).toBeInstanceOf(AppError)
      expect(e.code).toBe("CONFLICT")
    } finally {
      await test.close()
    }
  })
})

describe("appendAudit, listAudit and the pause read", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  const refuse = (over: Partial<Parameters<typeof appendAudit>[1]> = {}) =>
    appendAudit(test.db, {
      kind: "action_refused",
      actorType: "agent",
      actorId: "key-1",
      subject: "item-a",
      reason: "paused",
      message: "Agents are paused",
      now: T0,
      ...over,
    })
  const count = async (kind: string) =>
    (
      await test.db
        .select()
        .from(policyAudit)
        .where(eq(policyAudit.kind, kind as "paused"))
    ).length

  it("an action_refused row for the same actor type, subject and reason within 60 seconds is written once", async () => {
    expect(AUDIT_DEDUPE_SECONDS).toBe(60)
    await refuse({ subject: "dedupe-1" })
    await refuse({ subject: "dedupe-1", now: at(30), actorId: "key-2" })
    await refuse({ subject: "dedupe-1", now: at(59) })
    const rows = (await test.db.select().from(policyAudit)).filter((r) => r.subject === "dedupe-1")
    expect(rows).toHaveLength(1)
  })

  it("it writes again at 60 seconds, and for another reason, another subject or another actor type", async () => {
    await refuse({ subject: "dedupe-2" })
    await refuse({ subject: "dedupe-2", now: at(60) }) // the window is the last 60 seconds: exactly 60 is out
    await refuse({ subject: "dedupe-2", reason: "daily_attempts", now: at(61) })
    await refuse({ subject: "dedupe-3", now: at(61) })
    await refuse({ subject: "dedupe-2", actorType: "founder", actorId: "f", now: at(61) })
    const rows = (await test.db.select().from(policyAudit)).filter(
      (r) => r.subject === "dedupe-2" || r.subject === "dedupe-3",
    )
    expect(
      rows.map((r) => [r.subject, r.reason, r.actorType, r.at.getTime() - T0.getTime()]),
    ).toEqual(
      expect.arrayContaining([
        ["dedupe-2", "paused", "agent", 0],
        ["dedupe-2", "paused", "agent", 60_000],
        ["dedupe-2", "daily_attempts", "agent", 61_000],
        ["dedupe-3", "paused", "agent", 61_000],
        ["dedupe-2", "paused", "founder", 61_000],
      ]),
    )
    expect(rows).toHaveLength(5)
  })

  it("a null subject is a subject: two within 60 seconds are written once, and null never dedupes against 'x'", async () => {
    await refuse({ subject: undefined, reason: "item_attempts" })
    await refuse({ subject: undefined, reason: "item_attempts", now: at(10) })
    await refuse({ subject: "x", reason: "item_attempts", now: at(11) })
    await refuse({ subject: undefined, reason: "item_attempts", now: at(12), actorType: "founder" })
    const rows = (await test.db.select().from(policyAudit)).filter(
      (r) => r.reason === "item_attempts",
    )
    expect(rows.map((r) => [r.subject, r.actorType])).toEqual([
      [null, "agent"],
      ["x", "agent"],
      [null, "founder"],
    ])
  })

  it("a null reason is compared as null too", async () => {
    await refuse({ subject: "no-reason", reason: undefined })
    await refuse({ subject: "no-reason", reason: undefined, now: at(5) })
    await refuse({ subject: "no-reason", reason: "paused", now: at(6) })
    expect(
      (await test.db.select().from(policyAudit)).filter((r) => r.subject === "no-reason"),
    ).toHaveLength(2)
  })

  it("no other kind is deduped", async () => {
    for (let i = 0; i < 3; i += 1) {
      await appendAudit(test.db, {
        kind: "setup_requested",
        actorType: "founder",
        actorId: "f",
        subject: "acme/web",
        reason: "paused",
        now: T0,
      })
    }
    expect(await count("setup_requested")).toBe(3)
  })

  it("two refusals at once write one row", async () => {
    await Promise.all([
      refuse({ subject: "both", now: at(500) }),
      refuse({ subject: "both", now: at(500) }),
    ])
    expect(
      (await test.db.select().from(policyAudit)).filter((r) => r.subject === "both"),
    ).toHaveLength(1)
  })

  it("caps the message at 300 characters", async () => {
    await refuse({ subject: "long", message: "m".repeat(900), now: at(900) })
    const row = (await test.db.select().from(policyAudit)).find((r) => r.subject === "long")
    expect(row?.message).toHaveLength(300)
  })

  it("listAudit pages newest first by seq, filters by kind and holds up across gaps in seq", async () => {
    // a rolled-back insert uses up a seq value: nothing may treat seq as contiguous
    await caught(
      test.db.transaction(async (tx) => {
        await tx.insert(policyAudit).values({
          at: T0,
          kind: "merge_gate",
          actorType: "policy",
          actorId: "p",
        })
        throw new Error("rollback")
      }),
    )
    for (const i of [1, 2, 3]) {
      await appendAudit(test.db, {
        kind: "readiness_attested",
        actorType: "founder",
        actorId: "f",
        subject: `repo-${i}`,
        now: at(1000 + i),
      })
      await caught(
        test.db.transaction(async (tx) => {
          await tx.insert(policyAudit).values({
            at: T0,
            kind: "merge_gate",
            actorType: "policy",
            actorId: "p",
          })
          throw new Error("rollback")
        }),
      )
    }
    const first = await listAudit(test.db, { kind: "readiness_attested", limit: 2 })
    expect(first.events.map((e) => e.subject)).toEqual(["repo-3", "repo-2"])
    expect(first.nextCursor).not.toBeNull()
    expect(first.events[0]).toMatchObject({
      kind: "readiness_attested",
      actorType: "founder",
      actorId: "f",
      reason: null,
      message: null,
      detail: null,
    })
    const second = await listAudit(test.db, {
      kind: "readiness_attested",
      limit: 2,
      cursor: first.nextCursor ?? "",
    })
    expect(second.events.map((e) => e.subject)).toEqual(["repo-1"])
    expect(second.nextCursor).toBeNull()
    const mixed = await listAudit(test.db, { limit: 100 })
    const seqs = mixed.events.map((e) => e.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a))
    expect(((await caught(listAudit(test.db, { cursor: "x" }))) as AppError).code).toBe(
      "BAD_REQUEST",
    )
  })

  it("readPauseState reads the newest paused or resumed row by seq", async () => {
    expect(await readPauseState(test.db)).toEqual({
      paused: false,
      since: null,
      by: null,
      note: null,
    })
    await appendAudit(test.db, {
      kind: "paused",
      actorType: "founder",
      actorId: "f1",
      message: "stop the line",
      now: at(2000),
    })
    expect(await readPauseState(test.db)).toEqual({
      paused: true,
      since: at(2000),
      by: "f1",
      note: "stop the line",
    })
    await appendAudit(test.db, {
      kind: "resumed",
      actorType: "founder",
      actorId: "f2",
      now: at(2100),
    })
    expect(await readPauseState(test.db)).toEqual({
      paused: false,
      since: null,
      by: null,
      note: null,
    })
  })
})

describe("buildEnforcement", () => {
  it("names what hq enforces and what it only records", () => {
    const off = buildEnforcement(false)
    expect(off).toEqual({
      attemptsPerItem: "enforced",
      attemptsPerDay: "enforced",
      autonomy: "recorded",
      turnLimit: "recorded",
      timeoutMinutes: "recorded",
      headroomReserve: "recorded",
      notifications: "recorded",
      sandboxTools: "recorded",
    })
    const on = buildEnforcement(true)
    expect(on.autonomy).toBe("enforced")
    expect(on.headroomReserve).toBe("enforced")
    expect({ ...on, autonomy: "recorded", headroomReserve: "recorded" }).toEqual(off)
  })
})

describe("decisionsHash", () => {
  it("is the sha-256 of the nested decisions as JSON with keys sorted at every level", () => {
    const sorted = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(sorted)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
            )
          : v
    const expected = createHash("sha256")
      .update(JSON.stringify(sorted(FOUNDER_DECISIONS)))
      .digest("hex")
    expect(decisionsHash(FOUNDER_DECISIONS)).toBe(expected)
    expect(expected).toBe(DECIDED_HASH)
    // key order does not matter; content does; array order does
    const reordered = {
      defaultAfterTimeout: FOUNDER_DECISIONS.defaultAfterTimeout,
      autoMerge: FOUNDER_DECISIONS.autoMerge,
      autoDispatch: FOUNDER_DECISIONS.autoDispatch,
      levelCeiling: FOUNDER_DECISIONS.levelCeiling,
    }
    expect(decisionsHash(reordered)).toBe(DECIDED_HASH)
    expect(decisionsHash({ ...reordered, autoDispatch: { allowed: true } })).not.toBe(DECIDED_HASH)
    const a = { ...reordered, autoMerge: { allowed: true, tiers: ["tier2", "tier3"] as never } }
    const b = { ...reordered, autoMerge: { allowed: true, tiers: ["tier3", "tier2"] as never } }
    expect(decisionsHash(a)).not.toBe(decisionsHash(b))
  })
})

describe("loadUnlocks", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  let n = 0
  const result = (
    repo: string,
    checkId: "feature_flags" | "revert_rollback" | "preview_deploys",
    status: "pass" | "missing",
    when: Date,
    id?: string,
  ) =>
    test.db.insert(readinessResults).values({
      id: id ?? `r-${++n}`,
      repo,
      checkId,
      status,
      detail: "d",
      evidence: [],
      probedAt: when,
      recordedBy: "agent",
    })

  it("is null when no repo has results (every level above Open PR locked)", async () => {
    expect(await loadUnlocks(test.db, FOUNDER_DECISIONS, T0)).toBeNull()
  })

  it("is the unlock list of the repo with the fewest reached rows, and a repo may be asked for", async () => {
    await result("acme/web", "preview_deploys", "pass", T0)
    await result("acme/api", "preview_deploys", "pass", T0)
    // acme/api has both undo checks attested: tier 3 reached there
    await result("acme/api", "feature_flags", "pass", T0)
    await result("acme/api", "revert_rollback", "pass", T0)
    for (const checkId of ["feature_flags", "revert_rollback"] as const) {
      await test.db.insert(readinessAttestations).values({
        id: `a-${checkId}`,
        repo: "acme/api",
        checkId,
        note: "yes",
        attestedBy: FOUNDER,
        attestedAt: T0,
        expiresAt: at(86_400),
      })
    }
    const fewest = await loadUnlocks(test.db, FOUNDER_DECISIONS, at(60))
    expect(fewest?.find((r) => r.level === "auto_merge_tier3")?.state).toBe("locked")
    const api = await loadUnlocks(test.db, FOUNDER_DECISIONS, at(60), "acme/api")
    expect(api?.find((r) => r.level === "auto_merge_tier3")?.state).toBe("reached")
    expect(await loadUnlocks(test.db, FOUNDER_DECISIONS, at(60), "acme/none")).toBeNull()
    // the repo name compares lower-cased
    expect(await loadUnlocks(test.db, FOUNDER_DECISIONS, at(60), "ACME/API")).toEqual(api)
  })

  it("the newest result per check wins, ties broken by the later id", async () => {
    await result("acme/tie", "feature_flags", "pass", T0, "t-a")
    await result("acme/tie", "feature_flags", "missing", T0, "t-b")
    await result("acme/tie", "revert_rollback", "pass", T0, "t-c")
    await result("acme/tie", "revert_rollback", "missing", at(-3600), "t-d")
    for (const checkId of ["feature_flags", "revert_rollback"] as const) {
      await test.db.insert(readinessAttestations).values({
        id: `tie-${checkId}`,
        repo: "acme/tie",
        checkId,
        note: "yes",
        attestedBy: FOUNDER,
        attestedAt: T0,
        expiresAt: at(86_400),
      })
    }
    const tie = await loadUnlocks(test.db, FOUNDER_DECISIONS, at(10), "acme/tie")
    // feature_flags: "t-b" (missing) beats "t-a" (pass) at the same instant, and a fresh missing
    // clamps whatever is attested; revert_rollback reads the newer pass, which the attestation backs
    const tier3 = tie?.find((r) => r.level === "auto_merge_tier3")
    expect(tier3?.missing).toEqual(["feature_flags"])
    expect(tier3?.state).toBe("locked")
  })
})

// A founder's save over a stored version that does not read (A4, the follow-up to A3's review): an
// explicit opt-in, `replaceUnreadable`, naming the stored version. Without it the refusal A3 pinned
// stands; with it the save is judged by the same validator and ceiling as every other save.
describe("a founder save over an unreadable stored policy (replaceUnreadable)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  const saveOver = (
    db: Parameters<typeof savePolicy>[0],
    input: { baseVersion: number; replaceUnreadable?: number; policy: unknown; note?: string },
  ) =>
    savePolicy(db, {
      ...input,
      founderId: FOUNDER,
      decisions: FOUNDER_DECISIONS,
      now: T0,
    })
  const storeBroken = (db: Parameters<typeof savePolicy>[0], version: number, config: unknown) =>
    db.insert(autonomyPolicies).values({
      version,
      config: config as PolicyConfig,
      createdAt: T0,
      createdBy: "writer",
    })
  /** A fresh database whose newest version is stored at `version` and does not read. */
  const withBroken = async (config: unknown, version = 1) => {
    const fresh = await createHqTestDb()
    await storeBroken(fresh.db, version, config)
    await expect(readPolicy(fresh.db)).rejects.toBeInstanceOf(PolicyUnreadable)
    return fresh
  }

  it("with replaceUnreadable = the stored version, a valid policy is saved as stored + 1 and audited with replacedUnreadable", async () => {
    const fresh = await withBroken({})
    try {
      const policy = withLevel({ sentry: "open_pr" })
      const saved = await saveOver(fresh.db, {
        baseVersion: 1,
        replaceUnreadable: 1,
        policy,
        note: "repair",
      })
      expect(saved.version).toBe(2)
      expect(saved.changes.length).toBeGreaterThan(0)
      const read = await readPolicy(fresh.db)
      expect(read).toMatchObject({ version: 2, updatedBy: FOUNDER })
      expect(read.policy).toEqual(policy)
      const [row] = await fresh.db
        .select()
        .from(policyAudit)
        .where(eq(policyAudit.kind, "policy_saved"))
      expect(row).toMatchObject({
        actorType: "founder",
        actorId: FOUNDER,
        policyVersion: 2,
        message: "repair",
      })
      expect(row?.detail).toMatchObject({ replacedUnreadable: 1, decisionsHash: DECIDED_HASH })
      // the change log reads the new version after the unreadable one without throwing
      const log = await listPolicyChanges(fresh.db)
      expect(log.changes.map((c) => c.version)).toEqual([2, 1])
      // and an ordinary save over it needs no opt-in
      const next = withLevel({ sentry: "open_pr", manual: "open_pr" })
      expect((await saveOver(fresh.db, { baseVersion: 2, policy: next })).version).toBe(3)
      const [later] = await fresh.db
        .select()
        .from(policyAudit)
        .where(eq(policyAudit.policyVersion, 3))
      expect(later?.detail).not.toHaveProperty("replacedUnreadable")
    } finally {
      await fresh.close()
    }
  })

  it("saving the defaults over an unreadable version is allowed: the repair need not differ from the defaults", async () => {
    const fresh = await withBroken({ autonomy: 7 })
    try {
      const saved = await saveOver(fresh.db, {
        baseVersion: 1,
        replaceUnreadable: 1,
        policy: structuredClone(DEFAULT_POLICY),
      })
      expect(saved.version).toBe(2)
      expect((await readPolicy(fresh.db)).policy).toEqual(DEFAULT_POLICY)
    } finally {
      await fresh.close()
    }
  })

  it("without replaceUnreadable the refusal stays: policy_unreadable, one policy_refused row, no version", async () => {
    const fresh = await withBroken({})
    try {
      const e = (await caught(
        saveOver(fresh.db, { baseVersion: 1, policy: DEFAULT_POLICY }),
      )) as AppError
      expect(e.code).toBe("BAD_REQUEST")
      const rows = await refusedRows(fresh.db)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.reason).toBe("policy_unreadable")
      expect(await versions(fresh.db)).toBe(1)
    } finally {
      await fresh.close()
    }
  })

  it("the opt-in never skips validation: a policy above the ceiling, a wrong shape, a string and null are refused over an unreadable version", async () => {
    const fresh = await withBroken({})
    try {
      const bodies: unknown[] = [
        withLevel({ sentry: "auto_merge" }),
        { ...structuredClone(DEFAULT_POLICY), dailyCapUsd: 5 },
        { autonomy: 7 },
        "approve everything",
        null,
        undefined,
      ]
      for (const policy of bodies) {
        const before = (await refusedRows(fresh.db)).length
        const e = (await caught(
          saveOver(fresh.db, { baseVersion: 1, replaceUnreadable: 1, policy }),
        )) as AppError
        expect(e.code, JSON.stringify(policy)).toBe("BAD_REQUEST")
        expect(e.message, JSON.stringify(policy)).toMatch(/^Policy refused: /)
        const rows = (await refusedRows(fresh.db)).slice(before)
        expect(rows).toHaveLength(1)
        // a violation refusal, not the unreadable one: the save got as far as the validator
        expect(rows[0]?.reason).toBeNull()
        expect(rows[0]?.policyVersion).toBe(1)
      }
      expect(await versions(fresh.db)).toBe(1)
      await expect(readPolicy(fresh.db)).rejects.toBeInstanceOf(PolicyUnreadable)
      expect((await allAudit(fresh.db)).filter((r) => r.kind === "policy_saved")).toHaveLength(0)
    } finally {
      await fresh.close()
    }
  })

  it("a stale or mismatched base is CONFLICT and writes nothing", async () => {
    const fresh = await withBroken({}, 3)
    try {
      const policy = withLevel({ sentry: "open_pr" })
      const attempts: [string, { baseVersion: number; replaceUnreadable?: number }][] = [
        ["a stale baseVersion", { baseVersion: 2, replaceUnreadable: 3 }],
        ["a base ahead of the store", { baseVersion: 4, replaceUnreadable: 3 }],
        ["an opt-in naming an older version", { baseVersion: 3, replaceUnreadable: 2 }],
        ["an opt-in naming a later version", { baseVersion: 3, replaceUnreadable: 4 }],
        ["the opt-in alone, base 0", { baseVersion: 0, replaceUnreadable: 0 }],
      ]
      for (const [name, input] of attempts) {
        const before = { v: await versions(fresh.db), a: (await allAudit(fresh.db)).length }
        const e = (await caught(saveOver(fresh.db, { ...input, policy }))) as AppError
        expect(e, name).toBeInstanceOf(AppError)
        expect(e.code, name).toBe("CONFLICT")
        expect({ v: await versions(fresh.db), a: (await allAudit(fresh.db)).length }, name).toEqual(
          before,
        )
      }
      await expect(readPolicy(fresh.db)).rejects.toBeInstanceOf(PolicyUnreadable)
    } finally {
      await fresh.close()
    }
  })

  it("replaceUnreadable over a version that reads fine is CONFLICT: there is nothing unreadable to replace", async () => {
    const fresh = await createHqTestDb()
    try {
      await saveOver(fresh.db, { baseVersion: 0, policy: withLevel({ sentry: "open_pr" }) })
      const before = { v: await versions(fresh.db), a: (await allAudit(fresh.db)).length }
      for (const replaceUnreadable of [0, 1, 2]) {
        const e = (await caught(
          saveOver(fresh.db, {
            baseVersion: 1,
            replaceUnreadable,
            policy: withLevel({ sentry: "open_pr", manual: "open_pr" }),
          }),
        )) as AppError
        expect(e.code, `${replaceUnreadable}`).toBe("CONFLICT")
      }
      expect({ v: await versions(fresh.db), a: (await allAudit(fresh.db)).length }).toEqual(before)
    } finally {
      await fresh.close()
    }
  })

  it("a malformed replaceUnreadable (a fraction, a negative, NaN) is BAD_REQUEST and writes nothing", async () => {
    const fresh = await withBroken({})
    try {
      for (const replaceUnreadable of [1.5, -1, Number.NaN]) {
        const e = (await caught(
          saveOver(fresh.db, { baseVersion: 1, replaceUnreadable, policy: DEFAULT_POLICY }),
        )) as AppError
        expect(e.code, `${replaceUnreadable}`).toBe("BAD_REQUEST")
      }
      expect(await versions(fresh.db)).toBe(1)
      expect(await allAudit(fresh.db)).toHaveLength(0)
    } finally {
      await fresh.close()
    }
  })

  const broken: [string, unknown][] = [
    ["a stored {}", {}],
    ["an unknown key", { ...structuredClone(DEFAULT_POLICY), dailyCapUsd: 3 }],
    ["a wrong type", { ...structuredClone(DEFAULT_POLICY), headroomReservePercent: "10" }],
    [
      "a perDay above its range",
      {
        ...structuredClone(DEFAULT_POLICY),
        attempts: { ...DEFAULT_POLICY.attempts, perDay: 9999 },
      },
    ],
    ["a string", "approve everything"],
    ["a number", 7],
  ]
  it.each(broken)("each unreadable kind can be replaced: %s", async (_name, config) => {
    const fresh = await withBroken(config)
    try {
      const saved = await saveOver(fresh.db, {
        baseVersion: 1,
        replaceUnreadable: 1,
        policy: withLevel({ sentry: "open_pr" }),
      })
      expect(saved.version).toBe(2)
      expect((await readPolicy(fresh.db)).version).toBe(2)
    } finally {
      await fresh.close()
    }
  })

  it("a row stored at version 0 is unreadable and replaceable: the next version is 1", async () => {
    const fresh = await withBroken(structuredClone(DEFAULT_POLICY), 0)
    try {
      const saved = await saveOver(fresh.db, {
        baseVersion: 0,
        replaceUnreadable: 0,
        policy: withLevel({ sentry: "open_pr" }),
      })
      expect(saved.version).toBe(1)
      expect((await readPolicy(fresh.db)).version).toBe(1)
      const [row] = await fresh.db
        .select()
        .from(policyAudit)
        .where(eq(policyAudit.kind, "policy_saved"))
      expect(row?.detail).toMatchObject({ replacedUnreadable: 0 })
    } finally {
      await fresh.close()
    }
  })
})
