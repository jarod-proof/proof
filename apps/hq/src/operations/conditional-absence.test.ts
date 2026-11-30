// "Impossible while off", layer one: the conditional operations (autonomous start, default after N
// minutes, judging a merge on GitHub's facts, recording a policy merge) and the merge executor are
// ABSENT from the app while the founders have not decided them. This file always runs with the
// shipped constants, so it fails the day one of them is built without its record, or flipped
// without this test being edited on purpose. The later nodes that build them (A13 to A16) extend it
// with their own layers; none of them exists today.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { defineOperation } from "@proof/api"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"

import { createHqHarness, type TestPerson } from "../app.test.helpers"
import * as founderDecisions from "../policy/founder-decisions"
import { FOUNDER_DECISIONS } from "../policy/founder-decisions"
import { createHqOperations } from "./index"

const BASE = "http://localhost:3100"

const CONDITIONAL = [
  "run_policy_dispatch",
  "apply_question_defaults",
  "evaluate_merge_facts",
  "record_policy_merge",
] as const
const CONDITIONAL_PATHS = ["/v1/autonomy/merge-evaluations", "/v1/autonomy/policy-dispatch"]

const echo = defineOperation({
  name: "echo",
  method: "POST",
  path: "/v1/echo",
  summary: "Echo",
  description: "Echoes the text.",
  permissions: {},
  input: z.object({ text: z.string() }),
  output: z.object({ text: z.string() }),
  handler: (input) => ({ text: input.text }),
})

const nonTestSource = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : nonTestSource(path)
    return /\.(ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : []
  })

describe("the conditional operations are absent from the shipped app", () => {
  let hq: Awaited<ReturnType<typeof createHqHarness>>
  let founder: TestPerson

  beforeAll(async () => {
    hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    founder = await hq.signUp("founder@example.com")
  })
  afterAll(async () => {
    await hq.close()
  })

  it("run_policy_dispatch, apply_question_defaults, evaluate_merge_facts and record_policy_merge are absent from the registry, OpenAPI, llms.txt and MCP tools/list", async () => {
    const names = createHqOperations({ db: hq.db, now: hq.now }).map((o) => o.name)
    for (const name of CONDITIONAL) expect(names, name).not.toContain(name)

    const openapi = await (await hq.app.request(`${BASE}/openapi.json`)).text()
    const llms = await (await hq.app.request(`${BASE}/llms.txt`)).text()
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers)
          headers.set("cookie", founder.cookie)
          headers.set("origin", BASE)
          return hq.app.request(String(url), { ...init, headers })
        },
      }),
    )
    const tools = (await client.listTools()).tools.map((t) => t.name)
    await client.close()
    for (const name of CONDITIONAL) {
      expect(openapi, name).not.toContain(name)
      expect(llms, name).not.toContain(name)
      expect(tools, name).not.toContain(name)
    }
    for (const path of CONDITIONAL_PATHS) {
      expect(openapi, path).not.toContain(path)
      expect((await hq.call({ cookie: founder.cookie }, "POST", path, {})).status, path).toBe(404)
    }
  })

  it("the founders' constants are not allowed, and there is no merge-executor constant", () => {
    expect(FOUNDER_DECISIONS.autoDispatch).toEqual({ allowed: false })
    expect(FOUNDER_DECISIONS.autoMerge).toEqual({ allowed: false, tiers: [] })
    expect(FOUNDER_DECISIONS.defaultAfterTimeout).toEqual({ allowed: false })
    expect(Object.keys(founderDecisions).sort()).toEqual(["FOUNDER_DECISIONS"])
    expect("MERGE_EXECUTOR_DECISION_ALLOWED" in founderDecisions).toBe(false)
  })

  it("no auto-merge code path exists: no non-test source names a conditional operation, calls GitHub's merge or holds a GitHub credential", () => {
    const root = join(__dirname, "..", "..")
    const files = [...nonTestSource(join(root, "src")), ...nonTestSource(join(root, "scripts"))]
    const offending: string[] = []
    const forbidden = [
      ...CONDITIONAL.map((n) => new RegExp(`name:\\s*"${n}"`)),
      /merge-evaluations/,
      /api\.github\.com/,
      /\/pulls\/\$\{[^}]*\}\/merge/,
      /\bmerge_method\b/,
      /\bmergePullRequest\b/,
      /MERGE_EXECUTOR_DECISION_ALLOWED/,
    ]
    for (const file of files) {
      const source = readFileSync(file, "utf8")
      // The comment lines of enforce.ts and the engine say what is absent; they are not code.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
      for (const re of forbidden) if (re.test(code)) offending.push(`${file}: ${re}`)
    }
    expect(offending).toEqual([])
  })

  it("the merge approval written by hq is still a founder's: approve_merge is person-only and no operation merges", () => {
    const ops = createHqOperations({ db: hq.db, now: hq.now })
    const approve = ops.find((o) => o.name === "approve_merge")
    expect(approve?.permissions).toEqual({ hq_proposal: ["decide"] })
    expect(
      ops
        .map((o) => o.name)
        .filter((n) => /merge/i.test(n))
        .sort(),
    ).toEqual(["approve_merge", "get_merge_verdict"])
  })
})

describe("createHqHarness forwards extraOperations to createHqApp", () => {
  it("an injected echo operation answers 200 through the harness and is absent without the option", async () => {
    const withEcho = await createHqHarness({
      founderEmails: ["founder@example.com"],
      extraOperations: [echo],
    })
    const without = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const a = await withEcho.signUp("founder@example.com")
      const b = await without.signUp("founder@example.com")
      const yes = await withEcho.call({ cookie: a.cookie }, "POST", "/v1/echo", { text: "hi" })
      expect(yes.status).toBe(200)
      expect(yes.body).toEqual({ text: "hi" })
      expect(
        (await without.call({ cookie: b.cookie }, "POST", "/v1/echo", { text: "hi" })).status,
      ).toBe(404)
      const llms = await (await withEcho.app.request(`${BASE}/llms.txt`)).text()
      expect(llms).toContain("echo")
    } finally {
      await withEcho.close()
      await without.close()
    }
  })

  it("the option is additive: the harness's other options are as they were", async () => {
    const source = readFileSync(join(__dirname, "..", "app.test.helpers.ts"), "utf8")
    for (const key of [
      "founderEmails",
      "now",
      "allowSignUp",
      "slackDailyGrantCapUsd",
      "dispatchMode",
      "extraOperations",
    ]) {
      expect(source, key).toMatch(new RegExp(`\\b${key}\\??:`))
    }
    expect(source).toMatch(/extraOperations: opts\.extraOperations/)
  })
})
