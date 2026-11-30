// What the founders decided reaches the code in one way only: the imported constant, passed down by
// the operations files. These tests prove there is no other road: not a dependency, not an option,
// not an environment variable, not a production entry that hands `createHqApp` an operation.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { createHqHarness } from "../app.test.helpers"
import { createHqOperations } from "./index"

const SRC = fileURLToPath(new URL("..", import.meta.url))
const HQ = join(SRC, "..")

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(path)
  }
  return out
}

/** A production source: neither a test nor a test helper (`*.test.ts`, `*.test.tsx`, `*.test.helpers.ts`). */
const isProduction = (path: string) => !/\.test(\.helpers)?\.(ts|tsx|mjs)$/.test(path)
const rel = (path: string) => relative(HQ, path)

const sources = [
  ...walk(SRC),
  ...walk(join(HQ, "web", "src")),
  ...readdirSync(HQ)
    .filter((n) => /\.(ts|mjs)$/.test(n))
    .map((n) => join(HQ, n)),
  ...walk(join(HQ, "scripts")),
].filter(isProduction)

const inOperations = (path: string) => /^src\/operations\/[^/]+\.ts$/.test(rel(path))
const founderDecisionsFile = (path: string) => rel(path) === "src/policy/founder-decisions.ts"

describe("the founders' decisions reach the code as the imported constant only", () => {
  it("no production source outside operations/*.ts and policy/founder-decisions.ts imports FOUNDER_DECISIONS", () => {
    const offenders = sources
      .filter((p) => !inOperations(p) && !founderDecisionsFile(p))
      .filter((p) => /\bFOUNDER_DECISIONS\b/.test(readFileSync(p, "utf8")))
      .map(rel)
    expect(offenders).toEqual([])
  })

  it("no production source outside operations/*.ts builds a decision object with allowed: true", () => {
    const decisionShape =
      /\b(?:autoDispatch|autoMerge|defaultAfterTimeout|mergeExecutor)\s*:\s*\{\s*allowed\s*:\s*true/
    const offenders = sources
      .filter((p) => !inOperations(p))
      .filter((p) => decisionShape.test(readFileSync(p, "utf8")))
      .map(rel)
    expect(offenders).toEqual([])
    // the pattern is not toothless: it matches the shape it forbids
    expect(decisionShape.test("const d = { autoDispatch: { allowed: true } }")).toBe(true)
    expect(decisionShape.test("return { allowed: true, attemptLimit: 3 }")).toBe(false)
  })

  it("the data layer takes decisions as a parameter: nothing under data/ names FOUNDER_DECISIONS", () => {
    const offenders = sources
      .filter((p) => rel(p).startsWith("src/data/"))
      .filter((p) => /\bFOUNDER_DECISIONS\b/.test(readFileSync(p, "utf8")))
      .map(rel)
    expect(offenders).toEqual([])
  })

  it("no source reads a decision from the environment: no env name mentions decisions", () => {
    const offenders = sources
      .filter((p) =>
        /process\.env\.[A-Z_]*DECISION|env\(\s*["'][A-Z_]*DECISION/i.test(readFileSync(p, "utf8")),
      )
      .map(rel)
    expect(offenders).toEqual([])
  })

  it("server.ts, boot-hq.ts and lazy-hq.ts (every production entry) never pass extraOperations or a decisions value to createHqApp", () => {
    for (const name of ["server.ts", "boot-hq.ts", "lazy-hq.ts"]) {
      const text = readFileSync(join(SRC, name), "utf8")
      expect(text, name).not.toMatch(/extraOperations/)
      expect(text, name).not.toMatch(/\bdecisions\b\s*[:,}]/)
    }
    // the app's one entry point of a production boot is the one that builds the app
    expect(readFileSync(join(SRC, "boot-hq.ts"), "utf8")).toMatch(/createHqApp\(/)
  })

  it("createHqApp with default options registers no conditional operation (registry, OpenAPI, llms.txt)", async () => {
    const CONDITIONAL = [
      "run_policy_dispatch",
      "apply_question_defaults",
      "evaluate_merge_facts",
      "record_policy_merge",
    ]
    const hq = await createHqHarness({ founderEmails: ["founder@example.com"] })
    try {
      const founder = await hq.signUp("founder@example.com")
      const names = createHqOperations({ db: hq.db, now: hq.now }).map((o) => o.name)
      for (const name of CONDITIONAL) expect(names, name).not.toContain(name)
      expect(names).toContain("update_autonomy_policy")
      const headers = { origin: "http://localhost:3100", cookie: founder.cookie }
      const llms = await (
        await hq.app.request("http://localhost:3100/llms.txt", { headers })
      ).text()
      const doc = await (
        await hq.app.request("http://localhost:3100/openapi.json", { headers })
      ).text()
      for (const name of CONDITIONAL) {
        expect(llms, name).not.toContain(name)
        expect(doc, name).not.toContain(name)
      }
      expect(llms).toContain("update_autonomy_policy")
    } finally {
      await hq.close()
    }
  })
})
