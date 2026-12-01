// The Intent screens ship to the browser: nothing they import, directly or through hq's pure
// modules, may reach a Node module (`node:crypto` is in `intent/progress`), and the check method
// label comes from `intent/labels`.
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const here = dirname(fileURLToPath(import.meta.url))
const ROOTS = [
  "routes/intent.tsx",
  "routes/intent-spec.tsx",
  "containers/intent.tsx",
  "pages/intent-page.tsx",
  "components/goal-card.tsx",
  "components/spec-pane.tsx",
  "components/check-list.tsx",
  "components/step-list.tsx",
  "components/new-goal-form.tsx",
  "components/new-spec-form.tsx",
]

function resolveImport(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && /\.tsx?$/.test(candidate)) return candidate
  }
  return null
}

function reach(roots: string[]): Map<string, string> {
  const seen = new Map<string, string>()
  const queue = roots.map((r) => resolve(here, r))
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (seen.has(file)) continue
    const text = readFileSync(file, "utf8")
    seen.set(file, text)
    for (const match of text.matchAll(/(?:from|import)\s+["'](\.[^"']*)["']/g)) {
      const next = resolveImport(file, match[1] as string)
      if (next) queue.push(next)
    }
  }
  return seen
}

describe("the Intent screens' import graph", () => {
  const graph = reach(ROOTS)

  it("reaches no Node module", () => {
    expect(graph.size).toBeGreaterThan(ROOTS.length)
    for (const [file, text] of graph) {
      expect(text, file).not.toMatch(/from\s+["']node:/)
      expect(text, file).not.toMatch(/require\(["']node:/)
    }
  })

  it("takes checkMethodLabel from intent/labels, never intent/progress", () => {
    let used = false
    for (const [file, text] of graph) {
      expect(text, file).not.toMatch(/intent\/progress["']/)
      if (/checkMethodLabel/.test(text) && /intent\/labels["']/.test(text)) used = true
    }
    expect(used).toBe(true)
  })
})
