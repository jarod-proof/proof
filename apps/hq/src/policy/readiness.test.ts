import { AppError } from "@proof/errors"
import { describe, expect, it } from "vitest"

import {
  ATTESTATION_DAYS,
  JOURNEY_ID_PATTERN,
  PARTIAL_ONLY_CHECKS,
  PROBE_FRESH_DAYS,
} from "./constants"
import { FOUNDER_DECISIONS } from "./founder-decisions"
import {
  computeUnlocks,
  effectiveStatus,
  READINESS_CHECKS,
  READINESS_GROUPS,
  SETUP_BRIEFS,
  setupPathRefusal,
  suggestSetups,
  unlockStatuses,
} from "./readiness"
import type { AttestationFacts, FounderDecisions, ProbeStatus, ReadinessCheckId } from "./types"

const NOW = new Date("2026-11-25T12:00:00.000Z")
const DAY = 86_400_000
const ago = (days: number) => new Date(NOW.getTime() - days * DAY)
const ahead = (days: number) => new Date(NOW.getTime() + days * DAY)

const IDS = READINESS_CHECKS.map((c) => c.id)
const att = (daysOld: number): AttestationFacts => ({
  attestedAt: ago(daysOld),
  expiresAt: ahead(ATTESTATION_DAYS - daysOld),
})
type Eff = { status: ProbeStatus; source: "probe" | "attested" | "none" }
const allEffective = (over: Partial<Record<ReadinessCheckId, Eff>> = {}) =>
  Object.fromEntries(
    IDS.map((id) => [id, over[id] ?? { status: "pass", source: "probe" }]),
  ) as Record<ReadinessCheckId, Eff>
const noAttestations = () =>
  Object.fromEntries(IDS.map((id) => [id, null])) as Record<
    ReadinessCheckId,
    AttestationFacts | null
  >
const attestations = (ids: ReadinessCheckId[], daysOld = 2) => {
  const r = noAttestations()
  for (const id of ids) r[id] = att(daysOld)
  return r
}

describe("the pinned readiness vocabulary", () => {
  it("has four groups and ten checks, as the mock names them", () => {
    expect(READINESS_GROUPS).toEqual(["reproduce", "detect", "verify", "undo"])
    expect(READINESS_CHECKS.map((c) => [c.id, c.group, c.probe, c.attestable])).toEqual([
      ["preview_deploys", "reproduce", "github_deployments", true],
      ["seeded_data", "reproduce", "repo_files", true],
      ["one_command", "reproduce", "repo_files", true],
      ["source_maps", "detect", "sentry", true],
      ["release_tracking", "detect", "sentry", true],
      ["session_replay", "detect", "posthog", true],
      ["e2e_core_journeys", "verify", "repo_files", false],
      ["e2e_on_production", "verify", "github_actions", true],
      ["feature_flags", "undo", "repo_files", true],
      ["revert_rollback", "undo", "github_actions", true],
    ])
    expect(READINESS_CHECKS.map((c) => c.name)).toEqual([
      "Preview deploy for every PR",
      "Seeded test data and accounts",
      "One-command run and test",
      "Source maps uploaded to Sentry",
      "Release tracking on every deploy",
      "Session replay in PostHog",
      "e2e tests on core journeys",
      "e2e suite run against production on a schedule",
      "Feature flags for risky changes",
      "One-command revert and rollback",
    ])
    for (const c of READINESS_CHECKS) expect(c.detail.length).toBeGreaterThan(10)
  })

  it("the partial-only checks are the three no probe can fully prove", () => {
    expect([...PARTIAL_ONLY_CHECKS]).toEqual(["feature_flags", "seeded_data", "source_maps"])
  })

  it("the windows are 30 days of attestation and 7 of probe freshness", () => {
    expect(ATTESTATION_DAYS).toBe(30)
    expect(PROBE_FRESH_DAYS).toBe(7)
  })
})

