import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import { createHqClient, HqError, type ReadinessRepoRow } from "#lib/hq/client.js"
import { log } from "#lib/log.js"
import {
  probeAll,
  probeOneCommand,
  READINESS_CHECK_IDS,
  type ResultInput,
} from "#lib/readiness/probes.js"
import {
  defaultReadinessDeps,
  type DueDeps,
  PROBE_MAX_AGE_MS,
  probeDue,
  runDueProbes,
  runReadinessProbes,
  runScheduledReadinessProbes,
} from "#lib/readiness/run.js"
import { createReadinessGitHub } from "#lib/readiness/github.js"
import schedule from "../../agent/schedules/readiness-probes.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { FULL_REPO, ghOver, NOW, restFake } from "./support.js"

/**
 * Running the probes and recording them: hq is the real one (its registry, its guards, PGlite), the
 * GitHub side is the real client over a fake REST API. What is faked is only the wire that
 * misbehaves.
 */
const REPO = "acme/widgets"
let hq: HqFixture

beforeAll(async () => {
  hq = await createHqFixture()
  // hq knows a repo through a work item of it (or a founder's probe request).
  await hq.client.recordSignal({
    source: "github_issue",
    externalId: `${REPO}#1:opened:t`,
    dedupeKey: `github-issue:${REPO}#1`,
    repo: REPO,
    title: "A repo hq knows",
    summary: "GitHub issue #1 opened by maintainer",
    url: `https://github.com/${REPO}/issues/1`,
    payload: { number: 1 },
  })
}, 60_000)
afterAll(async () => {
  await hq.close()
})

let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock("#lib/readiness/run.js")
  vi.resetModules()
})

const iso = (d: Date) => d.toISOString()
const hour = 3_600_000
/** The agent's clock: hq's, shifted. */
const nowPlus = (ms: number) => () => new Date(hq.now().getTime() + ms)

const rowOf = (
  repo = REPO,
  o: { requested?: Date | null; probed?: (id: string) => Date | null } = {},
): ReadinessRepoRow => ({
  repo,
  probedAt: null,
  probeRequestedAt: o.requested ? iso(o.requested) : null,
  groups: [
    {
      id: "all",
      checks: READINESS_CHECK_IDS.map((id) => ({
        id,
        status: "unknown" as const,
        source: "none" as const,
        probedAt: o.probed?.(id) ? iso(o.probed(id) as Date) : null,
      })),
    },
  ],
})

describe("the hq client's two readiness methods, against hq itself", () => {
  test("getReadiness: a repo hq does not know is no row; a known one with no results has ten unprobed checks", async () => {
    expect(await hq.client.getReadiness({ repo: "acme/never-heard-of" })).toEqual({ repos: [] })
    const { repos } = await hq.client.getReadiness({ repo: REPO })
    expect(repos).toHaveLength(1)
    const [row] = repos
    expect(row).toMatchObject({ repo: REPO, probedAt: null, probeRequestedAt: null })
    const checks = row?.groups.flatMap((g) => g.checks) ?? []
    expect(checks.map((c) => c.id).sort()).toEqual([...READINESS_CHECK_IDS].sort())
    expect(checks.every((c) => c.probedAt === null && c.source === "none")).toBe(true)
  })

  test("recordReadinessResults sends the batch hq's guards accept, and getReadiness shows it stamped by hq's clock", async () => {
    const gh = ghOver(FULL_REPO(hq.now())).gh
    const results = await probeAll(gh, REPO, hq.now())
    expect(await hq.client.recordReadinessResults({ repo: REPO, results })).toEqual({
      recorded: 10,
    })
    const [row] = (await hq.client.getReadiness({ repo: REPO })).repos
    const checks = row?.groups.flatMap((g) => g.checks) ?? []
    for (const check of checks) {
      expect(check.probedAt).toBe(iso(hq.now()))
      expect(check.source).toBe("probe")
    }
    expect(checks.find((c) => c.id === "one_command")?.status).toBe("pass")
    expect(checks.find((c) => c.id === "feature_flags")?.status).toBe("partial")
    expect(checks.find((c) => c.id === "preview_deploys")?.status).toBe("unknown")
  })

  test("hq's refusals come back as HqError, and a drifted reply shape is a BAD_REPLY", async () => {
    const pass: ResultInput = {
      checkId: "feature_flags",
      status: "pass",
      detail: "x",
      evidence: [],
    }
    await expect(
      hq.client.recordReadinessResults({ repo: REPO, results: [pass] }),
    ).rejects.toMatchObject({
      name: "HqError",
      status: 400,
      code: "BAD_REQUEST",
    })
    const drifted = createHqClient({
      baseUrl: "http://hq.test",
      apiKey: "k",
      fetch: (async () =>
        new Response(JSON.stringify({ repos: [{ repo: 5 }] }), { status: 200 })) as typeof fetch,
    })
    await expect(drifted.getReadiness({ repo: REPO })).rejects.toMatchObject({ code: "BAD_REPLY" })
    await expect(
      drifted.recordReadinessResults({ repo: REPO, results: [] }),
    ).rejects.toBeInstanceOf(HqError)
  })
})

