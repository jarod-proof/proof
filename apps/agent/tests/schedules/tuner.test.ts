import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  test,
  vi,
} from "vitest"
import schedule from "../../agent/schedules/tuner.js"
import { createHqClient } from "#lib/hq/client.js"
import { log } from "#lib/log.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { useRealHq } from "../work/attempts-support.js"

/**
 * The tuner schedule: one call to hq's `run_tuner` on the agent's key, weekly. hq's rules decide
 * every proposal and a founder decides each one; the agent only asks. The reads and writes are
 * hq's (the real hq on PGlite); the only fakes are wires that misbehave.
 */
const RUN_PATH = "/v1/tuning/proposals/run"

let hq: HqFixture
beforeAll(async () => {
  hq = await createHqFixture()
}, 60_000)
afterAll(async () => {
  await hq.close()
})

let warn: MockInstance<typeof log.warn>
beforeEach(() => {
  warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const run = () => (schedule as { run: (args: unknown) => void }).run
const fire = async () => {
  const tasks: Promise<unknown>[] = []
  run()({ waitUntil: (task: Promise<unknown>) => tasks.push(task) })
  expect(tasks).toHaveLength(1)
  await Promise.all(tasks)
}
const logged = (message: string) => warn.mock.calls.filter(([m]) => m === message)

describe("the tuner schedule", () => {
  test("exports the weekly cron, timezone UTC and a run handler", () => {
    expect(schedule).toMatchObject({ cron: "0 9 * * 1", timezone: "UTC" })
    expect(typeof (schedule as { run?: unknown }).run).toBe("function")
  })

  test("with the environment unset it hands waitUntil one promise, sends nothing and logs once", async () => {
    vi.stubEnv("HQ_BASE_URL", undefined)
    vi.stubEnv("HQ_AGENT_API_KEY", undefined)
    const fetched = vi.fn()
    vi.stubGlobal("fetch", fetched)
    await fire()
    expect(fetched).not.toHaveBeenCalled()
    expect(logged("tuner_skipped")).toHaveLength(1)
  })

  test("a waitUntil that throws does not throw out of the schedule", () => {
    expect(() =>
      run()({
        waitUntil: () => {
          throw new Error("waitUntil is gone")
        },
      }),
    ).not.toThrow()
  })

  test("with the environment set it asks the real hq once, with an empty body, on the agent's key", async () => {
    const bridge = useRealHq(hq)
    await fire()
    expect(bridge.requests).toEqual([`POST ${RUN_PATH}`])
    expect(warn).not.toHaveBeenCalled()
  })

  test("hq's run_tuner answers the agent's key with created and existing", async () => {
    await expect(hq.client.runTuner()).resolves.toEqual({ created: 0, existing: 0 })
  })

  test("the agent's key cannot decide a proposal: the schedule has no such call", async () => {
    const res = await hq.asAgent("POST", "/v1/tuning/proposals/x/decision", {
      proposalId: "x",
      decision: "promote",
    })
    expect(res.status).toBe(403)
  })

  test("hq down, hq refusing and a client that throws are logged and never thrown", async () => {
    for (const fault of ["unreachable", "unavailable"] as const) {
      warn.mockClear()
      useRealHq(hq, () => fault)
      await expect(fire()).resolves.toBeUndefined()
      expect(logged("tuner_unavailable")).toHaveLength(1)
    }
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 200 })),
    )
    warn.mockClear()
    await expect(fire()).resolves.toBeUndefined()
    expect(logged("tuner_unavailable")).toHaveLength(1)
  })

  test("the client's runTuner posts to the run path", async () => {
    const seen: string[] = []
    const client = createHqClient({
      baseUrl: "http://hq.test",
      apiKey: "k",
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push(`${init?.method} ${new URL(url).pathname}`)
        return new Response(JSON.stringify({ created: 2, existing: 1 }), { status: 200 })
      }) as typeof fetch,
    })
    await expect(client.runTuner()).resolves.toEqual({ created: 2, existing: 1 })
    expect(seen).toEqual([`POST ${RUN_PATH}`])
  })
})
