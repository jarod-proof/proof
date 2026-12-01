import {
  DESIGN_CONTENT_MAX_BYTES as HQ_CONTENT_MAX,
  DESIGN_EXTENSIONS as HQ_EXTENSIONS,
  designPath as hqDesignPath,
  parseDesignBranch,
} from "@proof/hq/src/design/constants"
import {
  CHECK_METHODS as HQ_CHECK_METHODS,
  SPEC_LIMITS as HQ_SPEC_LIMITS,
  STEP_ROLES as HQ_STEP_ROLES,
} from "@proof/hq/src/intent/constants"
import { specFieldsSchema as hqSpecFields } from "@proof/hq/src/intent/spec-body"
import { describe, expect, test } from "vitest"
import {
  DESIGN_CONTENT_MAX_BYTES,
  DESIGN_EXTENSIONS,
  designFilesOnly,
  designPath,
  isDesignRef,
  ownDesignPr,
  parseDesignRef,
} from "#lib/design/ref.js"
import {
  createHqClient,
  SPEC_CHECK_METHODS,
  SPEC_LIMITS,
  SPEC_STEP_ROLES,
  specFieldsSchema,
} from "#lib/hq/client.js"

const PREFIX = "agent/"
const REPO = "acme/widgets"
const BOT = "acme-factory[bot]"

describe("isDesignRef", () => {
  test("accepts agent/design-x-v2 and refuses factory/design-x-v2, agent/design-X-v2, agent/x/design-x-v2, agent/design-x-v0 and agent/fix-design-x-v1", () => {
    expect(isDesignRef("agent/design-x-v2", PREFIX)).toBe(true)
    expect(isDesignRef("agent/design-onboarding-checklist-v12", PREFIX)).toBe(true)
    for (const ref of [
      "factory/design-x-v2",
      "agent/design-X-v2",
      "agent/x/design-x-v2",
      "agent/design-x-v0",
      "agent/fix-design-x-v1",
      "design-x-v2",
      "agent/design-x-v",
      "agent/design--v2",
      "agent/design-x-v2/extra",
      "agent/design-x-v02",
      "agent/design-x_y-v2",
      " agent/design-x-v2",
      "agent/design-x-v2\n",
      "",
    ]) {
      expect(isDesignRef(ref, PREFIX), ref).toBe(false)
    }
  })

  test("the prefix is the configured one, never a hard-coded agent/", () => {
    expect(isDesignRef("factory/design-x-v2", "factory/")).toBe(true)
    expect(isDesignRef("agent/design-x-v2", "factory/")).toBe(false)
  })

  test("parseDesignRef names the slug and the version, and a slug may itself end in -v<N>", () => {
    expect(parseDesignRef("agent/design-onboarding-checklist-v3", PREFIX)).toEqual({
      slug: "onboarding-checklist",
      version: 3,
    })
    expect(parseDesignRef("agent/design-x-v2-v3", PREFIX)).toEqual({ slug: "x-v2", version: 3 })
    expect(parseDesignRef("agent/other", PREFIX)).toBeNull()
  })

  test("parity with hq's parseDesignBranch: whatever the agent accepts, hq reads the same way", () => {
    const refs = [
      "agent/design-x-v2",
      "agent/design-onboarding-checklist-v12",
      "agent/design-x-v2-v3",
      "agent/design-a1-b2-v1",
      "factory/design-x-v2",
      "agent/design-X-v2",
      "agent/x/design-x-v2",
      "agent/design-x-v0",
      "agent/fix-design-x-v1",
      "../design-x-v1",
      "a/b/design-x-v1",
      "design-x-v1",
    ]
    for (const ref of refs) {
      const mine = parseDesignRef(ref, PREFIX)
      const theirs = parseDesignBranch(ref)
      if (mine !== null) {
        expect(theirs, ref).toEqual(mine)
      }
      // Stricter, never looser: hq reads some refs the agent refuses, never the other way.
      expect(isDesignRef(ref, PREFIX), ref).toBe(mine !== null)
    }
    // hq's reader is looser on purpose (any one-segment prefix): the agent holds the prefix.
    expect(parseDesignBranch("factory/design-x-v2")).not.toBeNull()
    expect(isDesignRef("factory/design-x-v2", PREFIX)).toBe(false)
  })
})

