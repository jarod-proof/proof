// scripts/seed-autonomy.mjs against hq's real app on PGlite: a policy version, one pause and one
// resume and the mock's readiness results, written through /v1 only as a founder; run after
// seed-work.mjs (readiness is for a repo hq knows); a second run writes nothing.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { RESULTS, seedAutonomy } from "../scripts/seed-autonomy.mjs"
import { seedWork } from "../scripts/seed-work.mjs"
import { autonomyPolicySchema, readinessSchema } from "../web/src/api/schemas"
import { urlOf } from "../web/src/test/fake-hq"
import { createHqHarness } from "./app.test.helpers"

const BASE = "http://localhost:3100"
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "seed-autonomy.mjs")

type Harness = Awaited<ReturnType<typeof createHqHarness>>
const appFetch =
  (hq: Harness): typeof fetch =>
  async (input, init) =>
    hq.app.request(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      init,
    )

describe("seed-autonomy.mjs", () => {
  let hq: Harness
  let cookie: string
  let first: Awaited<ReturnType<typeof seedAutonomy>>

  const getJson = async (path: string): Promise<unknown> => {
    const res = await hq.app.request(`${BASE}${path}`, { headers: { cookie } })
    expect(res.status, path).toBe(200)
    return res.json()
  }

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    cookie = (await hq.signUp("founder@example.com")).cookie
    await seedWork({ baseUrl: BASE, cookie, fetch: appFetch(hq) })
    first = await seedAutonomy({ baseUrl: BASE, cookie, fetch: appFetch(hq) })
  })
  afterAll(async () => {
    await hq.close()
  })

  it("sets a policy version, leaves agents running after one pause and one resume, and records the readiness results", async () => {
    expect(first.built).toEqual(["policy", "pause", "readiness"])
    expect(first.found).toEqual([])
    const policy = autonomyPolicySchema.parse(await getJson("/v1/autonomy/policy"))
    expect(policy.version).toBe(1)
    expect(policy.policy.attempts.perDay).toBe(30)
    expect(policy.pause.paused).toBe(false)
    // under the accepted defaults autopilot is never on
    expect(policy.autopilot.on).toBe(false)
    const audit = (await getJson("/v1/autonomy/audit?limit=100")) as {
      events: { kind: string }[]
    }
    const kinds = audit.events.map((e) => e.kind)
    expect(kinds.filter((k) => k === "paused")).toHaveLength(1)
    expect(kinds.filter((k) => k === "resumed")).toHaveLength(1)
    expect(kinds).toContain("policy_saved")

    const readiness = readinessSchema.parse(await getJson("/v1/readiness?repo=acme/web"))
    const repo = readiness.repos[0]
    expect(repo?.probedAt).not.toBeNull()
    const checks = new Map(
      repo?.groups.flatMap((g) => g.checks).map((c) => [c.id, c] as const) ?? [],
    )
    // the shipped agent never probes a preview deploy (A9 records it unknown): a founder vouches for it
    expect(checks.get("preview_deploys")).toMatchObject({ status: "pass", source: "attested" })
    expect(checks.get("one_command")).toMatchObject({ status: "pass", source: "probe" })
    expect(checks.get("seeded_data")).toMatchObject({ status: "pass", source: "attested" })
    expect(checks.get("feature_flags")).toMatchObject({ status: "pass", source: "attested" })
    expect(checks.get("revert_rollback")).toMatchObject({ status: "pass", source: "attested" })
    expect(checks.get("e2e_on_production")).toMatchObject({ status: "missing", source: "probe" })
    expect(checks.get("e2e_core_journeys")?.status).toBe("partial")
    expect(repo?.passing).toBe(5)
    // the gaps the Setup agent suggests: two uncovered journeys and the production run
    expect(repo?.setups.map((s) => s.checkId)).toEqual([
      "e2e_core_journeys",
      "e2e_core_journeys",
      "e2e_on_production",
    ])
  })

  it("never records a pass for a check no probe can prove, and never lifts a level", async () => {
    const policy = autonomyPolicySchema.parse(await getJson("/v1/autonomy/policy"))
    for (const cls of Object.values(policy.effective)) expect(cls.level).toBe("observe")
    // what the script sends: a probe pass only for the one check the shipped agent probes and proves
    expect(RESULTS.filter((r) => r.status === "pass").map((r) => r.checkId)).toEqual([
      "one_command",
    ])
    const preview = RESULTS.find((r) => r.checkId === "preview_deploys")
    expect(preview).toMatchObject({ status: "unknown", detail: "Not probed; attest it" })
    // what hq shows: no check but one_command holds a probe's pass
    const readiness = readinessSchema.parse(await getJson("/v1/readiness?repo=acme/web"))
    const probed = (readiness.repos[0]?.groups.flatMap((g) => g.checks) ?? [])
      .filter((c) => c.source === "probe" && c.status === "pass")
      .map((c) => c.id)
    expect(probed).toEqual(["one_command"])
    expect(JSON.stringify(first)).not.toContain(cookie)
  })

  it("writes only through /v1/autonomy and /v1/readiness: no database, no sleep, no console", () => {
    expect(first.touched.length).toBeGreaterThan(5)
    for (const call of first.touched) {
      expect(call, call).toMatch(/^(GET|POST) \/v1\/(autonomy|readiness)(\/|\?|$)/)
    }
    const text = readFileSync(SCRIPT, "utf8")
    const imports = [...text.matchAll(/^import[\s\S]*?from "([^"]+)"/gm)].map((m) => m[1])
    expect([...imports].sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "./seed-work.mjs",
      "node:fs",
      "node:url",
    ])
    expect(text).not.toMatch(/drizzle|postgres|pglite|\bsql\b|setTimeout|api\/auth|\bconsole\./i)
  })

  it("a second run finds everything and sends no write", async () => {
    const before = await getJson("/v1/autonomy/audit?limit=100")
    const second = await seedAutonomy({ baseUrl: BASE, cookie, fetch: appFetch(hq) })
    expect(second.built).toEqual([])
    expect(second.found).toEqual(["policy", "pause", "readiness"])
    expect(second.touched.every((call) => call.startsWith("GET "))).toBe(true)
    expect(await getJson("/v1/autonomy/audit?limit=100")).toEqual(before)
  })

  it("never resumes a pause it did not make in this run: it throws with the reason and sends no write", async () => {
    const paused = await hq.app.request(`${BASE}/v1/autonomy/pause`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: "{}",
    })
    expect(paused.status).toBe(200)
    const sent: string[] = []
    const spy: typeof fetch = async (input, init) => {
      sent.push(`${init?.method ?? "GET"} ${new URL(urlOf(input)).pathname}`)
      return appFetch(hq)(input, init)
    }
    await expect(seedAutonomy({ baseUrl: BASE, cookie, fetch: spy })).rejects.toThrow(
      /hq is paused.*did not pause it/i,
    )
    expect(sent.filter((call) => call.startsWith("POST "))).toEqual([])
    // the pause is still there, a founder's to lift
    const policy = autonomyPolicySchema.parse(await getJson("/v1/autonomy/policy"))
    expect(policy.pause.paused).toBe(true)
    const resumed = await hq.app.request(`${BASE}/v1/autonomy/resume`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: "{}",
    })
    expect(resumed.status).toBe(200)
  })

  it("a fresh hq that is already paused: the seed throws before it saves anything", async () => {
    const other = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const otherCookie = (await other.signUp("founder@example.com")).cookie
      await seedWork({ baseUrl: BASE, cookie: otherCookie, fetch: appFetch(other) })
      const paused = await other.app.request(`${BASE}/v1/autonomy/pause`, {
        method: "POST",
        headers: { cookie: otherCookie, origin: BASE, "content-type": "application/json" },
        body: "{}",
      })
      expect(paused.status).toBe(200)
      const sent: string[] = []
      const spy: typeof fetch = async (input, init) => {
        sent.push(`${init?.method ?? "GET"} ${new URL(urlOf(input)).pathname}`)
        return appFetch(other)(input, init)
      }
      await expect(
        seedAutonomy({ baseUrl: BASE, cookie: otherCookie, fetch: spy }),
      ).rejects.toThrow(/did not pause it/i)
      // no policy save, no pause, no resume: the policy is still at version 0
      expect(sent.filter((call) => call.startsWith("POST "))).toEqual([])
      const policy = (await (
        await other.app.request(`${BASE}/v1/autonomy/policy`, { headers: { cookie: otherCookie } })
      ).json()) as { version: number }
      expect(policy.version).toBe(0)
    } finally {
      await other.close()
    }
  })

  it("skips the pause step under allowRemote: the seed neither pauses nor resumes a live org", async () => {
    const other = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const otherCookie = (await other.signUp("founder@example.com")).cookie
      await seedWork({ baseUrl: BASE, cookie: otherCookie, fetch: appFetch(other) })
      const result = await seedAutonomy({
        baseUrl: BASE,
        cookie: otherCookie,
        fetch: appFetch(other),
        allowRemote: true,
      })
      expect(result.built).toEqual(["policy", "readiness"])
      expect(result.touched.some((call) => /\/v1\/autonomy\/(pause|resume)$/.test(call))).toBe(
        false,
      )
      expect(result.warnings.join(" ")).toMatch(/pause step is skipped/i)
      const audit = (await (
        await other.app.request(`${BASE}/v1/autonomy/audit?limit=100`, {
          headers: { cookie: otherCookie },
        })
      ).json()) as { events: { kind: string }[] }
      expect(audit.events.map((e) => e.kind)).not.toContain("paused")
      expect(audit.events.map((e) => e.kind)).not.toContain("resumed")
    } finally {
      await other.close()
    }
  })

  it("refuses a base url that is not this machine unless allowRemote is passed, and sends nothing", async () => {
    const sent: string[] = []
    const spy: typeof fetch = async (input) => {
      sent.push(urlOf(input))
      throw new Error("no network")
    }
    await expect(
      seedAutonomy({ baseUrl: "https://hq.example.com", cookie, fetch: spy }),
    ).rejects.toThrow(/not this machine/)
    expect(sent).toEqual([])
    await expect(
      seedAutonomy({ baseUrl: "https://hq.example.com", cookie, fetch: spy, allowRemote: true }),
    ).rejects.toThrow(/no network/)
  })

  it("a refusal stops the seed with the status and hq's message", async () => {
    const refuse: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "Founders only" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })
    await expect(seedAutonomy({ baseUrl: BASE, cookie, fetch: refuse })).rejects.toThrow(
      /403: Founders only/,
    )
  })
})