describe("runReadinessProbes", () => {
  test("records one batch of ten, and a founder's pending probe request is fulfilled by it", async () => {
    hq.newDay()
    expect(
      (await hq.asFounder("POST", "/v1/readiness/probe-requests", { repo: REPO })).status,
    ).toBe(200)
    expect((await hq.client.getReadiness({ repo: REPO })).repos[0]?.probeRequestedAt).not.toBeNull()
    const record = vi.spyOn(hq.client, "recordReadinessResults")
    const out = await runReadinessProbes({
      hq: hq.client,
      gh: ghOver(FULL_REPO(hq.now())).gh,
      repo: REPO,
      now: hq.now(),
    })
    expect(out).toEqual({ recorded: 10 })
    expect(record).toHaveBeenCalledTimes(1)
    expect((await hq.client.getReadiness({ repo: REPO })).repos[0]?.probeRequestedAt).toBeNull()
  })

  test("the repo goes to hq lower-cased, whatever the factory's setting says", async () => {
    const record = vi.spyOn(hq.client, "recordReadinessResults")
    await runReadinessProbes({
      hq: hq.client,
      gh: ghOver(FULL_REPO(hq.now())).gh,
      repo: "Acme/Widgets",
      now: hq.now(),
    })
    expect(record.mock.calls[0]?.[0].repo).toBe("acme/widgets")
  })

  test("a refusal from hq is thrown to the caller (the schedule's catch), after exactly one record call", async () => {
    const record = vi
      .spyOn(hq.client, "recordReadinessResults")
      .mockRejectedValue(new HqError("hq does not know this repo", 400, "BAD_REQUEST"))
    await expect(
      runReadinessProbes({
        hq: hq.client,
        gh: ghOver(FULL_REPO(hq.now())).gh,
        repo: REPO,
        now: hq.now(),
      }),
    ).rejects.toBeInstanceOf(HqError)
    expect(record).toHaveBeenCalledTimes(1)
  })

  test("with GitHub down the batch is ten unknown results: evidence recorded, nothing thrown, nothing raised", async () => {
    const record = vi.spyOn(hq.client, "recordReadinessResults")
    const out = await runReadinessProbes({
      hq: hq.client,
      gh: ghOver({ ...FULL_REPO(hq.now()), failAll: 403 }).gh,
      repo: REPO,
      now: hq.now(),
    })
    expect(out).toEqual({ recorded: 10 })
    expect(record.mock.calls[0]?.[0].results.map((r: ResultInput) => r.status)).not.toContain(
      "pass",
    )
  })

  test("a recorded pass changes no policy: get_autonomy_policy.effective is the same before and after", async () => {
    const policy = async () => (await hq.asAgent("GET", "/v1/autonomy/policy")).body
    const before = JSON.stringify(((await policy()) as { effective?: unknown }).effective)
    await runReadinessProbes({
      hq: hq.client,
      gh: ghOver(FULL_REPO(hq.now())).gh,
      repo: REPO,
      now: hq.now(),
    })
    expect(JSON.stringify(((await policy()) as { effective?: unknown }).effective)).toBe(before)
  })
})