describe("the local copies of hq's design vocabulary", () => {
  test("the extensions, the byte cap and designPath are hq's", () => {
    expect([...DESIGN_EXTENSIONS]).toEqual([...HQ_EXTENSIONS])
    expect(DESIGN_CONTENT_MAX_BYTES).toBe(HQ_CONTENT_MAX)
    for (const ext of HQ_EXTENSIONS) {
      expect(designPath("onboarding-checklist", ext)).toBe(
        hqDesignPath("onboarding-checklist", ext),
      )
    }
  })

  test("designPath refuses a slug that could leave the directory, as hq does", () => {
    for (const slug of ["", "../x", "a/b", "A", "x y", "x.", "-x"]) {
      expect(() => designPath(slug, "svg"), slug).toThrow()
      expect(() => hqDesignPath(slug, "svg"), slug).toThrow()
    }
    expect(() => designPath("x", "png" as never)).toThrow()
  })
})

describe("designFilesOnly", () => {
  const one = (o: object = {}) => ({ filename: "design/x.html", status: "added", ...o })

  test("is true for one added or modified design/<slug>.<ext>", () => {
    expect(designFilesOnly([one()], "x", "html")).toBe(true)
    expect(designFilesOnly([one({ status: "modified" })], "x", "html")).toBe(true)
    expect(designFilesOnly([{ filename: "design/x.svg", status: "added" }], "x", "svg")).toBe(true)
    expect(designFilesOnly([{ filename: "design/x.md", status: "added" }], "x", "md")).toBe(true)
  })

  test("is false for two files, a rename, design/sub/<slug>.html, another slug, no files and a deleted file", () => {
    expect(designFilesOnly([one(), one({ filename: "README.md" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one(), one()], "x", "html")).toBe(false)
    expect(designFilesOnly([], "x", "html")).toBe(false)
    expect(
      designFilesOnly(
        [one({ status: "renamed", previous_filename: "design/old.html" })],
        "x",
        "html",
      ),
    ).toBe(false)
    // a previous name on an otherwise modified file is still a move
    expect(designFilesOnly([one({ previous_filename: "design/old.html" })], "x", "html")).toBe(
      false,
    )
    expect(designFilesOnly([one({ filename: "design/sub/x.html" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ filename: "design/y.html" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ filename: "x.html" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ filename: "design/x.svg" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ filename: "design/X.html" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ status: "removed" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ status: "renamed" })], "x", "html")).toBe(false)
    expect(designFilesOnly([one({ status: "copied" })], "x", "html")).toBe(false)
  })

  test("a slug that is not a slug is false, never a throw", () => {
    expect(designFilesOnly([one({ filename: "design/../x.html" })], "../x", "html")).toBe(false)
  })
})

describe("ownDesignPr", () => {
  const facts = (o: object = {}) => ({
    headRepo: REPO,
    baseRepo: REPO,
    headRef: "agent/design-x-v1",
    authorLogin: BOT,
    authorType: "Bot",
    authorAssociation: "NONE",
    ...o,
  })
  const ctx = { repo: REPO, prefix: PREFIX, botLogin: BOT }

  test("accepts the App's own login and a MEMBER", () => {
    expect(ownDesignPr(facts(), ctx)).toBe(true)
    // login case is not significant to GitHub
    expect(ownDesignPr(facts({ authorLogin: "ACME-Factory[bot]" }), ctx)).toBe(true)
    expect(
      ownDesignPr(
        facts({ authorLogin: "jarod", authorType: "User", authorAssociation: "MEMBER" }),
        ctx,
      ),
    ).toBe(true)
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(
        ownDesignPr(
          facts({ authorLogin: "p", authorType: "User", authorAssociation: association }),
          ctx,
        ),
        association,
      ).toBe(true)
    }
    // repositories compare lower-cased
    expect(ownDesignPr(facts({ headRepo: "Acme/Widgets", baseRepo: "ACME/widgets" }), ctx)).toBe(
      true,
    )
  })

  test("refuses a fork (head repo another, or null), a stranger (NONE, CONTRIBUTOR), a Bot that is not the App, and a ref outside the prefix", () => {
    expect(ownDesignPr(facts({ headRepo: "mallory/widgets" }), ctx)).toBe(false)
    expect(ownDesignPr(facts({ headRepo: null }), ctx)).toBe(false)
    expect(ownDesignPr(facts({ baseRepo: "mallory/widgets" }), ctx)).toBe(false)
    // same head and base, but not the factory repository
    expect(ownDesignPr(facts({ headRepo: "other/repo", baseRepo: "other/repo" }), ctx)).toBe(false)
    for (const association of [
      "NONE",
      "CONTRIBUTOR",
      "FIRST_TIME_CONTRIBUTOR",
      "FIRST_TIMER",
      "",
    ]) {
      expect(
        ownDesignPr(
          facts({ authorLogin: "mallory", authorType: "User", authorAssociation: association }),
          ctx,
        ),
        association,
      ).toBe(false)
    }
    expect(ownDesignPr(facts({ authorLogin: "dependabot[bot]" }), ctx)).toBe(false)
    // a bot with a trusted association is still not the App
    expect(
      ownDesignPr(facts({ authorLogin: "other[bot]", authorAssociation: "MEMBER" }), ctx),
    ).toBe(false)
    // the App's login on a User account, or any other type, is not the App
    expect(ownDesignPr(facts({ authorType: "User" }), ctx)).toBe(false)
    expect(ownDesignPr(facts({ authorType: "Organization" }), ctx)).toBe(false)
    expect(ownDesignPr(facts({ headRef: "factory/design-x-v1" }), ctx)).toBe(false)
    expect(ownDesignPr(facts({ headRef: "agent/bug-y" }), ctx)).toBe(false)
  })

  test("a persona or mention name is not the App: only the login the caller gave counts", () => {
    expect(ownDesignPr(facts({ authorLogin: "foreman[bot]" }), ctx)).toBe(false)
    expect(ownDesignPr(facts({ authorLogin: "foreman" }), ctx)).toBe(false)
    // no login at all given: nobody is the App
    expect(ownDesignPr(facts({ authorLogin: "" }), { ...ctx, botLogin: "" })).toBe(false)
  })
})

describe("the local SpecFields schema", () => {
  const good = {
    outcome: "A new workspace sees a short checklist on first load.",
    outOfScope: ["Email reminders"],
    riskTier: 3,
    riskNote: "Merge stays a founder approval.",
    checks: [
      { key: "first-load", text: "The checklist shows on first load", method: "e2e" },
      { key: "lift", text: "Activation moves", method: "metric", detail: "7 days" },
    ],
    steps: [
      { key: "design", text: "Draft the checklist", role: "design agent" },
      { key: "build", text: "Build it", role: "builder", detail: "behind a flag" },
    ],
  }
  const withSteps = (n: number) => ({
    ...good,
    steps: Array.from({ length: n }, (_, i) => ({
      key: `s${i}`,
      text: `Step ${i}`,
      role: "builder",
    })),
  })
  const table: [string, unknown][] = [
    ["a valid spec", good],
    ["twelve steps", withSteps(12)],
    ["thirteen steps", withSteps(13)],
    ["no steps", { ...good, steps: [] }],
    ["no checks", { ...good, checks: [] }],
    ["a duplicate step key", { ...good, steps: [good.steps[0], good.steps[0]] }],
    ["a duplicate check key", { ...good, checks: [good.checks[0], good.checks[0]] }],
    [
      "a detail on a non-metric check",
      {
        ...good,
        checks: [{ key: "a", text: "t", method: "e2e", detail: "d" }],
      },
    ],
    ["a bad key", { ...good, steps: [{ key: "Bad Key", text: "t", role: "builder" }] }],
    [
      "a key over 40 characters",
      {
        ...good,
        steps: [{ key: "a".repeat(41), text: "t", role: "builder" }],
      },
    ],
    ["a multi-line step", { ...good, steps: [{ key: "a", text: "a\nb", role: "builder" }] }],
    ["an unknown role", { ...good, steps: [{ key: "a", text: "t", role: "boss" }] }],
    [
      "an unknown method",
      {
        ...good,
        checks: [{ key: "a", text: "t", method: "vibes" }],
      },
    ],
    ["an extra key", { ...good, extra: 1 }],
    [
      "an extra key on a step",
      {
        ...good,
        steps: [{ key: "a", text: "t", role: "builder", state: "done" }],
      },
    ],
    ["risk tier 4", { ...good, riskTier: 4 }],
    ["risk tier as text", { ...good, riskTier: "3" }],
    ["a blank line in the outcome", { ...good, outcome: "a\n\nb" }],
    ["an outcome over 2000 characters", { ...good, outcome: "a".repeat(2001) }],
    ["a lone surrogate", { ...good, outcome: "a\ud800b" }],
    ["a NUL byte", { ...good, riskNote: "a\u0000b" }],
    ["ten out-of-scope lines", { ...good, outOfScope: Array.from({ length: 10 }, () => "x") }],
    ["eleven out-of-scope lines", { ...good, outOfScope: Array.from({ length: 11 }, () => "x") }],
    ["a line over 200 characters", { ...good, outOfScope: ["x".repeat(201)] }],
    ["a note over 300 characters", { ...good, riskNote: "x".repeat(301) }],
    ["not an object", "spec"],
  ]

  test.each(table)("accepts and refuses what hq's specFieldsSchema does: %s", (_name, value) => {
    expect(specFieldsSchema.safeParse(value).success).toBe(hqSpecFields.safeParse(value).success)
  })

  test("the table has both accepted and refused cases", () => {
    const verdicts = table.map(([, value]) => hqSpecFields.safeParse(value).success)
    expect(verdicts).toContain(true)
    expect(verdicts).toContain(false)
  })
})

describe("the local copies of hq's spec and design vocabulary", () => {
  // Compared with hq's own exported constants (apps/hq/src/intent/constants.ts), so a role, method
  // or limit that hq changes fails here.
  test("SPEC_CHECK_METHODS, SPEC_STEP_ROLES and SPEC_LIMITS equal hq's", () => {
    expect([...SPEC_CHECK_METHODS]).toEqual([...HQ_CHECK_METHODS])
    expect([...SPEC_STEP_ROLES]).toEqual([...HQ_STEP_ROLES])
    expect({ ...SPEC_LIMITS }).toEqual({ ...HQ_SPEC_LIMITS })
  })

  test("the extension getDesign accepts is exactly hq's DESIGN_EXTENSIONS", async () => {
    const reply = (extension: string) =>
      createHqClient({
        baseUrl: "http://hq.test",
        apiKey: "k",
        fetch: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({ id: "d", slug: "x", name: "X", repo: "a/b", extension }),
              { status: 200 },
            ),
          ),
      }).getDesign("x")
    for (const extension of HQ_EXTENSIONS) {
      await expect(reply(extension), extension).resolves.toMatchObject({ extension })
    }
    for (const extension of ["png", "htm", "svgz", "HTML", ""]) {
      await expect(reply(extension), extension).rejects.toMatchObject({ code: "BAD_REPLY" })
    }
  })
})
