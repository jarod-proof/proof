import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

// The tuning rules are pure: they read no clock, make no call and touch no file. Metrics' pattern.
describe("the tuning rules are pure", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url))
  const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  const ALLOWED_PACKAGES = new Set(["zod", "@proof/errors"])
  const ALLOWED_SIBLING_DIRS = new Set([
    "../policy/constants",
    "../policy/evaluate",
    "../policy/guardrails",
    "../policy/readiness",
    "../policy/widening",
    "../metrics/constants",
  ])

  it("has at least the six modules of the task (later tasks may add files)", () => {
    for (const f of [
      "constants.ts",
      "evaluate.ts",
      "ladder.ts",
      "paths.ts",
      "tuner.ts",
      "types.ts",
    ]) {
      expect(sources, f).toContain(f)
    }
  })

  for (const file of sources) {
    it(`${file} value-imports only siblings, zod, @proof/errors and pure policy and metrics modules`, () => {
      const text = readFileSync(`${dir}${file}`, "utf8")
      const specs = [
        ...text.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm),
        ...text.matchAll(/^import\s+["']([^"']+)["']/gm),
      ].map((m) => m[1] ?? "")
      for (const spec of specs) {
        const ok =
          spec.startsWith("./") || ALLOWED_SIBLING_DIRS.has(spec) || ALLOWED_PACKAGES.has(spec)
        expect(ok, `${file} imports ${spec}`).toBe(true)
      }
      expect(text).not.toMatch(
        /\bDate\.now\b|new Date\(\s*\)|\bMath\.random\b|\bprocess\.|\bfetch\(|\bsetTimeout\b/,
      )
      expect(text).not.toMatch(/\bimport\s*\(|\brequire\s*\(/)
      expect(text).not.toMatch(/node:|\bconsole\./)
    })
  }
})