describe("when a probe is due: each check's own age, not only the request", () => {
  const T = new Date("2031-01-05T12:00:00Z")
  const at = (h: number) => new Date(T.getTime() - h * hour)

  test("a requested probe is due, even when every check is fresh", () => {
    expect(probeDue(rowOf(REPO, { requested: at(1), probed: () => at(1) }), T)).toBe(true)
  })

  test("never probed is due; all ten fresh and no request is not", () => {
    expect(probeDue(rowOf(), T)).toBe(true)
    expect(probeDue(rowOf(REPO, { probed: () => at(1) }), T)).toBe(false)
    expect(probeDue(rowOf(REPO, { probed: () => at(23) }), T)).toBe(false)
  })

  test("one check older than 24 hours makes it due although the other nine are fresh and nothing is requested", () => {
    expect(PROBE_MAX_AGE_MS).toBe(24 * hour)
    expect(
      probeDue(rowOf(REPO, { probed: (id) => (id === "seeded_data" ? at(25) : at(1)) }), T),
    ).toBe(true)
    expect(
      probeDue(rowOf(REPO, { probed: (id) => (id === "seeded_data" ? null : at(1)) }), T),
    ).toBe(true)
  })

  test("a check hq does not list, an unreadable time and no checks at all are due; a time in the future is fresh", () => {
    const row = rowOf(REPO, { probed: () => at(1) })
    row.groups[0]?.checks.pop()
    expect(probeDue(row, T)).toBe(true)
    const garbled = rowOf(REPO, { probed: () => at(1) })
    const first = garbled.groups[0]?.checks[0]
    if (first) first.probedAt = "not a time"
    expect(probeDue(garbled, T)).toBe(true)
    expect(probeDue({ ...rowOf(), groups: [] }, T)).toBe(true)
    expect(probeDue(rowOf(REPO, { probed: () => new Date(T.getTime() + hour) }), T)).toBe(false)
  })
})

