import { describe, expect, it } from "vitest"

import {
  NEVER_AUTO_MERGE_GLOBS,
  PUSH_REFUSED_EXEMPT,
  PUSH_REFUSED_GLOBS,
  SECRET_BEARING_GLOBS,
} from "./constants"
import { DEFAULT_POLICY } from "./defaults"
import { matchesGlob } from "./glob"
import { filesKnown, tierOf } from "./tiers"
import type { PolicyConfig } from "./types"

const matchesAny = (path: string, globs: readonly string[]) =>
  globs.some((g) => matchesGlob(path, g))
const clone = (): PolicyConfig => structuredClone(DEFAULT_POLICY)

describe("NEVER_AUTO_MERGE_GLOBS", () => {
  it("matches the trust, spend, export, auth, billing and secret paths", () => {
    for (const p of [
      "apps/hq/src/data/spend.ts",
      "packages/auth/src/access.ts",
      "factory/oss/export.sh",
      "apps/hq/drizzle/0008_x.sql",
      "src/billing/invoice.ts",
      ".github/workflows/oss-export.yml",
      ".github",
      ".env",
      "apps/app/.env.local",
      "deploy/key.pem",
      "lib/client-secret.ts",
      "payments/charge.ts",
      "src/payments/charge.ts",
      "auth/session.ts",
      "apps/app/src/auth/login.ts",
      "packages/env/src/index.ts",
      "db/migrations/0001.ts",
      "db/seed.sql",
      "apps/agent/agent/hooks/spend.ts",
      "e2e/acceptance/journey.ts",
      "baseline.toml",
      "lefthook.yml",
      "certs/server.key",
    ]) {
      expect(matchesAny(p, NEVER_AUTO_MERGE_GLOBS), p).toBe(true)
    }
  })

  it("leaves ordinary product code alone", () => {
    for (const p of [
      "apps/app/src/routes/home.tsx",
      "README.md",
      "docs/readiness.md",
      "packages/ui/src/button.tsx",
      "src/SecretInput.tsx",
      "e2e/home.spec.ts",
      "x/baseline.toml",
    ]) {
      expect(matchesAny(p, NEVER_AUTO_MERGE_GLOBS), p).toBe(false)
    }
  })

  it("is matched glob by glob: each pinned glob has a path only it catches", () => {
    // Overlapping globs would hide a dropped one from the table above, so each is checked alone.
    const witness: Record<string, string> = {
      "payments/**": "payments/a.ts",
      "**/payments/**": "src/payments/a.ts",
      "**/billing/**": "src/billing/a.ts",
      "auth/**": "auth/a.ts",
      "**/auth/**": "apps/app/auth/a.ts",
      "packages/auth/**": "packages/auth/a.ts",
      "packages/env/**": "packages/env/a.ts",
      "**/migrations/**": "db/migrations/a.ts",
      "**/drizzle/**": "apps/x/drizzle/a.ts",
      "**/*.sql": "db/a.sql",
      "**/.env*": "apps/x/.env.local",
      "**/*secret*": "lib/my-secret.ts",
      "**/*.pem": "deploy/a.pem",
      "**/*.key": "deploy/a.key",
      "apps/hq/**": "apps/hq/src/a.ts",
      "apps/agent/**": "apps/agent/agent/a.ts",
      "factory/**": "factory/a.sh",
      ".github/**": ".github/workflows/a.yml",
      ".github": ".github",
      "e2e/acceptance/**": "e2e/acceptance/a.ts",
      "baseline.toml": "baseline.toml",
      "lefthook.yml": "lefthook.yml",
    }
    expect(Object.keys(witness)).toEqual([...NEVER_AUTO_MERGE_GLOBS])
    for (const [glob, path] of Object.entries(witness)) {
      expect(matchesGlob(path, glob), `${glob} vs ${path}`).toBe(true)
    }
  })
})