describe("effectiveStatus", () => {
  it("a pass probe 3 days old beats an attestation", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "pass", probedAt: ago(3) }, att(1), NOW),
    ).toEqual({ status: "pass", source: "probe" })
  })

  it("a missing probe 3 days old beats an attestation", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "missing", probedAt: ago(3) }, att(1), NOW),
    ).toEqual({ status: "missing", source: "probe" })
  })

  it("a partial probe plus a fresh attestation is pass, attested", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "partial", probedAt: ago(1) }, att(1), NOW),
    ).toEqual({ status: "pass", source: "attested" })
  })

  it("an unknown probe plus a fresh attestation is pass, attested", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "unknown", probedAt: ago(1) }, att(1), NOW),
    ).toEqual({ status: "pass", source: "attested" })
  })

  it("an attestation 31 days old is ignored", () => {
    const old: AttestationFacts = { attestedAt: ago(31), expiresAt: ago(1) }
    expect(effectiveStatus("preview_deploys", null, old, NOW)).toEqual({
      status: "unknown",
      source: "none",
    })
    expect(
      effectiveStatus("preview_deploys", { status: "partial", probedAt: ago(1) }, old, NOW),
    ).toEqual({ status: "partial", source: "probe" })
  })

  it("an attestation is ignored exactly at its expiry and honoured a moment before", () => {
    const edge: AttestationFacts = { attestedAt: ago(30), expiresAt: NOW }
    expect(effectiveStatus("preview_deploys", null, edge, NOW).source).toBe("none")
    const before: AttestationFacts = { attestedAt: ago(30), expiresAt: new Date(NOW.getTime() + 1) }
    expect(effectiveStatus("preview_deploys", null, before, NOW)).toEqual({
      status: "pass",
      source: "attested",
    })
  })

  it("a probe exactly 7 days old is fresh and one a millisecond older is stale", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "pass", probedAt: ago(7) }, null, NOW),
    ).toEqual({
      status: "pass",
      source: "probe",
    })
    expect(
      effectiveStatus(
        "preview_deploys",
        { status: "pass", probedAt: new Date(ago(7).getTime() - 1) },
        null,
        NOW,
      ),
    ).toEqual({ status: "partial", source: "probe" })
  })

  it("a 9 day old probe pass is partial", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "pass", probedAt: ago(9) }, null, NOW),
    ).toEqual({
      status: "partial",
      source: "probe",
    })
  })

  it("a stale pass beaten by a fresh attestation is pass, attested; a stale missing stays missing without one", () => {
    expect(
      effectiveStatus("preview_deploys", { status: "pass", probedAt: ago(9) }, att(1), NOW),
    ).toEqual({
      status: "pass",
      source: "attested",
    })
    expect(
      effectiveStatus("preview_deploys", { status: "missing", probedAt: ago(9) }, null, NOW),
    ).toEqual({
      status: "missing",
      source: "probe",
    })
    expect(
      effectiveStatus("preview_deploys", { status: "missing", probedAt: ago(9) }, att(1), NOW),
    ).toEqual({
      status: "pass",
      source: "attested",
    })
  })

  it("nothing is unknown, none", () => {
    expect(effectiveStatus("preview_deploys", null, null, NOW)).toEqual({
      status: "unknown",
      source: "none",
    })
  })

  it("an attestation alone passes an attestable check and never a check no one may attest", () => {
    expect(effectiveStatus("feature_flags", null, att(1), NOW)).toEqual({
      status: "pass",
      source: "attested",
    })
    expect(effectiveStatus("e2e_core_journeys", null, att(1), NOW)).toEqual({
      status: "unknown",
      source: "none",
    })
    expect(
      effectiveStatus("e2e_core_journeys", { status: "partial", probedAt: ago(1) }, att(1), NOW),
    ).toEqual({ status: "partial", source: "probe" })
  })

  it("an unreadable date is no evidence, never a pass", () => {
    const broken = new Date(Number.NaN)
    expect(
      effectiveStatus("preview_deploys", { status: "pass", probedAt: broken }, null, NOW).status,
    ).not.toBe("pass")
    expect(
      effectiveStatus("preview_deploys", null, { attestedAt: broken, expiresAt: broken }, NOW),
    ).toEqual({ status: "unknown", source: "none" })
  })
})

