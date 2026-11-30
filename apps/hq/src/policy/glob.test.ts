import { describe, expect, it } from "vitest"

import { FILE_MAX_CHARS } from "../work/constants"
import { isCleanPath, matchesGlob, PATH_MAX_CHARS } from "./glob"

describe("matchesGlob", () => {
  it("`payments/**` matches below payments and not a nested payments directory", () => {
    expect(matchesGlob("payments/a/b.ts", "payments/**")).toBe(true)
    expect(matchesGlob("payments/a.ts", "payments/**")).toBe(true)
    expect(matchesGlob("src/payments/a.ts", "payments/**")).toBe(false)
    expect(matchesGlob("payments", "payments/**")).toBe(false)
    expect(matchesGlob("paymentsx/a.ts", "payments/**")).toBe(false)
  })

  it("`**/payments/**` matches at any depth, the root included", () => {
    expect(matchesGlob("src/payments/a.ts", "**/payments/**")).toBe(true)
    expect(matchesGlob("payments/a.ts", "**/payments/**")).toBe(true)
    expect(matchesGlob("a/b/payments/c/d.ts", "**/payments/**")).toBe(true)
    expect(matchesGlob("src/mypayments/a.ts", "**/payments/**")).toBe(false)
    expect(matchesGlob("src/payments", "**/payments/**")).toBe(false)
  })

  it("a single star never crosses a slash", () => {
    expect(matchesGlob("a.sql", "*.sql")).toBe(true)
    expect(matchesGlob("db/a.sql", "*.sql")).toBe(false)
    expect(matchesGlob("db/a.sql", "**/*.sql")).toBe(true)
    expect(matchesGlob("a.sql", "**/*.sql")).toBe(true)
    expect(matchesGlob("a/b/c.sql", "a/*/c.sql")).toBe(true)
    expect(matchesGlob("a/b/c.sql", "a/*/*.sql")).toBe(true)
    expect(matchesGlob("a/x/y/c.sql", "a/*/c.sql")).toBe(false)
  })

  it("`**/.env*` matches the env files anywhere", () => {
    expect(matchesGlob("apps/hq/.env.local", "**/.env*")).toBe(true)
    expect(matchesGlob(".env", "**/.env*")).toBe(true)
    expect(matchesGlob(".env.production", "**/.env*")).toBe(true)
    expect(matchesGlob("apps/hq/env.ts", "**/.env*")).toBe(false)
    expect(matchesGlob("apps/.env/readme.md", "**/.env*")).toBe(false)
  })

  it("a question mark is exactly one character, never a slash", () => {
    expect(matchesGlob("a1.ts", "a?.ts")).toBe(true)
    expect(matchesGlob("a.ts", "a?.ts")).toBe(false)
    expect(matchesGlob("a12.ts", "a?.ts")).toBe(false)
    expect(matchesGlob("a/.ts", "a?.ts")).toBe(false)
    expect(matchesGlob("a/b", "a?b")).toBe(false)
  })

  it("is a whole-path match and a literal glob is an exact match", () => {
    expect(matchesGlob("baseline.toml", "baseline.toml")).toBe(true)
    expect(matchesGlob("x/baseline.toml", "baseline.toml")).toBe(false)
    expect(matchesGlob("baseline.toml.bak", "baseline.toml")).toBe(false)
    expect(matchesGlob(".github", ".github")).toBe(true)
    expect(matchesGlob(".github", ".github/**")).toBe(false)
    expect(matchesGlob(".github/workflows/x.yml", ".github/**")).toBe(true)
  })

  it("regex characters in a glob are literal", () => {
    expect(matchesGlob("a.b", "a.b")).toBe(true)
    expect(matchesGlob("axb", "a.b")).toBe(false)
    expect(matchesGlob("a(b)", "a(b)")).toBe(true)
    expect(matchesGlob("a+b", "a+b")).toBe(true)
    expect(matchesGlob("aab", "a+b")).toBe(false)
    expect(matchesGlob("[a]", "[a]")).toBe(true)
    expect(matchesGlob("a", "[a]")).toBe(false)
    expect(matchesGlob("x{a,b}", "x{a,b}")).toBe(true)
    expect(matchesGlob("xa", "x{a,b}")).toBe(false)
  })

  it("a star inside a segment matches any run of characters", () => {
    expect(matchesGlob("lib/client-secret.ts", "**/*secret*")).toBe(true)
    expect(matchesGlob("docs/secrets.md", "**/*secret*")).toBe(true)
    expect(matchesGlob("src/SecretInput.tsx", "**/*secret*")).toBe(false)
    expect(matchesGlob("abc", "a*c")).toBe(true)
    expect(matchesGlob("ac", "a*c")).toBe(true)
    expect(matchesGlob("abcbc", "a*bc")).toBe(true)
    expect(matchesGlob("abcb", "a*bc")).toBe(false)
  })

  it("a double star inside a segment is a single star", () => {
    expect(matchesGlob("axb", "a**b")).toBe(true)
    expect(matchesGlob("a/b", "a**b")).toBe(false)
  })

  it("a leading double star may match zero directories and a trailing one needs at least one", () => {
    expect(matchesGlob("a.ts", "**/a.ts")).toBe(true)
    expect(matchesGlob("x/y/a.ts", "**/a.ts")).toBe(true)
    expect(matchesGlob("a", "**")).toBe(true)
    expect(matchesGlob("a/b/c", "**")).toBe(true)
    expect(matchesGlob("a/c", "a/**/c")).toBe(true)
    expect(matchesGlob("a/b/b/c", "a/**/c")).toBe(true)
    expect(matchesGlob("a/b/b/d", "a/**/c")).toBe(false)
  })

  it("is total and linear: a hostile glob does not hang and an empty input matches nothing", () => {
    const hostile = `${"**/".repeat(40)}x`
    const started = Date.now()
    expect(matchesGlob(`${"a/".repeat(60)}y`, hostile)).toBe(false)
    expect(matchesGlob(`${"a/".repeat(60)}x`, hostile)).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(matchesGlob("", "a")).toBe(false)
    expect(matchesGlob("a", "")).toBe(false)
  })
})

describe("isCleanPath", () => {
  it("accepts a plain repo-relative path", () => {
    for (const p of ["a", "a/b.ts", ".github", ".env", "a/.b/c", "a..b/c", "a b/c"]) {
      expect(isCleanPath(p), p).toBe(true)
    }
  })

  it("refuses every spelling that could slip past a glob", () => {
    for (const p of [
      "",
      "/a",
      "a/",
      "./a",
      "a/./b",
      "a/../b",
      "../a",
      "a//b",
      "a\\b",
      "a\0b",
      "..",
      ".",
    ]) {
      expect(isCleanPath(p), JSON.stringify(p)).toBe(false)
    }
  })
})

describe("isCleanPath caps a path's length (A1 carry)", () => {
  it("a path of the longest allowed length is clean and one character more is not", () => {
    const base = "a/".repeat(10)
    const atCap = base + "b".repeat(PATH_MAX_CHARS - base.length)
    expect(atCap).toHaveLength(PATH_MAX_CHARS)
    expect(isCleanPath(atCap)).toBe(true)
    expect(isCleanPath(`${atCap}b`)).toBe(false)
    expect(isCleanPath("a".repeat(100_000))).toBe(false)
  })

  it("the cap is the one hq stores a reported file path at", () => {
    expect(PATH_MAX_CHARS).toBe(FILE_MAX_CHARS)
  })
})