describe("SECRET_BEARING_GLOBS and PUSH_REFUSED_GLOBS", () => {
  it("each narrower list is a subset of the wider one", () => {
    for (const g of SECRET_BEARING_GLOBS) expect(NEVER_AUTO_MERGE_GLOBS).toContain(g)
    for (const g of PUSH_REFUSED_GLOBS) expect(SECRET_BEARING_GLOBS).toContain(g)
  })

  it("the push list matches workflows and env files and nothing named like a secret", () => {
    for (const p of [
      ".github/workflows/x.yml",
      ".github",
      ".env",
      "apps/app/.env.local",
      ".env.production",
    ]) {
      expect(matchesAny(p, PUSH_REFUSED_GLOBS), p).toBe(true)
    }
    for (const p of [
      "deploy/key.pem",
      "lib/client-secret.ts",
      "docs/secrets.md",
      "src/secretary.ts",
      "src/SecretInput.tsx",
    ]) {
      expect(matchesAny(p, PUSH_REFUSED_GLOBS), p).toBe(false)
    }
  })

  it("the exemptions are exactly the three example names", () => {
    for (const p of [".env.example", "apps/app/.env.sample", ".env.template"]) {
      expect(matchesAny(p, PUSH_REFUSED_GLOBS), p).toBe(true)
      expect(matchesAny(p, PUSH_REFUSED_EXEMPT), p).toBe(true)
    }
    for (const p of [".env.example.bak", ".env.example.local", ".env.local", ".env"]) {
      expect(matchesAny(p, PUSH_REFUSED_EXEMPT), p).toBe(false)
    }
  })

  it("the secret-bearing list also names keys, certificates and secrets", () => {
    for (const p of ["deploy/key.pem", "deploy/a.key", "lib/client-secret.ts", ".github/a.yml"]) {
      expect(matchesAny(p, SECRET_BEARING_GLOBS), p).toBe(true)
    }
    expect(matchesAny("packages/auth/src/a.ts", SECRET_BEARING_GLOBS)).toBe(false)
    expect(matchesAny("docs/readiness.md", SECRET_BEARING_GLOBS)).toBe(false)
  })
})