describe("unlockStatuses (the undo checks read the attestation directly)", () => {
  const status = (
    effective: Record<ReadinessCheckId, Eff>,
    atts: Record<ReadinessCheckId, AttestationFacts | null>,
  ) => unlockStatuses(effective, atts, NOW)

  it("a probe-sourced pass of the undo checks with no attestation reads partial", () => {
    const s = status(allEffective(), noAttestations())
    expect(s.feature_flags).toBe("partial")
    expect(s.revert_rollback).toBe("partial")
  })

  it("an agent-sourced pass reads partial too: the source is not the point", () => {
    const s = status(
      allEffective({ feature_flags: { status: "pass", source: "probe" } }),
      noAttestations(),
    )
    expect(s.feature_flags).toBe("partial")
  })

  it("a non-expired attestation reads pass while a fresh probe pass is also present", () => {
    const s = status(allEffective(), attestations(["feature_flags", "revert_rollback"]))
    expect(s.feature_flags).toBe("pass")
    expect(s.revert_rollback).toBe("pass")
  })

  it("an attestation reads pass over a partial probe, and over no evidence", () => {
    const s = status(
      allEffective({
        feature_flags: { status: "partial", source: "probe" },
        revert_rollback: { status: "unknown", source: "none" },
      }),
      attestations(["feature_flags", "revert_rollback"]),
    )
    expect(s.feature_flags).toBe("pass")
    expect(s.revert_rollback).toBe("pass")
  })

  it("an attestation 31 days old reads as no attestation", () => {
    const old: AttestationFacts = { attestedAt: ago(31), expiresAt: ago(1) }
    const a = noAttestations()
    a.revert_rollback = old
    expect(status(allEffective(), a).revert_rollback).toBe("partial")
    expect(
      status(allEffective({ revert_rollback: { status: "unknown", source: "none" } }), a)
        .revert_rollback,
    ).toBe("unknown")
  })

  it("an attestation at its expiry is no attestation", () => {
    const a = noAttestations()
    a.feature_flags = { attestedAt: ago(30), expiresAt: NOW }
    expect(status(allEffective(), a).feature_flags).toBe("partial")
  })

  it("a fresh probe missing stays missing whatever is attested: readiness only clamps", () => {
    const s = status(
      allEffective({ revert_rollback: { status: "missing", source: "probe" } }),
      attestations(["feature_flags", "revert_rollback"]),
    )
    expect(s.revert_rollback).toBe("missing")
    expect(s.feature_flags).toBe("pass")
  })

  it("every other check reads effective as is, an attestation included", () => {
    const effective = allEffective({
      one_command: { status: "partial", source: "probe" },
      e2e_core_journeys: { status: "partial", source: "probe" },
      e2e_on_production: { status: "missing", source: "probe" },
      session_replay: { status: "unknown", source: "none" },
    })
    const s = status(
      effective,
      attestations(["one_command", "e2e_on_production", "session_replay"]),
    )
    expect(s.one_command).toBe("partial")
    expect(s.e2e_core_journeys).toBe("partial")
    expect(s.e2e_on_production).toBe("missing")
    expect(s.session_replay).toBe("unknown")
    expect(s.preview_deploys).toBe("pass")
  })

  it("an effective attested pass without an attestation row still reads partial: the row is the evidence", () => {
    const s = status(
      allEffective({ feature_flags: { status: "pass", source: "attested" } }),
      noAttestations(),
    )
    expect(s.feature_flags).toBe("partial")
  })
})

