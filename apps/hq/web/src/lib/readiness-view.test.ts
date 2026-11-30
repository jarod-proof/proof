import { describe, expect, it } from "vitest"

import { PROBE_FRESH_DAYS } from "../../../src/policy/constants"
import { unlockFixture } from "../test/fixtures"
import { daysAgo, hoursAgo, NOW, readinessWith } from "../test/readiness-fixtures"
import {
  biggestGap,
  freshMissing,
  probeIsStale,
  STALE_AFTER_HOURS,
  staticBrief,
  unlockedLevel,
} from "./readiness-view"

const check = (id: string, over = {}) =>
  readinessWith({ [id]: over })
    .groups.flatMap((g) => g.checks)
    .find((c) => c.id === id)!

describe("probeIsStale", () => {
  it("is 26 hours: 25 hours is not stale, 27 hours is, and exactly 26 is not", () => {
    expect(STALE_AFTER_HOURS).toBe(26)
    expect(probeIsStale(hoursAgo(25), NOW)).toBe(false)
    expect(probeIsStale(hoursAgo(26), NOW)).toBe(false)
    expect(probeIsStale(hoursAgo(27), NOW)).toBe(true)
  })

  it("never calls a probe from the future stale", () => {
    expect(probeIsStale(hoursAgo(-3), NOW)).toBe(false)
  })
})

describe("freshMissing: hq's own rule for when a probe's missing beats an attestation", () => {
  it("is a probe-sourced missing at most PROBE_FRESH_DAYS old (the comparator is <=)", () => {
    expect(PROBE_FRESH_DAYS).toBe(7)
    expect(
      freshMissing(
        check("source_maps", { status: "missing", source: "probe", probedAt: daysAgo(3) }),
        NOW,
      ),
    ).toBe(true)
    expect(
      freshMissing(
        check("source_maps", { status: "missing", source: "probe", probedAt: daysAgo(7) }),
        NOW,
      ),
    ).toBe(true)
    expect(
      freshMissing(
        check("source_maps", { status: "missing", source: "probe", probedAt: daysAgo(8) }),
        NOW,
      ),
    ).toBe(false)
  })

  it("is not true for partial, unknown, a pass, or a result nothing probed", () => {
    for (const status of ["partial", "unknown", "pass"] as const) {
      expect(
        freshMissing(check("source_maps", { status, source: "probe", probedAt: daysAgo(1) }), NOW),
      ).toBe(false)
    }
    expect(freshMissing(check("source_maps"), NOW)).toBe(false)
    expect(
      freshMissing(
        check("source_maps", { status: "missing", source: "probe", probedAt: null }),
        NOW,
      ),
    ).toBe(false)
  })

  it("is not true for a missing that is not from a probe", () => {
    expect(
      freshMissing(
        check("source_maps", { status: "missing", source: "none", probedAt: daysAgo(1) }),
        NOW,
      ),
    ).toBe(false)
  })
})

describe("staticBrief", () => {
  const STATIC = "Open a pull request only.\nClose the readiness gap."
  it("keeps what comes before the line of three dashes and drops the founder note after it", () => {
    const note = "Creating this item starts nothing. Open a GitHub issue with the brief above."
    expect(staticBrief(`${STATIC}\n\n---\n${note}`)).toBe(STATIC)
  })

  it("keeps a brief that has no note (claim mode) as it is", () => {
    expect(staticBrief(STATIC)).toBe(STATIC)
  })

  it("cuts at the first dashes line, however many follow, and never keeps text after it", () => {
    expect(staticBrief(`${STATIC}\n---\nfirst\n---\nsecond`)).toBe(STATIC)
  })

  it("does not cut at dashes inside a line", () => {
    expect(staticBrief("a --- b\nc")).toBe("a --- b\nc")
  })
})

describe("unlockedLevel: what the Autonomy unlocked tile may name", () => {
  const rows = [
    unlockFixture({ level: "observe" }),
    unlockFixture({ level: "open_pr", state: "reached" }),
    unlockFixture({ level: "auto_merge_tier3", state: "reached", blockedByDecision: true }),
    unlockFixture({ level: "auto_merge_tier2", state: "locked", blockedByDecision: true }),
  ]

  it("names Open PR when the Tier 3 row is reached but blocked by a founder decision", () => {
    expect(unlockedLevel(rows)?.level).toBe("open_pr")
  })

  it("names an auto-merge row only when it is reached and not blocked by a decision", () => {
    const open = rows.map((r) =>
      r.level === "auto_merge_tier3" ? { ...r, blockedByDecision: false } : r,
    )
    expect(unlockedLevel(open)?.level).toBe("auto_merge_tier3")
  })

  it("ranks by level, not by the order hq lists the rows in (shuffled rows name the same level)", () => {
    const open = rows.map((r) =>
      r.level === "auto_merge_tier3" ? { ...r, blockedByDecision: false } : r,
    )
    for (const order of [
      [3, 2, 1, 0],
      [2, 0, 3, 1],
      [1, 3, 0, 2],
    ]) {
      const shuffled = order.map((i) => open[i] as (typeof open)[number])
      expect(unlockedLevel(shuffled)?.level).toBe("auto_merge_tier3")
      const blocked = order.map((i) => rows[i] as (typeof rows)[number])
      expect(unlockedLevel(blocked)?.level).toBe("open_pr")
    }
  })

  it("names nothing when hq lists nothing reached", () => {
    expect(unlockedLevel([])).toBeNull()
    expect(unlockedLevel([unlockFixture({ level: "observe", state: "locked" })])).toBeNull()
  })
})

describe("biggestGap", () => {
  it("is the first missing check in hq's order", () => {
    const repo = readinessWith({
      one_command: { status: "pass", source: "probe" },
      e2e_on_production: { status: "missing", source: "probe" },
      revert_rollback: { status: "missing", source: "probe" },
    })
    expect(biggestGap(repo.groups)?.id).toBe("e2e_on_production")
  })

  it("falls back to the first partial, then the first unknown, and is null with every check passing", () => {
    expect(
      biggestGap(readinessWith({ seeded_data: { status: "partial", source: "probe" } }).groups)?.id,
    ).toBe("seeded_data")
    expect(biggestGap(readinessWith({}).groups)?.id).toBe("preview_deploys")
    const all = Object.fromEntries(
      readinessWith({})
        .groups.flatMap((g) => g.checks)
        .map((c) => [c.id, { status: "pass" as const, source: "probe" as const }]),
    )
    expect(biggestGap(readinessWith(all).groups)).toBeNull()
  })
})
