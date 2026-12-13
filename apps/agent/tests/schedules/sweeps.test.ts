import { afterEach, describe, expect, test, vi } from "vitest"

/**
 * The merged sweeps schedule: the work sweep, the experiment sweep and the readiness probes on one
 * cron, so a tick is one billed firing. Each job's own behavior is tested with the job; here only
 * the wiring is: one firing runs all three, and one failing stops neither of the others.
 */
const jobs = {
  work: vi.fn<() => Promise<void>>(),
  tuning: vi.fn<() => Promise<void>>(),
  readiness: vi.fn<() => Promise<void>>(),
}

async function load() {
  vi.resetModules()
  vi.doMock("#lib/work/sweep.js", () => ({ runScheduledSweep: jobs.work }))
  vi.doMock("#lib/tuning/sweep.js", () => ({ runScheduledTuningSweep: jobs.tuning }))
  vi.doMock("#lib/readiness/run.js", () => ({ runScheduledReadinessProbes: jobs.readiness }))
  const { default: schedule } = await import("../../agent/schedules/sweeps.js")
  return schedule as unknown as { cron: string; timezone: string; run: (args: unknown) => void }
}

afterEach(() => {
  vi.doUnmock("#lib/work/sweep.js")
  vi.doUnmock("#lib/tuning/sweep.js")
  vi.doUnmock("#lib/readiness/run.js")
  for (const job of Object.values(jobs)) job.mockReset()
})

describe("the sweeps schedule", () => {
  test("its cron is every 30 minutes in UTC", async () => {
    const schedule = await load()
    expect(schedule).toMatchObject({ cron: "*/30 * * * *", timezone: "UTC" })
  })

  test("one firing runs all three jobs and hands waitUntil one promise", async () => {
    for (const job of Object.values(jobs)) job.mockResolvedValue(undefined)
    const schedule = await load()
    const tasks: Promise<unknown>[] = []
    schedule.run({ waitUntil: (task: Promise<unknown>) => tasks.push(task) })
    expect(tasks).toHaveLength(1)
    await Promise.all(tasks)
    for (const job of Object.values(jobs)) expect(job).toHaveBeenCalledTimes(1)
  })

  test("a job that rejects stops neither of the others, and nothing throws out", async () => {
    jobs.work.mockRejectedValue(new Error("rejected"))
    jobs.tuning.mockRejectedValue(new Error("rejected too"))
    jobs.readiness.mockResolvedValue(undefined)
    const schedule = await load()
    const tasks: Promise<unknown>[] = []
    expect(() =>
      schedule.run({ waitUntil: (task: Promise<unknown>) => tasks.push(task) }),
    ).not.toThrow()
    await Promise.all(tasks)
    expect(jobs.work).toHaveBeenCalledTimes(1)
    expect(jobs.tuning).toHaveBeenCalledTimes(1)
    expect(jobs.readiness).toHaveBeenCalledTimes(1)
  })

  test("a waitUntil that throws still does not throw out of the schedule", async () => {
    for (const job of Object.values(jobs)) job.mockResolvedValue(undefined)
    const schedule = await load()
    expect(() =>
      schedule.run({
        waitUntil: () => {
          throw new Error("waitUntil is gone")
        },
      }),
    ).not.toThrow()
  })
})