describe("runDueProbes", () => {
  const deps = (over: Partial<DueDeps> = {}): DueDeps & { created: () => number } => {
    let created = 0
    return {
      hq: hq.client,
      createGh: () => {
        created += 1
        return ghOver(FULL_REPO(hq.now())).gh
      },
      repo: REPO,
      now: nowPlus(0),
      created: () => created,
      ...over,
    }
  }

  test("stale checks run a full probe and record once; the next fire finds everything fresh and does not even build a GitHub client", async () => {
    hq.newDay()
    const first = deps()
    expect(await runDueProbes(first)).toMatchObject({ ran: true, recorded: 10, reason: "stale" })
    expect(first.created()).toBe(1)
    const second = deps()
    expect(await runDueProbes(second)).toMatchObject({ ran: false, recorded: 0, reason: "fresh" })
    expect(second.created()).toBe(0)
  })

  test("a request makes a fresh repo due, once", async () => {
    await hq.asFounder("POST", "/v1/readiness/probe-requests", { repo: REPO })
    const asked = deps()
    expect(await runDueProbes(asked)).toMatchObject({
      ran: true,
      recorded: 10,
      reason: "requested",
    })
    expect(await runDueProbes(deps())).toMatchObject({ ran: false, reason: "fresh" })
  })

  test("another recording that fulfils the request does not hide the checks that are stale (A7's carry)", async () => {
    hq.newDay()
    await runDueProbes(deps())
    hq.newDay()
    await hq.asFounder("POST", "/v1/readiness/probe-requests", { repo: REPO })
    // A single recording of one check fulfils the founder's request ...
    const gh = ghOver(FULL_REPO(hq.now())).gh
    await hq.client.recordReadinessResults({
      repo: REPO,
      results: [await probeOneCommand(gh, REPO, hq.now())],
    })
    expect((await hq.client.getReadiness({ repo: REPO })).repos[0]?.probeRequestedAt).toBeNull()
    // ... and the other nine are a day old: the schedule still runs a full probe.
    const out = await runDueProbes(deps({ now: nowPlus(hour) }))
    expect(out).toMatchObject({ ran: true, recorded: 10, reason: "stale" })
  })

  test("a repo hq does not know is skipped: no GitHub client, no record", async () => {
    const d = deps({ repo: "acme/unknown-to-hq" })
    const record = vi.spyOn(hq.client, "recordReadinessResults")
    expect(await runDueProbes(d)).toMatchObject({ ran: false, reason: "unknown_repo" })
    expect(d.created()).toBe(0)
    expect(record).not.toHaveBeenCalled()
  })

  test("hq down or refusing is a reason, not a throw, and costs no GitHub call", async () => {
    for (const failure of [
      new HqError("hq is unreachable: fetch failed", 0, "UNREACHABLE"),
      new HqError("no", 403, "FORBIDDEN"),
      new Error("anything"),
    ]) {
      const d = deps({ hq: { ...hq.client, getReadiness: () => Promise.reject(failure) } })
      expect(await runDueProbes(d)).toMatchObject({
        ran: false,
        recorded: 0,
        reason: "hq_unavailable",
      })
      expect(d.created()).toBe(0)
    }
  })

  test("a recording hq refuses, or a GitHub client that cannot be built, is a reason and never a throw", async () => {
    hq.newDay()
    const refused = deps({
      hq: {
        getReadiness: hq.client.getReadiness,
        recordReadinessResults: () => Promise.reject(new HqError("bad", 400, "BAD_REQUEST")),
      },
    })
    expect(await runDueProbes(refused)).toMatchObject({
      ran: true,
      recorded: 0,
      reason: "record_failed",
    })
    const broken = deps({
      createGh: () => {
        throw new Error("no token")
      },
    })
    expect(await runDueProbes(broken)).toMatchObject({
      ran: false,
      recorded: 0,
      reason: "probe_failed",
    })
  })

  test("when the GitHub token cannot be minted nothing is recorded, the earlier evidence is kept, and the failure is logged", async () => {
    hq.newDay()
    await runDueProbes(deps())
    hq.newDay()
    const before = JSON.stringify(await hq.client.getReadiness({ repo: REPO }))
    const record = vi.spyOn(hq.client, "recordReadinessResults")
    const failing = deps({
      createGh: () =>
        createReadinessGitHub({
          fetch: restFake({}).fetch,
          mint: async () => {
            throw new Error("The GitHub App private key could not be read")
          },
          repo: REPO,
        }),
    })
    expect(await runDueProbes(failing)).toEqual({ ran: true, recorded: 0, reason: "token_failed" })
    expect(record).not.toHaveBeenCalled()
    expect(JSON.stringify(await hq.client.getReadiness({ repo: REPO }))).toBe(before)
    expect(warn).toHaveBeenCalledWith(
      "readiness: the probe token could not be minted",
      expect.objectContaining({ message: expect.stringContaining("private key") }),
    )
    // The next fire asks again: the request is still due.
    expect(await runDueProbes(deps())).toMatchObject({ ran: true, recorded: 10 })
  })

  test("it runs while agents are paused: probes start no attempt, make no model call and spend nothing", async () => {
    hq.newDay()
    expect((await hq.asFounder("POST", "/v1/autonomy/pause", { note: "stand down" })).status).toBe(
      200,
    )
    try {
      expect(await runDueProbes(deps())).toMatchObject({ ran: true, recorded: 10 })
    } finally {
      await hq.asFounder("POST", "/v1/autonomy/resume", {})
    }
  })

  test("it asks hq nothing about starting an attempt: no check_attempt_start, no policy gate", async () => {
    const { readFileSync } = await import("node:fs")
    const source = readFileSync(
      new URL("../../agent/lib/readiness/run.ts", import.meta.url),
      "utf8",
    )
    expect(source).not.toMatch(/checkAttemptStart|agentsMayStart|policy\/gate/)
  })
})

