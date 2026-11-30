import {
  PATH_MAX_CHARS as HQ_PATH_MAX,
  isCleanPath as hqClean,
  matchesGlob as hqMatches,
} from "@proof/hq/src/policy/glob"
import {
  PUSH_REFUSED_EXEMPT as HQ_EXEMPT,
  PUSH_REFUSED_GLOBS as HQ_GLOBS,
} from "@proof/hq/src/policy/constants"
import { describe, expect, test } from "vitest"
import {
  isCleanPath,
  matchesGlob,
  PATH_MAX_CHARS,
  PUSH_REFUSED_EXEMPT,
  PUSH_REFUSED_GLOBS,
  pushPathRefusal,
} from "#lib/policy/paths.js"

/**
 * The agent's own copy of what hq refuses in an implementer push (`PUSH_REFUSED_GLOBS`, minus
 * `PUSH_REFUSED_EXEMPT`) and of the matcher that reads those globs. hq's copy is the source of
 * truth; this file is where the two are held equal, so a change on one side fails here.
 */

describe("pushPathRefusal", () => {
  test.each([
    ".github/workflows/a.yml",
    ".github/actions/x/action.yml",
    ".github",
    ".env",
    ".env.local",
    "apps/app/.env.production",
    ".env.example.bak",
    ".env.example.local",
  ])("refuses %s", (path) => {
    expect(pushPathRefusal([path], false)).toEqual(expect.stringContaining(path))
  })

  test.each([
    ".env.example",
    "apps/app/.env.sample",
    ".env.template",
    "deploy/key.pem",
    "lib/client-secret.ts",
    "docs/secrets.md",
    "src/SecretInput.tsx",
    "src/secretary.ts",
    "apps/hq/src/x.ts",
    "packages/auth/src/a.ts",
    "db/migrations/1.sql",
    "src/a.ts",
  ])("accepts %s (name heuristics are not a push rule)", (path) => {
    expect(pushPathRefusal([path], false)).toBeNull()
  })

  test("allowWorkflowChanges lifts .github/** and .github and nothing else", () => {
    expect(pushPathRefusal([".github/actions/x/action.yml"], true)).toBeNull()
    expect(pushPathRefusal([".github"], true)).toBeNull()
    expect(pushPathRefusal([".env.local"], true)).not.toBeNull()
    expect(pushPathRefusal(["apps/app/.env.production"], true)).not.toBeNull()
  })

  test("one refused path among clean ones refuses the list, and the reason names it", () => {
    const reason = pushPathRefusal(["src/a.ts", ".github/workflows/ci.yml", "src/b.ts"], false)
    expect(reason).toContain(".github/workflows/ci.yml")
    expect(pushPathRefusal([], false)).toBeNull()
  })

  test("a path that is not a clean repository path fails closed", () => {
    for (const path of [
      "",
      "a//b",
      "./a",
      "a/../.github/x",
      ".github/",
      "a\\b",
      "x".repeat(PATH_MAX_CHARS + 1),
    ]) {
      expect(pushPathRefusal([path], false), JSON.stringify(path)).not.toBeNull()
    }
  })
})

describe("drift: the agent's lists and matcher equal hq's", () => {
  test("PUSH_REFUSED_GLOBS and PUSH_REFUSED_EXEMPT equal hq's", () => {
    expect([...PUSH_REFUSED_GLOBS]).toEqual([...HQ_GLOBS])
    expect([...PUSH_REFUSED_EXEMPT]).toEqual([...HQ_EXEMPT])
    expect(PATH_MAX_CHARS).toBe(HQ_PATH_MAX)
  })

  const paths = [
    ".github",
    ".github/",
    ".github/workflows/a.yml",
    "a/.github/x",
    ".env",
    ".env.local",
    "a/b/.env.production",
    "a/.env",
    ".env.example",
    "pkg/.env.example",
    ".env.example.bak",
    "payments",
    "payments/x.ts",
    "payments/a/b.ts",
    "a/b",
    "a//b",
    "a/./b",
    "a/../b",
    "src/ünï.ts",
    "a\\b",
    "",
  ]
  const globs = [
    ".github/**",
    ".github",
    "**/.env*",
    "**/.env.example",
    "payments/**",
    "**",
    "**/**",
    "a/**/b",
    "a/**",
    "**/b",
    "*.ts",
    "src/*.ts",
    "a?b",
    "x**y",
    "",
  ]
  test("matchesGlob answers what hq's does for every path and glob of the table", () => {
    for (const path of paths) {
      for (const glob of globs) {
        expect(matchesGlob(path, glob), `${JSON.stringify(path)} ~ ${JSON.stringify(glob)}`).toBe(
          hqMatches(path, glob),
        )
      }
    }
  })
  test("isCleanPath answers what hq's does for every path of the table", () => {
    for (const path of paths) {
      expect(isCleanPath(path), JSON.stringify(path)).toBe(hqClean(path))
    }
  })
})
