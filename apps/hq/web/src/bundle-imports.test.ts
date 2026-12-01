// The web bundle ships to the browser: nothing reachable from its entry (`main.tsx`), through
// relative imports into the app and into hq's pure modules, may import a Node module. The fakes and
// the tests (`test/`, `*.test.*`) are not in the bundle and are left out of the walk.
import { existsSync, readFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const here = dirname(fileURLToPath(import.meta.url))
const ENTRY = resolve(here, "main.tsx")
const TEST_SUPPORT = resolve(here, "test") + "/"

const isTest = (file: string) => file.startsWith(TEST_SUPPORT) || /\.test\.tsx?$/.test(file)

function resolveImport(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && /\.tsx?$/.test(candidate)) return candidate
  }
  return null
}

/** Every module specifier a file names: static and dynamic imports, re-exports and require. */
export function specifiersOf(text: string): string[] {
  const found: string[] = []
  const patterns = [
    /(?:from|import)\s+["']([^"']+)["']/g,
    /import\(\s*["']([^"']+)["']\s*\)/g,
    /require\(\s*["']([^"']+)["']\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) found.push(match[1] as string)
  }
  return found
}

const NODE = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]))
export const isNodeModule = (spec: string) =>
  spec.startsWith("node:") || NODE.has(spec) || NODE.has(spec.split("/")[0] as string)

function walk(entry: string): {
  files: Map<string, string>
  unresolved: string[]
  testImports: string[]
} {
  const files = new Map<string, string>()
  const unresolved: string[] = []
  const testImports: string[] = []
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (files.has(file)) continue
    const text = readFileSync(file, "utf8")
    files.set(file, text)
    for (const spec of specifiersOf(text)) {
      if (!spec.startsWith(".")) continue
      const next = resolveImport(file, spec)
      if (!next) {
        // an asset (a stylesheet) is no module of ours; anything else that cannot be found is a hole
        if (!/\.(css|svg|png|json)$/.test(spec)) unresolved.push(`${relative(here, file)}: ${spec}`)
      } else if (isTest(next)) {
        // only production files are walked, so any test module or fake they import is a violation
        testImports.push(`${relative(here, file)} imports ${relative(here, next)}`)
      } else queue.push(next)
    }
  }
  return { files, unresolved, testImports }
}

describe("the web bundle's import graph", () => {
  const { files, unresolved, testImports } = walk(ENTRY)

  it("walks from main.tsx through the router, the screens and hq's pure modules", () => {
    const names = [...files.keys()].map((f) => relative(here, f))
    expect(names).toContain("main.tsx")
    expect(names).toContain("router.tsx")
    expect(names.some((n) => n.startsWith("containers/"))).toBe(true)
    expect(names.some((n) => n.startsWith("../../src/"))).toBe(true)
    expect(unresolved).toEqual([])
  })

  it("no production file imports a fake or a test module", () => {
    expect(testImports).toEqual([])
  })

  it("reaches no Node module", () => {
    for (const [file, text] of files) {
      const nodeOnes = specifiersOf(text).filter(isNodeModule)
      expect(nodeOnes, relative(here, file)).toEqual([])
    }
  })

  it("sees a Node module when one is named (the matcher itself)", () => {
    expect(specifiersOf(`import { randomUUID } from "node:crypto"`).filter(isNodeModule)).toEqual([
      "node:crypto",
    ])
    expect(specifiersOf(`const x = await import("fs")`).filter(isNodeModule)).toEqual(["fs"])
    expect(specifiersOf(`import { z } from "zod"`).filter(isNodeModule)).toEqual([])
  })
})
