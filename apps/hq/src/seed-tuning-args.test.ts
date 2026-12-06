// scripts/seed-tuning.mjs without a network: its argument handling, and the two steps Task 14 adds
// (the tuner run and the experiment) against an in-memory stand-in for hq's `/v1`. The run against
// the real app is seed-tuning.test.ts.
import { describe, expect, it } from "vitest"

import {
  parseArgs,
  SEED_EXPERIMENT,
  seedExperiment,
  seedProposals,
  WANTED_PROPOSALS,
} from "../scripts/seed-tuning.mjs"

type Call = [string, string, unknown]

/** A stand-in hq: the tuning view, the policy, and what a start or a tuner run does to them. */
function standIn(
  over: {
    experiments?: { title: string; status: string; changeText: string }[]
    proposals?: number
    perDay?: number
    /** How many proposals a tuner run adds (default: up to two). */
    tunerCreates?: number
  } = {},
) {
  const state = {
    experiments: over.experiments ?? [],
    proposals: over.proposals ?? 0,
    perDay: over.perDay ?? 40,
  }
  const calls: Call[] = []
  const api = async (method: string, path: string, body?: unknown) => {
    calls.push([method, path, body])
    if (method === "GET" && path === "/v1/tuning") {
      return { experiments: state.experiments, proposals: Array.from({ length: state.proposals }) }
    }
    if (method === "GET" && path === "/v1/autonomy/policy") {
      return { policy: { attempts: { perDay: state.perDay } } }
    }
    if (method === "POST" && path === "/v1/tuning/proposals/run") {
      const created = over.tunerCreates ?? Math.max(0, WANTED_PROPOSALS - state.proposals)
      state.proposals += created
      return { created, existing: 0 }
    }
    if (method === "POST" && path === "/v1/experiments") {
      const b = body as { title: string; changes: { path: string; after: number }[] }
      const change = b.changes[0]
      if (!change) throw new Error("no change")
      state.experiments = [
        {
          title: b.title,
          status: "running",
          changeText: `${change.path} ${state.perDay} to ${change.after}`,
        },
      ]
      state.perDay = change.after
      return { experimentId: "e1", number: 1, status: "running", policyVersion: 1, widening: false }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  return { api, calls, state }
}
const writes = (calls: Call[]) => calls.filter(([method]) => method === "POST")

describe("seed-tuning.mjs: the command line", () => {
  it("takes <baseUrl> <cookieFile> and an optional repo, in any position of the flags", () => {
    expect(parseArgs(["http://localhost:3100", "cookie.txt"])).toEqual({
      baseUrl: "http://localhost:3100",
      cookieFile: "cookie.txt",
      repo: undefined,
      allowRemote: false,
      clockUrl: undefined,
    })
    expect(
      parseArgs([
        "--allow-remote",
        "http://localhost:3100",
        "c.txt",
        "acme/web",
        "--clock-url",
        "http://localhost:4000/x",
      ]),
    ).toEqual({
      baseUrl: "http://localhost:3100",
      cookieFile: "c.txt",
      repo: "acme/web",
      allowRemote: true,
      clockUrl: "http://localhost:4000/x",
    })
  })

  it("prints the usage and exits 2 without both arguments, and a flag value is not an argument", () => {
    for (const argv of [
      [],
      ["http://localhost:3100"],
      ["--allow-remote"],
      ["--clock-url", "http://localhost:1/x"],
    ]) {
      const parsed = parseArgs(argv)
      expect("error" in parsed && parsed.error).toContain("usage: node scripts/seed-tuning.mjs")
    }
    expect(parseArgs(["http://localhost:3100", "c.txt", "--clock-url"])).toEqual({
      error: "--clock-url needs a url\n",
    })
  })

  it("refuses a clock url that is not this machine unless --allow-remote", () => {
    const refused = parseArgs([
      "http://localhost:3100",
      "c.txt",
      "--clock-url",
      "https://hq.example.com/__clock",
    ])
    expect("error" in refused && refused.error).toContain("is not this machine")
    const allowed = parseArgs([
      "http://localhost:3100",
      "c.txt",
      "--clock-url",
      "https://hq.example.com/__clock",
      "--allow-remote",
    ])
    expect("error" in allowed).toBe(false)
  })
})

describe("seed-tuning.mjs: the experiment and the proposals", () => {
  it("the seed script is idempotent on a second run (no second experiment on the same path)", async () => {
    const hq = standIn()
    const warnings: string[] = []
    const first = await seedExperiment(hq.api, warnings)
    expect(first).toEqual({ started: true, number: 1, from: 40, to: 30 })
    const posted = writes(hq.calls)
    expect(posted).toHaveLength(1)
    expect(posted[0]?.[1]).toBe("/v1/experiments")
    expect(posted[0]?.[2]).toMatchObject({
      title: SEED_EXPERIMENT.title,
      changes: [{ path: "attempts.perDay", after: 30 }],
    })

    hq.calls.length = 0
    const second = await seedExperiment(hq.api, warnings)
    expect(second.started).toBe(false)
    expect(writes(hq.calls)).toEqual([])
    expect(warnings).toEqual([])
  })

  it("does not start a second experiment on a path an open one holds, nor one with its title in any status", async () => {
    const holder = standIn({
      experiments: [
        {
          title: "Someone else's",
          status: "awaiting_founder",
          changeText: "attempts.perDay 40 to 50",
        },
      ],
    })
    expect((await seedExperiment(holder.api, [])).started).toBe(false)
    expect(writes(holder.calls)).toEqual([])
    // a finished one on the same path does not hold it, but the seed's own title does
    const finished = standIn({
      experiments: [
        {
          title: SEED_EXPERIMENT.title,
          status: "reverted",
          changeText: "attempts.perDay 40 to 30",
        },
      ],
    })
    expect((await seedExperiment(finished.api, [])).started).toBe(false)
    const free = standIn({
      experiments: [{ title: "Old", status: "kept", changeText: "attempts.perDay 40 to 30" }],
    })
    expect((await seedExperiment(free.api, [])).started).toBe(true)
  })

  it("never starts a widening: a daily limit already at its floor warns and starts nothing", async () => {
    const hq = standIn({ perDay: 1 })
    const warnings: string[] = []
    expect((await seedExperiment(hq.api, warnings)).started).toBe(false)
    expect(writes(hq.calls)).toEqual([])
    expect(warnings[0]).toContain("no narrower value")
  })

  it("runs the tuner once, and not again while two proposals are pending", async () => {
    const hq = standIn()
    const warnings: string[] = []
    const first = await seedProposals(hq.api, warnings)
    expect(first).toEqual({ created: 2, pending: 2, ran: true })
    expect(writes(hq.calls).map(([, path]) => path)).toEqual(["/v1/tuning/proposals/run"])
    hq.calls.length = 0
    const second = await seedProposals(hq.api, warnings)
    expect(second).toEqual({ created: 0, pending: 2, ran: false })
    expect(writes(hq.calls)).toEqual([])
    expect(warnings).toEqual([])
  })

  it("says so when the tuner finds fewer than two, and writes nothing but the run", async () => {
    const hq = standIn({ tunerCreates: 1 })
    const warnings: string[] = []
    const out = await seedProposals(hq.api, warnings)
    expect(out).toEqual({ created: 1, pending: 1, ran: true })
    expect(warnings[0]).toContain("not 2")
    expect(writes(hq.calls).map(([, path]) => path)).toEqual(["/v1/tuning/proposals/run"])
  })
})