describe("tierOf", () => {
  const tiered = (): PolicyConfig => {
    const p = clone()
    p.tiers.tier1.paths = ["src/ledger/**"]
    p.tiers.tier2.paths = ["src/checkout/**"]
    p.tiers.tier2.journeys = [{ id: "signup", name: "Signup", paths: ["src/signup/**"] }]
    return p
  }

  it("null, empty and fewer paths than the file count are tier 1", () => {
    expect(tierOf({ paths: null, fileCount: 3 }, DEFAULT_POLICY)).toBe("tier1")
    expect(tierOf({ paths: [], fileCount: 0 }, DEFAULT_POLICY)).toBe("tier1")
    expect(tierOf({ paths: ["README.md"], fileCount: 2 }, DEFAULT_POLICY)).toBe("tier1")
  })

  it("an unknown file count is tier 1 even with paths (completeness cannot be shown)", () => {
    expect(tierOf({ paths: ["README.md"], fileCount: null }, DEFAULT_POLICY)).toBe("tier1")
    expect(tierOf({ paths: ["README.md"], fileCount: -1 }, DEFAULT_POLICY)).toBe("tier1")
    expect(tierOf({ paths: ["README.md"], fileCount: 1.5 }, DEFAULT_POLICY)).toBe("tier1")
    expect(tierOf({ paths: ["README.md"], fileCount: Number.NaN }, DEFAULT_POLICY)).toBe("tier1")
  })

  it("a complete list of ordinary files is tier 3", () => {
    expect(tierOf({ paths: ["README.md"], fileCount: 1 }, DEFAULT_POLICY)).toBe("tier3")
    expect(
      tierOf(
        { paths: ["README.md", "apps/app/src/routes/home.tsx"], fileCount: 2 },
        DEFAULT_POLICY,
      ),
    ).toBe("tier3")
  })

  it("a file under a tier 2 path or a journey path is tier 2", () => {
    const p = tiered()
    expect(tierOf({ paths: ["src/checkout/a.ts"], fileCount: 1 }, p)).toBe("tier2")
    expect(tierOf({ paths: ["src/signup/a.ts"], fileCount: 1 }, p)).toBe("tier2")
    expect(tierOf({ paths: ["README.md", "src/signup/a.ts"], fileCount: 2 }, p)).toBe("tier2")
  })

  it("the most restrictive match wins", () => {
    const p = tiered()
    expect(tierOf({ paths: ["README.md", "payments/a.ts"], fileCount: 2 }, p)).toBe("tier1")
    expect(tierOf({ paths: ["src/ledger/a.ts"], fileCount: 1 }, p)).toBe("tier1")
    expect(tierOf({ paths: ["src/checkout/a.ts", "src/ledger/a.ts"], fileCount: 2 }, p)).toBe(
      "tier1",
    )
    expect(tierOf({ paths: ["src/checkout/a.ts", "README.md"], fileCount: 2 }, p)).toBe("tier2")
  })

  it("a wide tier 2 glob never lowers a never-auto-merge path", () => {
    const p = clone()
    p.tiers.tier2.paths = ["apps/**"]
    expect(tierOf({ paths: ["apps/hq/src/x.ts"], fileCount: 1 }, p)).toBe("tier1")
    expect(tierOf({ paths: ["apps/app/src/x.ts"], fileCount: 1 }, p)).toBe("tier2")
  })

  it("a path spelled to dodge a glob is tier 1", () => {
    for (const bad of [
      "./payments/a.ts",
      "x/../payments/a.ts",
      "payments//a.ts",
      "/payments/a.ts",
    ]) {
      expect(tierOf({ paths: [bad], fileCount: 1 }, DEFAULT_POLICY), bad).toBe("tier1")
    }
    expect(tierOf({ paths: ["a\\b.ts"], fileCount: 1 }, DEFAULT_POLICY)).toBe("tier1")
  })

  it("more paths than the count are fine and do not hide anything", () => {
    expect(tierOf({ paths: ["a.md", "b.md"], fileCount: 1 }, DEFAULT_POLICY)).toBe("tier3")
    expect(tierOf({ paths: ["a.md", "payments/b.ts"], fileCount: 1 }, DEFAULT_POLICY)).toBe("tier1")
  })

  it("does not change its input", () => {
    const paths = ["README.md"]
    tierOf({ paths, fileCount: 1 }, DEFAULT_POLICY)
    expect(paths).toEqual(["README.md"])
  })
})

describe("filesKnown counts DISTINCT paths (A1 carry)", () => {
  it("a list repeating one path does not read as complete for a larger count", () => {
    expect(filesKnown({ paths: ["a.md", "a.md"], fileCount: 2 })).toBe(false)
    expect(filesKnown({ paths: ["a.md", "a.md", "a.md"], fileCount: 3 })).toBe(false)
    expect(filesKnown({ paths: ["a.md", "b.md"], fileCount: 2 })).toBe(true)
    expect(filesKnown({ paths: ["a.md", "a.md", "b.md"], fileCount: 3 })).toBe(false)
  })

  it("a padded duplicate list is tier 1, whatever its length", () => {
    expect(tierOf({ paths: ["README.md", "README.md"], fileCount: 2 }, DEFAULT_POLICY)).toBe(
      "tier1",
    )
    expect(tierOf({ paths: Array(50).fill("README.md"), fileCount: 50 }, DEFAULT_POLICY)).toBe(
      "tier1",
    )
    expect(tierOf({ paths: ["README.md", "docs/a.md"], fileCount: 2 }, DEFAULT_POLICY)).toBe(
      "tier3",
    )
  })

  it("a path the same file spelled two ways is two paths only if the spellings differ", () => {
    expect(filesKnown({ paths: ["a.md", "./a.md"], fileCount: 2 })).toBe(false)
  })
})