describe("the scheduled fire", () => {
  test("it never throws, whatever fails: no deps, a factory that throws, hq down, GitHub down", async () => {
    await expect(runScheduledReadinessProbes(() => null)).resolves.toBeUndefined()
    await expect(
      runScheduledReadinessProbes(() => {
        throw new Error("boom")
      }),
    ).resolves.toBeUndefined()
    await expect(
      runScheduledReadinessProbes(() => ({
        hq: { ...hq.client, getReadiness: () => Promise.reject(new Error("down")) },
        createGh: () => ghOver({}).gh,
        repo: REPO,
        now: () => NOW,
      })),
    ).resolves.toBeUndefined()
    hq.newDay()
    await expect(
      runScheduledReadinessProbes(() => ({
        hq: hq.client,
        createGh: () => ghOver({ failAll: "network" }).gh,
        repo: REPO,
        now: nowPlus(0),
      })),
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })

  test("with the environment set the deps probe the factory repo (lower-cased) on the real clock", async () => {
    hq.newDay()
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    const deps = defaultReadinessDeps()
    expect(deps?.repo).toBe("acme/widgets")
    expect(typeof deps?.createGh().getFile).toBe("function")
    expect(deps?.now().getTime()).toBeGreaterThan(Date.now() - 5_000)
  })

  test("without HQ_BASE_URL or HQ_AGENT_API_KEY there are no deps", () => {
    vi.stubEnv("HQ_BASE_URL", undefined)
    vi.stubEnv("HQ_AGENT_API_KEY", undefined)
    expect(defaultReadinessDeps()).toBeNull()
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    expect(defaultReadinessDeps()).toBeNull()
  })
})

describe("the schedule file", () => {
  const fire = async (sched: unknown, waitUntil: (task: Promise<unknown>) => void) =>
    (sched as { run: (args: unknown) => void }).run({ waitUntil })

  test("exports cron every 30 minutes, timezone UTC and a run handler", () => {
    expect(schedule).toMatchObject({ cron: "*/30 * * * *", timezone: "UTC" })
    expect(typeof (schedule as { run?: unknown }).run).toBe("function")
  })

  test("with the environment unset it hands waitUntil one promise that resolves and sends no request", async () => {
    vi.stubEnv("HQ_BASE_URL", undefined)
    vi.stubEnv("HQ_AGENT_API_KEY", undefined)
    const fetched = vi.fn()
    vi.stubGlobal("fetch", fetched)
    const tasks: Promise<unknown>[] = []
    await fire(schedule, (task) => tasks.push(task))
    expect(tasks).toHaveLength(1)
    await expect(Promise.all(tasks)).resolves.toBeDefined()
    expect(fetched).not.toHaveBeenCalled()
  })

  test("a waitUntil that throws still does not throw out of the schedule", async () => {
    await expect(
      fire(schedule, () => {
        throw new Error("waitUntil is gone")
      }),
    ).resolves.toBeUndefined()
  })

  test("the handler swallows a run that rejects and a run that throws before returning a promise", async () => {
    for (const impl of [
      () => Promise.reject(new Error("rejected")),
      () => {
        throw new Error("thrown")
      },
    ]) {
      vi.resetModules()
      vi.doMock("#lib/readiness/run.js", () => ({
        runScheduledReadinessProbes: impl,
        defaultReadinessDeps: () => null,
      }))
      const { default: sched } = await import("../../agent/schedules/readiness-probes.js")
      const tasks: Promise<unknown>[] = []
      await expect(fire(sched, (task) => tasks.push(task))).resolves.toBeUndefined()
      await expect(Promise.all(tasks)).resolves.toBeDefined()
      vi.doUnmock("#lib/readiness/run.js")
    }
  })
})
