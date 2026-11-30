// The readiness store on in-process Postgres with a fixed clock. A result is a recorded probe fact
// (hq stamps the time), an attestation a founder's word (30 days), a setup request a work item:
// nothing is invented, and nothing here changes what an agent may do.
import { AppError } from "@proof/errors"
import { and, eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  attempts,
  policyAudit,
  readinessAttestations,
  readinessProbeRequests,
  readinessResults,
  readinessSetups,
  signals,
  workItemEvents,
  workItems,
} from "../db/schema"
import { pauseAgents } from "./pause"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { READINESS_CHECKS, SETUP_BRIEFS, type ReadinessCheckId } from "../policy/readiness"
import { createHqTestDb } from "../testing"
import {
  attestCheck,
  DETAIL_MAX_CHARS,
  JOURNEYS_MAX,
  readReadiness,
  READINESS_REPO_CAP,
  recordResults,
  requestProbe,
  requestSetup,
} from "./readiness"
import { loadUnlocks } from "./policy"
import { signalClassOf } from "./enforce"
import { forceState, seedItem } from "./work.test.helpers"
import type { Actor } from "./work-items"

const DECISIONS = FOUNDER_DECISIONS
const T0 = new Date("2026-11-17T12:00:00Z")
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
const DAY = 86_400
const FOUNDER = "founder-1"
const AGENT: Actor = { type: "agent", id: "key-1", via: "key" }
const REPO = "acme/web"

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (error) {
    if (error instanceof AppError) return error.code
    throw error
  }
  return "none"
}