describe("computeUnlocks on the mock's data", () => {
  const journeys = [
    { id: "signup", covered: true },
    { id: "checkout", covered: true },
    { id: "search", covered: true },
    { id: "invoice-export", covered: false },
    { id: "billing-settings", covered: false },
  ]
  const mock = (
    over: Partial<Record<ReadinessCheckId, Eff>> = {},
    attested = ["feature_flags", "revert_rollback"] as ReadinessCheckId[],
  ) => {
    const effective = allEffective({
      e2e_core_journeys: { status: "partial", source: "probe" },
      e2e_on_production: { status: "missing", source: "probe" },
      ...over,
    })
    return unlockStatuses(effective, attestations(attested), NOW)
  }

  it("observe and open_pr reached, tier 3 reached, tier 2 partial 3 of 5, auto-merge rows blocked", () => {
    const rows = computeUnlocks(mock(), journeys, FOUNDER_DECISIONS)
    expect(rows.map((r) => [r.level, r.state])).toEqual([
      ["observe", "reached"],
      ["open_pr", "reached"],
      ["auto_merge_tier3", "reached"],
      ["auto_merge_tier2", "partial"],
    ])
    expect(rows[3]?.journeys).toEqual({ covered: 3, total: 5 })
    expect(rows[0]?.blockedByDecision).toBe(false)
    expect(rows[1]?.blockedByDecision).toBe(false)
    expect(rows[2]?.blockedByDecision).toBe(true)
    expect(rows[3]?.blockedByDecision).toBe(true)
    expect(rows[2]?.missing).toEqual([])
    expect(rows[3]?.missing).toEqual(["e2e_core_journeys"])
    for (const r of rows) expect(r.needs.length).toBeGreaterThan(5)
  })

  it("without an attestation tier 3 is locked, naming what is missing", () => {
    const rows = computeUnlocks(mock({}, []), journeys, FOUNDER_DECISIONS)
    expect(rows[2]).toMatchObject({
      level: "auto_merge_tier3",
      state: "locked",
      missing: ["feature_flags", "revert_rollback"],
    })
    expect(rows[3]?.state).toBe("locked")
  })

  it("with revert_rollback missing tier 3 and tier 2 are locked", () => {
    const rows = computeUnlocks(
      mock({ revert_rollback: { status: "missing", source: "probe" } }),
      journeys,
      FOUNDER_DECISIONS,
    )
    expect(rows[2]).toMatchObject({ state: "locked", missing: ["revert_rollback"] })
    expect(rows[3]?.state).toBe("locked")
    expect(rows[3]?.missing).toContain("revert_rollback")
  })

  it("tier 3 is never partial: one undo check passing is still locked", () => {
    const rows = computeUnlocks(mock({}, ["feature_flags"]), journeys, FOUNDER_DECISIONS)
    expect(rows[2]?.state).toBe("locked")
  })

  it("tier 2 is reached only when every journey is covered and e2e_core_journeys passes", () => {
    const all = journeys.map((j) => ({ ...j, covered: true }))
    const rows = computeUnlocks(
      mock({ e2e_core_journeys: { status: "pass", source: "probe" } }),
      all,
      FOUNDER_DECISIONS,
    )
    expect(rows[3]).toMatchObject({
      state: "reached",
      journeys: { covered: 5, total: 5 },
      missing: [],
    })
    // a status that is not pass holds it back whatever the journey data says
    const partial = computeUnlocks(mock(), all, FOUNDER_DECISIONS)
    expect(partial[3]?.state).toBe("partial")
    const missing = computeUnlocks(
      mock({ e2e_core_journeys: { status: "missing", source: "probe" } }),
      all,
      FOUNDER_DECISIONS,
    )
    expect(missing[3]?.state).toBe("locked")
  })

  it("tier 2 with no journeys or none covered is locked", () => {
    expect(computeUnlocks(mock(), [], FOUNDER_DECISIONS)[3]).toMatchObject({
      state: "locked",
      journeys: null,
    })
    const none = journeys.map((j) => ({ ...j, covered: false }))
    expect(computeUnlocks(mock(), none, FOUNDER_DECISIONS)[3]).toMatchObject({
      state: "locked",
      journeys: { covered: 0, total: 5 },
    })
  })

  it("tier 2 is blocked by decision even where the decisions allow auto-merge; tier 3 follows the decision", () => {
    const allow: FounderDecisions = {
      ...FOUNDER_DECISIONS,
      autoMerge: { allowed: true, tiers: ["tier3"] },
    }
    const rows = computeUnlocks(mock(), journeys, allow)
    expect(rows[2]?.blockedByDecision).toBe(false)
    expect(rows[3]?.blockedByDecision).toBe(true)
    const noTiers: FounderDecisions = { ...allow, autoMerge: { allowed: true, tiers: [] } }
    expect(computeUnlocks(mock(), journeys, noTiers)[2]?.blockedByDecision).toBe(true)
  })

  it("a fresh revert probe pass beside an attestation still reaches tier 3", () => {
    const effective = allEffective({ revert_rollback: { status: "pass", source: "probe" } })
    const s = unlockStatuses(effective, attestations(["feature_flags", "revert_rollback"]), NOW)
    expect(computeUnlocks(s, [], FOUNDER_DECISIONS)[2]?.state).toBe("reached")
  })
})

