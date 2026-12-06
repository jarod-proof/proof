// scripts/seed-tuning.mjs against hq's real app on PGlite: the seed writes through /v1 only, hq
// computes the metrics from what it recorded, a second run is a no-op, and the SDLC view over the
// seeded database parses with the web's schema.
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  HQ_DEPLOY_GRACE_MINUTES,
  HQ_VERIFY_WINDOW_HOURS,
  LADDER_ISSUES,
  SEED_EXPERIMENT,
  SETTLED_AFTER_MINUTES,
  seedTuning,
  TUNING_ISSUES,
  TUNING_ITEMS,
  type TuningSeedResult,
} from "../scripts/seed-tuning.mjs"
import { DEPLOY_GRACE_MINUTES, VERIFY_WINDOW_HOURS } from "./work/constants"
import { sdlcViewSchema, tuningViewSchema } from "../web/src/api/schemas"
import { createHqHarness } from "./app.test.helpers"

const BASE = "http://localhost:3100"
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "seed-tuning.mjs")
type Harness = Awaited<ReturnType<typeof createHqHarness>>

/** A movable clock: after `set`, hq's time is that time plus the real time since. */
function movableClock() {
  let anchor: { at: number; real: number } | null = null
  return {
    now: () => new Date(anchor ? anchor.at + (Date.now() - anchor.real) : Date.now()),
    set: async (iso: string) => {
      anchor = { at: Date.parse(iso), real: Date.now() }
    },
  }
}

const appFetch =
  (hq: Harness): typeof fetch =>
  async (input, init) =>
    hq.app.request(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      init,
    )

describe("seed-tuning.mjs", () => {
  let hq: Harness
  let cookie: string
  let first: TuningSeedResult

  beforeAll(async () => {
    // hq writes row times from the real clock, so the app's clock is the real one too (the harness
    // default is a fixed 2026-11-17): the SDLC windows end at hq's now.
    const clock = movableClock()
    hq = await createHqHarness({ founderEmails: ["founder@example.com"], now: clock.now })
    cookie = (await hq.signUp("founder@example.com")).cookie
    first = await seedTuning({ baseUrl: BASE, cookie, fetch: appFetch(hq), setClock: clock.set })
  }, 120_000)
  afterAll(async () => {
    await hq.close()
  })

  const sdlc = async (range: string) => {
    const res = await hq.app.request(`${BASE}/v1/sdlc?range=${range}`, { headers: { cookie } })
    expect(res.status).toBe(200)
    return sdlcViewSchema.parse(await res.json())
  }

  it("builds the extra items on top of the base board", () => {
    expect(first.built).toEqual([...TUNING_ISSUES, ...LADDER_ISSUES].map(String))
    expect(first.base.built.length).toBeGreaterThan(0)
  })

  it("hq's SDLC view has the fixture's shape: medians in tens of minutes, bars that differ, resolved items on several days, a cost", async () => {
    const view = await sdlc("7d")
    const stages = view.stages.map((s) => s.medianMinutes ?? 0)
    expect(stages.every((m) => m >= 3 && m <= 59)).toBe(true)
    expect(new Set(stages).size).toBeGreaterThan(2)
    expect(view.series.filter((b) => b.count > 0).length).toBeGreaterThanOrEqual(5)
    expect(
      view.groups.flatMap((g) => g.tiles).find((t) => t.id === "costPerResolved")?.value,
    ).toBeGreaterThan(0)
    const time = (id: string) => view.groups.flatMap((g) => g.tiles).find((t) => t.id === id)
    for (const id of ["leadTime", "signalToMerged"]) {
      expect(time(id)?.value ?? 0, id).toBeGreaterThanOrEqual(3)
    }
    const tiles = new Map(view.groups.flatMap((g) => g.tiles).map((t) => [t.id, t]))
    expect(tiles.get("itemsResolved")?.state).toBe("value")
    expect((tiles.get("itemsResolved")?.value ?? 0) >= 1).toBe(true)
    const attempts = tiles.get("attemptsPerFix")
    expect(attempts?.state).toBe("value")
    expect((attempts?.value ?? 0) > 1).toBe(true)
    expect(tiles.get("deployFrequency")?.state).toBe("not_connected")
    expect(view.sources.filter((s) => s.connected).length).toBeGreaterThan(0)
  })

  it("Task 14: one running experiment and two pending promotions, as the founder, and warnings say nothing is missing", async () => {
    expect(first.warnings).toEqual([])
    const res = await hq.app.request(`${BASE}/v1/tuning`, { headers: { cookie } })
    const view = tuningViewSchema.parse(await res.json())
    expect(view.experiments).toHaveLength(1)
    expect(view.experiments[0]).toMatchObject({
      title: SEED_EXPERIMENT.title,
      status: "running",
      widening: false,
      changeText: "attempts.perDay 40 to 30",
    })
    expect(
      view.proposals
        .map((p) => [p.kind, p.source, p.changes[0]?.path].join())
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual([
      "promotion,earned_autonomy,autonomy.ci_failure",
      "promotion,earned_autonomy,autonomy.github_issue",
    ])
    // The experiment was a founder's own save: one policy version, and hq says whose.
    expect(view.changeLog).toHaveLength(1)
    expect(view.changeLog[0]?.experiment?.number).toBe(1)
  })

  it("a second run writes nothing new", async () => {
    const second = await seedTuning({ baseUrl: BASE, cookie, fetch: appFetch(hq) })
    expect(second.built).toEqual([])
    expect(second.base.built).toEqual([])
    expect(second.found).toEqual([...TUNING_ISSUES, ...LADDER_ISSUES].map(String))
    expect(second.experiment.started).toBe(false)
    expect(second.proposals.ran).toBe(false)
    expect(TUNING_ITEMS.length).toBe(TUNING_ISSUES.length)
    expect(second.touched.filter((t) => t.startsWith("POST"))).toEqual([])
  })

  it("refuses a base url that is not this machine", async () => {
    await expect(
      seedTuning({ baseUrl: "https://hq.example.com", cookie, fetch: appFetch(hq) }),
    ).rejects.toThrow(/not this machine/)
  })

  it("its copies of hq's grace and verification window are hq's, and the settle time covers both", () => {
    expect(HQ_DEPLOY_GRACE_MINUTES).toBe(DEPLOY_GRACE_MINUTES)
    expect(HQ_VERIFY_WINDOW_HOURS).toBe(VERIFY_WINDOW_HOURS)
    expect(SETTLED_AFTER_MINUTES).toBeGreaterThan(DEPLOY_GRACE_MINUTES + VERIFY_WINDOW_HOURS * 60)
  })

  it("the CLI refuses a clock url that is not this machine unless --allow-remote", () => {
    const res = spawnSync(
      process.execPath,
      [SCRIPT, BASE, "/dev/null", "--clock-url", "https://hq.example.com/__clock"],
      { encoding: "utf8", timeout: 15_000 },
    )
    expect(res.status).toBe(2)
    expect(res.stderr).toContain("is not this machine")
  })
})