describe("the readiness store (in-process Postgres)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  const db = () => test.db
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())
  // The tables are append-only (a trigger spares TRUNCATE), so each test starts from empty ones.
  beforeEach(async () => {
    await test.db.execute(
      sql`truncate table "hq"."work_items", "hq"."readiness_results", "hq"."readiness_attestations", "hq"."readiness_probe_requests", "hq"."readiness_setups", "hq"."policy_audit" restart identity cascade`,
    )
    await seedItem(test.db, { repo: REPO })
  })

  const read = (repo: string | undefined = REPO, now = T0) =>
    readReadiness(db(), { repo, decisions: DECISIONS, now })
  const one = async (repo = REPO, now = T0) => {
    const [row] = await read(repo, now)
    if (!row) throw new Error("no row")
    return row
  }
  const checkOf = async (id: ReadinessCheckId, repo = REPO, now = T0) => {
    const row = await one(repo, now)
    const found = row.groups.flatMap((g) => g.checks).find((c) => c.id === id)
    if (!found) throw new Error(`no check ${id}`)
    return found
  }
  const unlock = async (level: string, repo = REPO, now = T0) =>
    (await one(repo, now)).unlocks.find((u) => u.level === level)
  const record = (
    results: Parameters<typeof recordResults>[1]["results"],
    now = T0,
    repo = REPO,
    recorder = AGENT,
  ) => recordResults(db(), { repo, results, recorder, now })
  const pass = (checkId: ReadinessCheckId) => ({
    checkId,
    status: "pass" as const,
    detail: "found it",
    evidence: ["one", "two"],
  })
  /** A result the way a probe that cannot be agent-recorded would have left it: straight into the table. */
  const seed = (
    checkId: ReadinessCheckId,
    status: "pass" | "partial" | "missing" | "unknown",
    when: Date,
    o: { repo?: string; id?: string; data?: { journeys: { id: string; covered: boolean }[] } } = {},
  ) =>
    db()
      .insert(readinessResults)
      .values({
        id: o.id ?? crypto.randomUUID(),
        repo: o.repo ?? REPO,
        checkId,
        status,
        detail: "seeded",
        evidence: [],
        data: o.data ?? null,
        probedAt: when,
        recordedBy: "seed",
      })
  const attest = (checkId: ReadinessCheckId, now = T0, repo = REPO, note = "I checked it") =>
    attestCheck(db(), { repo, checkId, note, founderId: FOUNDER, now })
  const rows = (table: typeof readinessResults) => db().select().from(table)
  const auditKinds = async () => (await db().select().from(policyAudit)).map((r) => r.kind)

  describe("reading", () => {
    it("no results reads every check unknown, passing 0, probedAt null", async () => {
      const row = await one()
      expect(row.repo).toBe(REPO)
      expect(row.probedAt).toBeNull()
      expect(row.passing).toBe(0)
      expect(row.total).toBe(10)
      expect(row.probeRequestedAt).toBeNull()
      const checks = row.groups.flatMap((g) => g.checks)
      expect(checks.map((c) => c.id)).toEqual(READINESS_CHECKS.map((c) => c.id))
      for (const c of checks) {
        expect(c, c.id).toMatchObject({
          status: "unknown",
          source: "none",
          evidence: [],
          finding: null,
          probedAt: null,
          attestedBy: null,
          expiresAt: null,
        })
      }
      expect(row.groups.map((g) => g.id)).toEqual(["reproduce", "detect", "verify", "undo"])
      expect(row.groups.map((g) => g.name)).toEqual([
        "Can reproduce",
        "Can detect",
        "Can verify",
        "Can undo",
      ])
      for (const g of row.groups) expect(g.why.length).toBeGreaterThan(5)
      expect(row.unlocks.map((u) => [u.level, u.state])).toEqual([
        ["observe", "reached"],
        ["open_pr", "reached"],
        ["auto_merge_tier3", "locked"],
        ["auto_merge_tier2", "locked"],
      ])
      expect(row.setups.map((s) => s.checkId)).toEqual(["e2e_on_production"])
    })

    it("lists the repos hq knows (a work item's, a probe request's, one with results) when none is asked for, lower-cased, sorted", async () => {
      await seedItem(db(), { repo: "acme/api" })
      await requestProbe(db(), { repo: "Zed/Docs", founderId: FOUNDER, now: T0 })
      const list = await readReadiness(db(), { decisions: DECISIONS, now: T0 })
      expect(list.map((r) => r.repo)).toEqual(["acme/api", "acme/web", "zed/docs"])
    })

    it("a repo asked for in another case is the same repo", async () => {
      await record([pass("one_command")])
      expect((await one("ACME/WEB")).passing).toBe(1)
    })

    it("each check shows its probe's time, evidence as stored and finding (the probe's own capped detail), and the static detail stays the static line", async () => {
      await record([{ ...pass("one_command"), detail: "make test runs", evidence: ["Makefile:3"] }])
      const c = await checkOf("one_command")
      expect(c).toMatchObject({
        status: "pass",
        source: "probe",
        evidence: ["Makefile:3"],
        finding: "make test runs",
        probedAt: T0,
        probeKind: "repo_files",
        attestable: true,
      })
      expect(c.detail).toBe(READINESS_CHECKS.find((x) => x.id === "one_command")?.detail)
      expect((await one()).probedAt).toEqual(T0)
    })

    it("the mock's data (8 of 10 pass) reads passing 8; with feature_flags a stored partial and revert_rollback a fresh agent-recorded probe pass, tier3 is locked; after a founder attested both, tier3 is reached while that probe pass is still the newest result; tier2 is partial 3 of 5 and blockedByDecision", async () => {
      await record([
        pass("preview_deploys"),
        pass("one_command"),
        pass("release_tracking"),
        pass("session_replay"),
        pass("e2e_on_production"),
        pass("revert_rollback"),
        {
          ...pass("e2e_core_journeys"),
          data: {
            journeys: [
              { id: "signup", covered: true },
              { id: "login", covered: true },
              { id: "checkout", covered: true },
              { id: "invite", covered: false },
              { id: "export", covered: false },
            ],
          },
        },
        { checkId: "source_maps", status: "missing", detail: "none", evidence: [] },
      ])
      await seed("seeded_data", "pass", T0) // a pass no agent could record
      await seed("feature_flags", "partial", T0)
      const before = await one()
      expect(before.passing).toBe(8)
      expect(before.unlocks.find((u) => u.level === "auto_merge_tier3")).toMatchObject({
        state: "locked",
        missing: ["feature_flags", "revert_rollback"],
      })
      await attest("feature_flags", at(60))
      await attest("revert_rollback", at(60))
      const after = await one(REPO, at(120))
      const tier3 = after.unlocks.find((u) => u.level === "auto_merge_tier3")
      expect(tier3).toMatchObject({ state: "reached", missing: [], blockedByDecision: true })
      expect((await checkOf("revert_rollback", REPO, at(120))).source).toBe("probe")
      const tier2 = after.unlocks.find((u) => u.level === "auto_merge_tier2")
      expect(tier2).toMatchObject({
        state: "partial",
        journeys: { covered: 3, total: 5 },
        blockedByDecision: true,
      })
    })

    it("an attestation does not lift a fresh probe `missing`", async () => {
      await record([
        { checkId: "revert_rollback", status: "missing", detail: "no command", evidence: [] },
      ])
      await seed("feature_flags", "partial", T0)
      await attest("feature_flags")
      await attest("revert_rollback")
      const tier3 = await unlock("auto_merge_tier3", REPO, at(60))
      expect(tier3?.state).toBe("locked")
      expect(tier3?.missing).toEqual(["revert_rollback"])
    })

    it("an agent-recorded pass for revert_rollback never makes an auto_merge row reached, and a pass attested 31 days ago (and at exactly 30) is ignored", async () => {
      await record([pass("revert_rollback")])
      await seed("feature_flags", "partial", T0)
      for (const row of (await one()).unlocks) {
        if (row.level.startsWith("auto_merge")) expect(row.state, row.level).not.toBe("reached")
      }
      await attest("feature_flags")
      await attest("revert_rollback")
      expect((await unlock("auto_merge_tier3", REPO, at(29 * DAY)))?.state).toBe("reached")
      // exactly 30 days: the attestation has expired (it counts only while now < expiresAt)
      expect((await unlock("auto_merge_tier3", REPO, at(30 * DAY)))?.state).toBe("locked")
      expect((await unlock("auto_merge_tier3", REPO, at(31 * DAY)))?.state).toBe("locked")
      // a stale probe pass reads partial, and the expired attestation adds nothing
      const flags = await checkOf("feature_flags", REPO, at(31 * DAY))
      expect(flags).toMatchObject({ status: "partial", source: "probe", attestedBy: null })
    })

    it("an attestation shows who made it and when it ends, while it holds", async () => {
      await attest("one_command")
      expect(await checkOf("one_command", REPO, at(60))).toMatchObject({
        status: "pass",
        source: "attested",
        attestedBy: FOUNDER,
        expiresAt: at(30 * DAY),
      })
      expect((await one(REPO, at(60))).passing).toBe(1)
    })

    it("the newest result per check wins, ties by the later id; display and unlocks agree with loadUnlocks", async () => {
      await seed("feature_flags", "pass", T0, { id: "t-a" })
      await seed("feature_flags", "missing", T0, { id: "t-b" })
      await seed("revert_rollback", "pass", T0, { id: "t-c" })
      await seed("revert_rollback", "missing", at(-3600), { id: "t-d" })
      await attest("feature_flags")
      await attest("revert_rollback")
      expect((await checkOf("feature_flags", REPO, at(10))).status).toBe("missing")
      expect((await checkOf("revert_rollback", REPO, at(10))).status).toBe("pass")
      const shown = (await one(REPO, at(10))).unlocks
      expect(shown).toEqual(await loadUnlocks(db(), DECISIONS, at(10), REPO))
    })

    it("the unlocks of every state of the store equal loadUnlocks (the policy engine's own read)", async () => {
      expect((await one()).unlocks).toBeDefined()
      await record([pass("revert_rollback"), pass("e2e_on_production")])
      await seed("feature_flags", "partial", T0)
      await attest("feature_flags")
      await attest("revert_rollback")
      for (const now of [at(60), at(40 * DAY)]) {
        expect((await one(REPO, now)).unlocks).toEqual(
          await loadUnlocks(db(), DECISIONS, now, REPO),
        )
      }
    })

    it("suggests the setups the results show, with an open one joined", async () => {
      await record([
        {
          ...pass("e2e_core_journeys"),
          status: "partial",
          data: {
            journeys: [
              { id: "signup", covered: true },
              { id: "login", covered: false },
            ],
          },
        },
      ])
      const before = (await one()).setups
      expect(before.map((s) => [s.checkId, s.journeyId, s.open])).toEqual([
        ["e2e_core_journeys", "login", null],
        ["e2e_on_production", null, null],
      ])
      const made = await requestSetup(db(), {
        repo: REPO,
        checkId: "e2e_core_journeys",
        journeyId: "login",
        founderId: FOUNDER,
        dispatchMode: "label",
        now: at(60),
      })
      const after = (await one(REPO, at(60))).setups
      expect(after[0]?.open).toEqual({ itemId: made.itemId, displayId: made.displayId })
      expect(after[1]?.open).toBeNull()
    })
  })

  describe("recording results", () => {
    it("stamps probed_at with hq's clock, records who, and writes one readiness_recorded audit row", async () => {
      expect(await record([pass("one_command"), pass("preview_deploys")], at(5))).toBe(2)
      const stored = await rows(readinessResults)
      expect(stored).toHaveLength(2)
      for (const r of stored) {
        expect(r.probedAt).toEqual(at(5))
        expect(r.recordedBy).toBe("key-1")
        expect(r.repo).toBe(REPO)
      }
      const audit = (await db().select().from(policyAudit)).filter(
        (r) => r.kind === "readiness_recorded",
      )
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({ actorType: "agent", actorId: "key-1", subject: REPO })
    })

    it("a pass for feature_flags, seeded_data or source_maps is BAD_REQUEST, a partial or missing is stored, and a refused call stores and audits nothing", async () => {
      for (const id of ["feature_flags", "seeded_data", "source_maps"] as const) {
        expect(await code(record([pass("one_command"), pass(id)])), id).toBe("BAD_REQUEST")
      }
      expect(await rows(readinessResults)).toHaveLength(0)
      expect(await auditKinds()).toEqual([])
      expect(
        await record([
          { checkId: "feature_flags", status: "partial", detail: "SDK found", evidence: [] },
          { checkId: "seeded_data", status: "missing", detail: "no script", evidence: [] },
          { checkId: "source_maps", status: "unknown", detail: "cannot see", evidence: [] },
        ]),
      ).toBe(3)
    })

    it("a journey id with a space, a slash, an upper-case letter, a leading hyphen or 41 characters is BAD_REQUEST, and 40 characters is stored", async () => {
      const withJourneys = (id: string) => ({
        ...pass("e2e_core_journeys"),
        data: { journeys: [{ id, covered: false }] },
      })
      for (const bad of ["has space", "a/b", "Login", "-lead", "x".repeat(41), ""]) {
        expect(await code(record([withJourneys(bad)])), JSON.stringify(bad)).toBe("BAD_REQUEST")
      }
      expect(await rows(readinessResults)).toHaveLength(0)
      expect(await record([withJourneys("x".repeat(40))])).toBe(1)
    })

    it("journeys belong to e2e_core_journeys alone, and data holds nothing but journeys", async () => {
      const journeys = [{ id: "login", covered: true }]
      expect(await code(record([{ ...pass("one_command"), data: { journeys } }]))).toBe(
        "BAD_REQUEST",
      )
      const e2e = (data: unknown) => record([{ ...pass("e2e_core_journeys"), data: data as never }])
      expect(await code(e2e({ journeys, extra: 1 }))).toBe("BAD_REQUEST")
      expect(await code(e2e({ journeys: [{ id: "login", covered: true, note: "x" }] }))).toBe(
        "BAD_REQUEST",
      )
      expect(await code(e2e([]))).toBe("BAD_REQUEST")
      expect(await code(e2e({ journeys }))).toBe("none")
    })

    it("a malformed journeys list is BAD_REQUEST: too many, a repeated id, a covered that is not a boolean", async () => {
      const make = (journeys: unknown) =>
        record([{ ...pass("e2e_core_journeys"), data: { journeys } as never }])
      const many = Array.from({ length: JOURNEYS_MAX + 1 }, (_, i) => ({
        id: `j${i}`,
        covered: true,
      }))
      expect(await code(make(many))).toBe("BAD_REQUEST")
      expect(await code(make(many.slice(0, JOURNEYS_MAX)))).toBe("none")
      expect(
        await code(
          make([
            { id: "a", covered: true },
            { id: "a", covered: false },
          ]),
        ),
      ).toBe("BAD_REQUEST")
      expect(await code(make([{ id: "b", covered: "yes" }]))).toBe("BAD_REQUEST")
    })

    it("a repo that is not lower-case owner/name, not known to hq, or a sixth distinct repo is BAD_REQUEST", async () => {
      expect(await code(record([pass("one_command")], T0, "Acme/Web"))).toBe("BAD_REQUEST")
      expect(await code(record([pass("one_command")], T0, "acme"))).toBe("BAD_REQUEST")
      expect(await code(record([pass("one_command")], T0, "acme/web/extra"))).toBe("BAD_REQUEST")
      expect(await code(record([pass("one_command")], T0, "acme/nobody"))).toBe("BAD_REQUEST")
      expect(await rows(readinessResults)).toHaveLength(0)
      // a repo a founder asked a probe of is known
      await requestProbe(db(), { repo: "acme/asked", founderId: FOUNDER, now: T0 })
      expect(await record([pass("one_command")], T0, "acme/asked")).toBe(1)
      await record([pass("one_command")]) // acme/web
      for (const name of ["r3", "r4", "r5"]) {
        await seedItem(db(), { repo: `acme/${name}` })
        await record([pass("one_command")], T0, `acme/${name}`)
      }
      // five distinct repos have results: the sixth is refused whether a work item or a probe
      // request made it known, and a repo that already has results still records
      expect(new Set((await rows(readinessResults)).map((r) => r.repo)).size).toBe(
        READINESS_REPO_CAP,
      )
      await seedItem(db(), { repo: "acme/r6" })
      await requestProbe(db(), { repo: "acme/r7", founderId: FOUNDER, now: T0 })
      expect(await code(record([pass("one_command")], T0, "acme/r6"))).toBe("BAD_REQUEST")
      expect(await code(record([pass("one_command")], T0, "acme/r7"))).toBe("BAD_REQUEST")
      expect(await code(record([pass("preview_deploys")], at(5), "acme/asked"))).toBe("none")
    })

    it("stores the repo as it was checked: lower-case", async () => {
      await record([pass("one_command")])
      expect((await rows(readinessResults)).map((r) => r.repo)).toEqual(["acme/web"])
    })

    it("caps: detail 300 stored, 301 BAD_REQUEST; 10 evidence items of 300 stored, 11 or a 301-character item BAD_REQUEST; 1 to 10 results; no repeated check", async () => {
      const make = (o: object) => ({ ...pass("one_command"), ...o })
      expect(await code(record([make({ detail: "d".repeat(DETAIL_MAX_CHARS) })]))).toBe("none")
      expect(await code(record([make({ detail: "d".repeat(DETAIL_MAX_CHARS + 1) })]))).toBe(
        "BAD_REQUEST",
      )
      const ten = Array.from({ length: 10 }, () => "e".repeat(300))
      expect(await code(record([make({ evidence: ten })]))).toBe("none")
      expect(await code(record([make({ evidence: [...ten, "x"] })]))).toBe("BAD_REQUEST")
      expect(await code(record([make({ evidence: ["e".repeat(301)] })]))).toBe("BAD_REQUEST")
      expect(await code(record([]))).toBe("BAD_REQUEST")
      expect(await code(record([pass("one_command"), pass("one_command")]))).toBe("BAD_REQUEST")
      const eleven = READINESS_CHECKS.map((c) => ({
        checkId: c.id,
        status: "unknown" as const,
        detail: "x",
        evidence: [],
      }))
      expect(await code(record([...eleven, ...eleven.slice(0, 1)]))).toBe("BAD_REQUEST")
      expect(await code(record(eleven))).toBe("none")
      // the text is stored as given
      const stored = (await rows(readinessResults)).find((r) => r.detail.length === 300)
      expect(stored?.detail).toBe("d".repeat(300))
    })

    it("an unknown check id, an unknown status, a non-string detail and text a database cannot hold are BAD_REQUEST", async () => {
      expect(await code(record([{ ...pass("one_command"), checkId: "nope" as never }]))).toBe(
        "BAD_REQUEST",
      )
      expect(await code(record([{ ...pass("one_command"), status: "ok" as never }]))).toBe(
        "BAD_REQUEST",
      )
      expect(await code(record([{ ...pass("one_command"), detail: 5 as never }]))).toBe(
        "BAD_REQUEST",
      )
      expect(await code(record([{ ...pass("one_command"), detail: "a\u0000b" }]))).toBe(
        "BAD_REQUEST",
      )
      expect(await rows(readinessResults)).toHaveLength(0)
    })

    it("fulfils the repo's pending probe request once, at hq's clock, never before the request", async () => {
      const asked = await requestProbe(db(), { repo: REPO, founderId: FOUNDER, now: at(100) })
      expect(asked.requestedAt).toEqual(at(100))
      // results recorded before the request was made fulfil nothing
      await record([pass("one_command")], at(50))
      const pending = await db().select().from(readinessProbeRequests)
      expect(pending[0]?.fulfilledAt).toBeNull()
      expect((await one(REPO, at(60))).probeRequestedAt).toEqual(at(100))
      await record([pass("preview_deploys")], at(200))
      await record([pass("session_replay")], at(300)) // a second recording leaves the first fulfilment alone
      const done = await db().select().from(readinessProbeRequests)
      expect(done).toHaveLength(1)
      expect(done[0]?.fulfilledAt).toEqual(at(200))
      expect((await one(REPO, at(400))).probeRequestedAt).toBeNull()
    })

    it("another repo's request stays pending", async () => {
      await seedItem(db(), { repo: "acme/api" })
      await requestProbe(db(), { repo: "acme/api", founderId: FOUNDER, now: at(1) })
      await record([pass("one_command")], at(10))
      const [request] = await db().select().from(readinessProbeRequests)
      expect(request?.fulfilledAt).toBeNull()
    })
  })

  describe("probe requests", () => {
    it("lower-cases the repo, and a second request while one is pending is the same request", async () => {
      const first = await requestProbe(db(), { repo: "Acme/Web", founderId: FOUNDER, now: at(1) })
      const again = await requestProbe(db(), { repo: "acme/web", founderId: "f2", now: at(99) })
      expect(again.requestedAt).toEqual(first.requestedAt)
      const stored = await db().select().from(readinessProbeRequests)
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatchObject({ repo: "acme/web", requestedBy: FOUNDER })
    })

    it("a request after the last one was fulfilled is a new request", async () => {
      await requestProbe(db(), { repo: REPO, founderId: FOUNDER, now: at(1) })
      await record([pass("one_command")], at(2))
      const next = await requestProbe(db(), { repo: REPO, founderId: FOUNDER, now: at(3) })
      expect(next.requestedAt).toEqual(at(3))
      expect(await db().select().from(readinessProbeRequests)).toHaveLength(2)
    })

    it("a repo that is not owner/name is BAD_REQUEST", async () => {
      expect(await code(requestProbe(db(), { repo: "nope", founderId: FOUNDER, now: T0 }))).toBe(
        "BAD_REQUEST",
      )
    })
  })

  describe("attestations", () => {
    it("lasts 30 days from hq's clock, stores the repo lower-cased and the founder, and writes one readiness_attested audit row", async () => {
      const reply = await attest("one_command", at(10), "Acme/Web", "  I ran it twice  ")
      expect(reply.expiresAt).toEqual(at(10 + 30 * DAY))
      const [row] = await db().select().from(readinessAttestations)
      expect(row).toMatchObject({
        repo: "acme/web",
        checkId: "one_command",
        note: "I ran it twice",
        attestedBy: FOUNDER,
        attestedAt: at(10),
        expiresAt: at(10 + 30 * DAY),
      })
      expect(row && row.expiresAt > row.attestedAt).toBe(true)
      const audit = (await db().select().from(policyAudit)).filter(
        (r) => r.kind === "readiness_attested",
      )
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({ actorType: "founder", actorId: FOUNDER, subject: REPO })
    })

    it("a check that cannot be attested (e2e_core_journeys) is BAD_REQUEST, as are an empty note, a 301-character note, an unknown check and an unknown repo", async () => {
      expect(await code(attest("e2e_core_journeys"))).toBe("BAD_REQUEST")
      expect(await code(attest("one_command", T0, REPO, "   "))).toBe("BAD_REQUEST")
      expect(await code(attest("one_command", T0, REPO, "n".repeat(301)))).toBe("BAD_REQUEST")
      expect(await code(attest("one_command", T0, REPO, "n".repeat(300)))).toBe("none")
      expect(await code(attest("nope" as never))).toBe("BAD_REQUEST")
      expect(await code(attest("one_command", T0, "acme/nobody"))).toBe("BAD_REQUEST")
      expect(await db().select().from(readinessAttestations)).toHaveLength(1)
    })

    it("a later attestation renews, and the newest is the one read", async () => {
      await attest("one_command", T0)
      await attest("one_command", at(20 * DAY))
      expect((await checkOf("one_command", REPO, at(40 * DAY))).source).toBe("attested")
      expect((await checkOf("one_command", REPO, at(51 * DAY))).source).toBe("none")
    })
  })

  describe("setup requests", () => {
    const e2e = (o: object = {}) => ({
      repo: REPO,
      checkId: "e2e_core_journeys" as const,
      journeyId: "login",
      founderId: FOUNDER,
      dispatchMode: "label" as const,
      now: at(60),
      ...o,
    })
    const seedJourneys = () =>
      record(
        [
          {
            ...pass("e2e_core_journeys"),
            status: "partial",
            data: {
              journeys: [
                { id: "login", covered: false },
                { id: "signup", covered: false },
              ],
            },
          },
        ],
        T0,
      )

    it("in label mode creates the item and the setup row only: started false, dispatch label, the brief, no attempt; the item's class is readiness_setup", async () => {
      await seedJourneys()
      const before = (await db().select().from(attempts)).length
      const reply = await requestSetup(db(), e2e())
      expect(reply).toMatchObject({ started: false, dispatch: "label" })
      expect(reply.displayId).toMatch(/^FAC-\d+$/)
      expect((await db().select().from(attempts)).length).toBe(before)
      // the door was never asked: not even a refused request leaves an event on the item
      const events = await db()
        .select()
        .from(workItemEvents)
        .where(eq(workItemEvents.itemId, reply.itemId))
      expect(events.map((e) => e.kind)).not.toContain("attempt_requested")
      const [item] = await db().select().from(workItems).where(eq(workItems.id, reply.itemId))
      expect(item).toMatchObject({
        title: "Readiness setup: e2e tests on core journeys",
        repo: REPO,
        source: "manual",
        state: "triage",
      })
      expect(await signalClassOf(db(), { id: reply.itemId, source: "manual" })).toBe(
        "readiness_setup",
      )
      const [setup] = await db().select().from(readinessSetups)
      expect(setup).toMatchObject({
        repo: REPO,
        checkId: "e2e_core_journeys",
        journeyId: "login",
        itemId: reply.itemId,
        createdBy: FOUNDER,
        createdAt: at(60),
      })
      expect((await auditKinds()).filter((k) => k === "setup_requested")).toHaveLength(1)
    })

    it("the brief in label mode names the agent:build label and says that creating the item starts nothing; the item's own text is exactly the static brief", async () => {
      await seedJourneys()
      const reply = await requestSetup(db(), e2e())
      const stat = SETUP_BRIEFS.e2e_core_journeys?.("login") ?? "missing"
      expect(reply.brief).toContain(stat)
      expect(reply.brief).toContain("agent:build")
      expect(reply.brief).toMatch(/starts nothing/i)
      expect(reply.message).toMatch(/starts nothing/i)
      const [signal] = await db().select().from(signals).where(eq(signals.itemId, reply.itemId))
      expect(signal?.payload).toEqual({ body: stat })
    })

    it("in claim mode it also requests an investigate attempt as the founder through the door, with the brief as its instructions", async () => {
      await seedJourneys()
      const reply = await requestSetup(db(), e2e({ dispatchMode: "claim" }))
      expect(reply).toMatchObject({ started: true, dispatch: "claim", message: null })
      const [attempt] = await db().select().from(attempts).where(eq(attempts.itemId, reply.itemId))
      expect(attempt).toMatchObject({
        kind: "investigate",
        status: "requested",
        requestedBy: FOUNDER,
        instructions: SETUP_BRIEFS.e2e_core_journeys?.("login"),
      })
      expect(reply.brief).toBe(SETUP_BRIEFS.e2e_core_journeys?.("login"))
    })

    it("a pause refuses the claim-mode attempt: the item and the setup row stay, started is false with the message, and no attempt exists", async () => {
      await seedJourneys()
      await pauseAgents(db(), { founderId: FOUNDER, now: at(30) })
      const reply = await requestSetup(db(), e2e({ dispatchMode: "claim" }))
      expect(reply.started).toBe(false)
      expect(reply.message).toMatch(/paused/i)
      expect(await db().select().from(readinessSetups)).toHaveLength(1)
      expect(await db().select().from(attempts)).toHaveLength(0)
      const [item] = await db().select().from(workItems).where(eq(workItems.id, reply.itemId))
      expect(item).toBeDefined()
    })

    it("in label mode a pause changes nothing: the same reply", async () => {
      await seedJourneys()
      await pauseAgents(db(), { founderId: FOUNDER, now: at(30) })
      const reply = await requestSetup(db(), e2e())
      expect(reply).toMatchObject({ started: false, dispatch: "label" })
    })

    it("a second open setup for the same check and journey is CONFLICT; a stopped item, another journey and another check are allowed", async () => {
      await seedJourneys()
      const first = await requestSetup(db(), e2e())
      expect(await code(requestSetup(db(), e2e({ now: at(61) })))).toBe("CONFLICT")
      expect(await db().select().from(readinessSetups)).toHaveLength(1)
      expect(await code(requestSetup(db(), e2e({ journeyId: "signup" })))).toBe("none")
      expect(
        await code(
          requestSetup(db(), {
            ...e2e({ checkId: "e2e_on_production" }),
            journeyId: undefined,
          }),
        ),
      ).toBe("none")
      await forceState(db(), first.itemId, "stopped", at(70))
      expect(await code(requestSetup(db(), e2e({ now: at(80) })))).toBe("none")
      expect(await db().select().from(readinessSetups)).toHaveLength(4)
    })

    it("a done item also frees the slot, a reopened one holds it", async () => {
      await seedJourneys()
      const first = await requestSetup(db(), e2e())
      await forceState(db(), first.itemId, "reopened", at(70))
      expect(await code(requestSetup(db(), e2e({ now: at(71) })))).toBe("CONFLICT")
      await forceState(db(), first.itemId, "done", at(72))
      expect(await code(requestSetup(db(), e2e({ now: at(73) })))).toBe("none")
    })

    it("a setup with no journey compares as one key: a second one for e2e_on_production is CONFLICT, and a journey id on it is BAD_REQUEST", async () => {
      const prod = (o: object = {}) => ({
        repo: REPO,
        checkId: "e2e_on_production" as const,
        founderId: FOUNDER,
        dispatchMode: "label" as const,
        now: at(60),
        ...o,
      })
      await requestSetup(db(), prod())
      expect(await code(requestSetup(db(), prod({ journeyId: null })))).toBe("CONFLICT")
      expect(await code(requestSetup(db(), prod({ journeyId: "login" })))).toBe("BAD_REQUEST")
      expect(await db().select().from(readinessSetups)).toHaveLength(1)
    })

    it("refuses a check with no setup brief, a missing journey, a bad slug, a journey not in the latest results and an unknown repo (BAD_REQUEST) and creates nothing", async () => {
      await seedJourneys()
      const items = (await db().select().from(workItems)).length
      for (const bad of [
        e2e({ checkId: "preview_deploys", journeyId: undefined }),
        e2e({ journeyId: undefined }),
        e2e({ journeyId: null }),
        e2e({ journeyId: "Has Space" }),
        e2e({ journeyId: "a/b" }),
        e2e({ journeyId: "x".repeat(41) }),
        e2e({ journeyId: "checkout" }),
        e2e({ repo: "acme/nobody" }),
        e2e({ checkId: "nope" }),
      ]) {
        expect(await code(requestSetup(db(), bad as never)), JSON.stringify(bad)).toBe(
          "BAD_REQUEST",
        )
      }
      expect((await db().select().from(workItems)).length).toBe(items)
      expect(await db().select().from(readinessSetups)).toHaveLength(0)
    })

    it("a journey is judged by the LATEST results: once a newer result drops it, it is refused", async () => {
      await seedJourneys()
      await record(
        [{ ...pass("e2e_core_journeys"), data: { journeys: [{ id: "signup", covered: false }] } }],
        at(30),
      )
      expect(await code(requestSetup(db(), e2e()))).toBe("BAD_REQUEST")
      expect(await code(requestSetup(db(), e2e({ journeyId: "signup" })))).toBe("none")
    })

    it("lower-cases the repo it stores", async () => {
      await seedJourneys()
      await requestSetup(db(), e2e({ repo: "Acme/WEB" }))
      expect((await db().select().from(readinessSetups))[0]?.repo).toBe("acme/web")
    })

    it("the setup's open check reads only items of its own repo, check and journey", async () => {
      await seedJourneys()
      await seedItem(db(), { repo: "acme/api" })
      await requestProbe(db(), { repo: "acme/api", founderId: FOUNDER, now: T0 })
      await record(
        [{ ...pass("e2e_core_journeys"), data: { journeys: [{ id: "login", covered: false }] } }],
        T0,
        "acme/api",
      )
      await requestSetup(db(), e2e())
      expect(await code(requestSetup(db(), e2e({ repo: "acme/api" })))).toBe("none")
      expect(
        (
          await db()
            .select()
            .from(readinessSetups)
            .where(and(eq(readinessSetups.repo, "acme/api")))
        ).length,
      ).toBe(1)
    })
  })
})