describe("suggestSetups", () => {
  const journeys = [
    { id: "signup", covered: true },
    { id: "invoice-export", covered: false },
    { id: "billing-settings", covered: false },
  ]
  const statuses = (over: Partial<Record<ReadinessCheckId, ProbeStatus>> = {}) =>
    Object.fromEntries(IDS.map((id) => [id, over[id] ?? "pass"])) as Record<
      ReadinessCheckId,
      ProbeStatus
    >

  it("one entry per uncovered journey plus the production run, and none for seeded_data", () => {
    const out = suggestSetups(
      statuses({
        e2e_core_journeys: "partial",
        e2e_on_production: "missing",
        seeded_data: "missing",
      }),
      journeys,
    )
    expect(out).toEqual([
      {
        checkId: "e2e_core_journeys",
        journeyId: "invoice-export",
        title: "Add an e2e test for the invoice-export journey",
      },
      {
        checkId: "e2e_core_journeys",
        journeyId: "billing-settings",
        title: "Add an e2e test for the billing-settings journey",
      },
      {
        checkId: "e2e_on_production",
        journeyId: null,
        title: "Run the e2e suite against production on a schedule",
      },
    ])
    expect(out.some((s) => s.checkId === "seeded_data")).toBe(false)
  })

  it("nothing to suggest when everything passes", () => {
    expect(
      suggestSetups(
        statuses(),
        journeys.map((j) => ({ ...j, covered: true })),
      ),
    ).toEqual([])
  })

  it("a journey id off the slug pattern is never suggested", () => {
    const out = suggestSetups(statuses(), [
      { id: "Bad Id; rm -rf", covered: false },
      { id: "ok-id", covered: false },
    ])
    expect(out.map((s) => s.journeyId)).toEqual(["ok-id"])
  })

  it("the production run is suggested when it is partial or unknown, not when it passes", () => {
    for (const s of ["partial", "unknown", "missing"] as const) {
      expect(suggestSetups(statuses({ e2e_on_production: s }), []).map((x) => x.checkId)).toEqual([
        "e2e_on_production",
      ])
    }
    expect(suggestSetups(statuses({ e2e_on_production: "pass" }), [])).toEqual([])
  })
})

describe("SETUP_BRIEFS", () => {
  it("covers the two checks a setup agent may close", () => {
    expect(Object.keys(SETUP_BRIEFS).sort()).toEqual(["e2e_core_journeys", "e2e_on_production"])
  })

  it("every brief is static text that names the check, opens a pull request only and asks for no workflow write", () => {
    const check = (id: ReadinessCheckId) => READINESS_CHECKS.find((c) => c.id === id)?.name ?? ""
    for (const [id, make] of Object.entries(SETUP_BRIEFS) as [
      ReadinessCheckId,
      (j: string | null) => string,
    ][]) {
      const text = make(id === "e2e_core_journeys" ? "invoice-export" : null)
      expect(typeof text).toBe("string")
      expect(text).toContain(check(id))
      expect(text.toLowerCase()).toContain("open a pull request only")
      expect(text).not.toContain(".github")
      expect(text.toLowerCase()).toContain("do not merge")
    }
  })

  it("the production run's brief says the workflow text goes in the PR description for a founder to place", () => {
    const text = SETUP_BRIEFS.e2e_on_production?.(null) ?? ""
    expect(text.toLowerCase()).toContain("pull request description")
    expect(text.toLowerCase()).toContain("a founder")
    expect(text.toLowerCase()).toContain("place")
  })

  it("the journey brief names the journey slug and refuses anything off the pattern", () => {
    const make = SETUP_BRIEFS.e2e_core_journeys
    expect(make?.("invoice-export")).toContain("invoice-export")
    for (const bad of [null, "", "Invoice", "-lead", "a b", "a/b", "x".repeat(41), "a;b", "../x"]) {
      expect(() => make?.(bad), String(bad)).toThrow(AppError)
    }
    expect(make?.("x".repeat(40))).toContain("x".repeat(40))
  })

  it("the slug pattern is the one the plan pins", () => {
    expect(JOURNEY_ID_PATTERN.source).toBe("^[a-z0-9][a-z0-9-]{0,39}$")
  })
})

describe("setupPathRefusal", () => {
  it("refuses workflow, env, key and secret paths with a message naming the path", () => {
    for (const p of [
      ".github/workflows/x.yml",
      ".github/actions/a/action.yml",
      ".env.local",
      "deploy/key.pem",
      "lib/client-secret.ts",
    ]) {
      expect(setupPathRefusal([p]), p).toContain(p)
    }
  })

  it("accepts ordinary files and Tier 1 paths that are gated at merge, not forbidden in a PR", () => {
    expect(setupPathRefusal(["docs/readiness.md", "packages/auth/src/a.ts"])).toBeNull()
    expect(setupPathRefusal([])).toBeNull()
  })

  it("returns the first offending path", () => {
    expect(setupPathRefusal(["README.md", ".env", ".github/a.yml"])).toContain(".env")
    expect(setupPathRefusal(["README.md", ".env", ".github/a.yml"])).not.toContain(".github")
  })

  it("a path spelled to dodge the globs is refused too", () => {
    for (const p of [
      "./.github/workflows/x.yml",
      ".github/../.github/a.yml",
      "a//b",
      "/etc/x",
      "a\\b",
    ]) {
      expect(setupPathRefusal([p]), p).not.toBeNull()
    }
  })
})
