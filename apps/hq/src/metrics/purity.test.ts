import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

// The metrics are pure: they read no clock, make no call and touch no file. Phase 4's machine pattern.
describe("the metrics are pure", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url))
  const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  const ALLOWED_PACKAGES = new Set(["zod", "@proof/errors"])

  it("has at least the six modules of Task 2 (later tasks add more, all scanned below)", () => {
    expect(sources).toEqual(
      expect.arrayContaining([
        "constants.ts",
        "definitions.ts",
        "fixture.ts",
        "range.ts",
        "stats.ts",
        "types.ts",
      ]),
    )
  })

  for (const file of sources) {
    it(`${file} value-imports only siblings, zod, @proof/errors, policy/guardrails and data/money`, () => {
      const text = readFileSync(`${dir}${file}`, "utf8")
      // Type imports (`import type ...`, and `export type ... from`) may come from anywhere.
      const specs = [
        ...text.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm),
        ...text.matchAll(/^import\s+["']([^"']+)["']/gm),
      ].map((m) => m[1] ?? "")
      for (const spec of specs) {
        const ok =
          spec.startsWith("./") ||
          spec === "../policy/guardrails" ||
          // Task 4: money in USD goes through unitsToUsd (data/money.ts imports only @proof/errors
          // and does no I/O); this one path is the only addition to the allowed value imports.
          spec === "../data/money" ||
          ALLOWED_PACKAGES.has(spec)
        expect(ok, `${file} imports ${spec}`).toBe(true)
      }
      expect(text).not.toMatch(
        /\bDate\.now\b|new Date\(\s*\)|\bMath\.random\b|\bprocess\.|\bfetch\(|\bsetTimeout\b/,
      )
      expect(text).not.toMatch(/node:|\bconsole\./)
    })
  }

  it("the scan allows new Date(<arg>) and refuses the clock", () => {
    const clock = /\bDate\.now\b|new Date\(\s*\)/
    expect(clock.test("new Date(x)")).toBe(false)
    expect(clock.test("new Date()")).toBe(true)
    expect(clock.test("Date.now()")).toBe(true)
  })
})
