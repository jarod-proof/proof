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
import schedule from "../../agent/schedules/tuning-sweep.js"
import { log } from "#lib/log.js"
import { createHqFixture, type HqFixture } from "../hq/hq-fixture.js"
import { useRealHq } from "../work/attempts-support.js"

/**
 * The tuning sweep schedule: one call to hq's `run_experiment_sweep` on the agent's key, every 30
 * minutes. hq owns the rules and the clock (the real hq on PGlite here); the only fakes are wires
 * that misbehave.
 */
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

const SWEEP_PATH = "/v1/experiments/sweep"
const run = (schedule as { run: (args: unknown) => void }).run
const logged = (message: string) => warn.mock.calls.filter(([m]) => m === message)

/** Fires the schedule once and waits for the one task it hands to waitUntil. */
async function fire(): Promise<void> {
  const tasks: Promise<unknown>[] = []
  run({ waitUntil: (task: Promise<unknown>) => tasks.push(task) })
  expect(tasks).toHaveLength(1)
  await Promise.all(tasks)
}

describe("the tuning sweep schedule", () => {
  test("its cron is every 30 minutes in UTC (hq has no cron: this is the sweep's only caller)", () => {
    expect(schedule).toMatchObject({ cron: "*/30 * * * *", timezone: "UTC" })
    expect(typeof run).toBe("function")
  })

  test("it calls the sweep once, on the agent's key, and a clean answer logs nothing", async () => {
    const bridge = useRealHq(hq)
    await fire()
    expect(bridge.requests).toEqual([`POST ${SWEEP_PATH}`])
    expect(warn).not.toHaveBeenCalled()
  })

  test("the real hq answers the client with the shape it parses", async () => {
    await expect(hq.client.runExperimentSweep()).resolves.toEqual({
      evaluated: 0,
      reverted: [],
      kept: [],
      awaitingFounder: [],
      superseded: [],
      revertFailed: [],
      demoted: [],
    })
  })

  test("the agent's key cannot decide an experiment, so the sweep cannot keep a widening", async () => {
    const res = await hq.asAgent("POST", "/v1/experiments/exp-1/decision", {
      experimentId: "exp-1",
      decision: "keep",
    })
    expect(res.status).toBe(403)
  })

  test("with the environment unset it sends no request and logs one line", async () => {
    vi.stubEnv("HQ_BASE_URL", undefined)
    vi.stubEnv("HQ_AGENT_API_KEY", undefined)
    const fetched = vi.fn()
    vi.stubGlobal("fetch", fetched)
    await fire()
    expect(fetched).not.toHaveBeenCalled()
    expect(logged("tuning_sweep_skipped")).toHaveLength(1)
  })

  test("the schedule calls the sweep once, logs a failure and never throws (hq down or refusing)", async () => {
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed")
    })
    vi.stubGlobal("fetch", down)
    await expect(fire()).resolves.toBeUndefined()
    expect(down).toHaveBeenCalledTimes(1)
    expect(logged("tuning_sweep_failed")).toHaveLength(1)

    warn.mockClear()
    const refused = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "no" } }), {
          status: 403,
        }),
    )
    vi.stubGlobal("fetch", refused)
    await expect(fire()).resolves.toBeUndefined()
    expect(refused).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("tuning_sweep_failed", { status: 403, code: "FORBIDDEN" })
  })

  test("an answer it cannot read is logged and never thrown", async () => {
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>not json</html>", { status: 200 })),
    )
    await expect(fire()).resolves.toBeUndefined()
    expect(logged("tuning_sweep_failed")).toHaveLength(1)
  })

  test("an experiment whose revert failed is logged where an alert can see it", async () => {
    vi.stubEnv("HQ_BASE_URL", "http://hq.test")
    vi.stubEnv("HQ_AGENT_API_KEY", "k")
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              evaluated: 1,
              reverted: [],
              kept: [],
              awaitingFounder: [],
              superseded: [],
              revertFailed: ["exp-1"],
              demoted: [],
            }),
            { status: 200 },
          ),
      ),
    )
    await fire()
    expect(warn).toHaveBeenCalledWith("tuning_sweep_revert_failed", { experiments: ["exp-1"] })
  })

  test("a waitUntil that throws still does not throw out of the schedule", () => {
    vi.stubEnv("HQ_BASE_URL", undefined)
    expect(() =>
      run({
        waitUntil: () => {
          throw new Error("waitUntil is gone")
        },
      }),
    ).not.toThrow()
  })
})
