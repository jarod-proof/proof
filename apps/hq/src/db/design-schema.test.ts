import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { getTableName, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest"

import { DESIGN_EXTENSIONS } from "../design/constants"
import { createHqTestDb } from "../testing"
import { type Catalog, catalogViolations, SEED_0005, SEED_WORK } from "./catalog-oracle"
import { HQ_MIGRATIONS_FOLDER } from "./migrations"
import * as schema from "./schema"

// Phase 6 Task 8: the Design tables (designs, design_versions, design_comments, design_replies) and
// the migration that adds them (`designs`, 0011). The migration is found by name and by what
// precedes it, never by position from the end, so a later phase's migration cannot break these tests.

// The sha-256 of every file the journal owned before this migration, taken from lab main b113fdd
// (`git show b113fdd:apps/hq/drizzle/<path> | sha256sum`; V2's intent migration included).
const EARLIER_FILE_HASHES: Record<string, string> = {
  "0000_entries_and_proposals.sql":
    "997aeee718a8c561f71fa53945f2ba3bb733cf351edbe926f8e9ae9e2e636739",
  "0001_entry_versions_append_only.sql":
    "2992fd5306956debe74363fe4734c6f5c9788f93866a75b97edb91848bf4eb8c",
  "0002_runs_and_spend.sql": "8e237d36b7f980d4945d9d70a1ef55d467daaa452d79607d76e98925444dee10",
  "0003_slack_approvals.sql": "7fce8e9ca2834a7762e3de74e7ff63f9affa41fe5b08b7318456d9885cb63703",
  "0004_spend_grant_requests.sql":
    "b8c1100bf8d15b0fc66bd8a464417c54cf3ebc0bc6369c948b74f648a7b84e31",
  "0005_grant_request_amount_max.sql":
    "e500279c0dc705e06fa9b028d97a5e404391ded48a868ab416fad75a5a86a6a3",
  "0006_work_pipeline.sql": "ac0a724e44710d4507c5dde6e8de36e844af5b6e36279dd7e8954d980a93cc96",
  "0007_work_events_append_only.sql":
    "8259052a7819a6cc819c0814e2dec9b136636604627c1605c8cb18c0ed1296b7",
  "0008_autonomy_and_readiness.sql":
    "b21ada87606d9a118a12e30f47a93c1ecb9401d3e77ab3e79dea5145ce949b87",
  "0009_policy_append_only.sql": "5da82d188029ffcdb9ba39f5ad04159f88d170ea54c56c22dd5424cba212e06e",
  "meta/0000_snapshot.json": "aa6157f270e45c124e0768b21aa215954664d1d7699da08b141ec8e5f6621c8a",
  "meta/0001_snapshot.json": "0896050fc32534dde08f9c2cf075460738aa64a0a2575a142a17762386fffd13",
  "meta/0002_snapshot.json": "ad41a9c86f764a7bb5d6b2ef72b091cc36190b1c37e8eeb7c8a0d1237a9883b6",
  "meta/0003_snapshot.json": "ac6e43a95727084073c26c8a980e7a5ee0ceda4e1d4e0febf593b588f185e7db",
  "meta/0004_snapshot.json": "9e8f5023f72262dd08b8447bb7bbb528110dd95aee0bc4e857dbffa5494bec0f",
  "meta/0005_snapshot.json": "0ce98dd730246aabe72d58d15f967d25f37203b6e4a30299cc3e404079461547",
  "meta/0006_snapshot.json": "5669f3b747a031a48d1ba96fbaa47af36e03948963dc4f1b9af97f49d77fe858",
  "meta/0007_snapshot.json": "dceb1b7bf5ffa71094bdfe272911927f2e94928bb9e2e8a76d3ea7e7700f4674",
  "meta/0008_snapshot.json": "87e92de1b6df84396b58dabcb86012df4d6f3858db0eb6f2a59a26133933356b",
  "meta/0009_snapshot.json": "c33a5ae421929de492abe3e85239edc3c68600fdbad7ca8538ddec257cb0f370",
  "0010_intent.sql": "9a107f8c57f1fc4fd4f64a0cd6ef8cdb028ebd4da1f58e19ffa1209a008c93a8",
  "meta/0010_snapshot.json": "38327c60bef2306d9044d889baf4cdc86d2043055fcf634283ec791d52c812f2",
}

// The journal entries before this one, exactly as at b113fdd: `when` orders the migrations for
// drizzle, so an edit to one would change which run.
const EARLIER_JOURNAL = [
  { idx: 0, version: "7", when: 1794945126518, tag: "0000_entries_and_proposals" },
  { idx: 1, version: "7", when: 1794945127251, tag: "0001_entry_versions_append_only" },
  { idx: 2, version: "7", when: 1794947840031, tag: "0002_runs_and_spend" },
  { idx: 3, version: "7", when: 1794961992489, tag: "0003_slack_approvals" },
  { idx: 4, version: "7", when: 1794967936360, tag: "0004_spend_grant_requests" },
  { idx: 5, version: "7", when: 1794970894262, tag: "0005_grant_request_amount_max" },
  { idx: 6, version: "7", when: 1795498405576, tag: "0006_work_pipeline" },
  { idx: 7, version: "7", when: 1795498411231, tag: "0007_work_events_append_only" },
  { idx: 8, version: "7", when: 1795587180525, tag: "0008_autonomy_and_readiness" },
  { idx: 9, version: "7", when: 1795587187194, tag: "0009_policy_append_only" },
  { idx: 10, version: "7", when: 1796076248932, tag: "0010_intent" },
].map((e) => ({ ...e, breakpoints: true }))

const NEW_TABLES = ["designs", "design_versions", "design_comments", "design_replies"] as const
const NEW_INDEXES = [
  "designs_repo_slug_unique",
  "design_versions_design_number_unique",
  "design_versions_branch_unique",
  "design_comments_design_number_unique",
  "design_replies_comment_idx",
]
const NEW_CHECKS = [
  "designs_slug_format",
  "design_versions_number_positive",
  "design_versions_size_bytes_nonneg",
  "design_versions_content_max_bytes",
  "design_comments_number_positive",
  "design_comments_anchor_range",
]

interface JournalEntry {
  idx: number
  version: string
  when: number
  tag: string
  breakpoints: boolean
}
const readJournal = (): { entries: JournalEntry[] } =>
  JSON.parse(readFileSync(join(HQ_MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"))
const sha256 = (path: string) =>
  createHash("sha256")
    .update(readFileSync(join(HQ_MIGRATIONS_FOLDER, path)))
    .digest("hex")
const read = (tag: string) => readFileSync(join(HQ_MIGRATIONS_FOLDER, `${tag}.sql`), "utf8")

/** The designs entry, found by name; the journal may grow after it. */
function designsEntry() {
  const { entries } = readJournal()
  const i = entries.findIndex((e) => /^\d{4}_designs$/.test(e.tag))
  return { entries, i, tag: entries[i]?.tag ?? "" }
}

/** The chunks of a migration as drizzle runs them, leading blank and comment lines dropped. */
function statementsOf(text: string): string[] {
  return text
    .split("--> statement-breakpoint")
    .map((chunk) => {
      const lines = chunk.split("\n")
      let first = 0
      while (first < lines.length && /^[ \t]*(--.*)?$/.test(lines[first] ?? "")) first++
      return lines.slice(first).join("\n").trim()
    })
    .filter((chunk) => chunk.length > 0)
}

const T = `"hq"\\."(?:${NEW_TABLES.join("|")})"`
/** The only forms the migration may contain; each must match a whole chunk. */
const ALLOWED_STATEMENTS: readonly RegExp[] = [
  new RegExp(`^CREATE TABLE ${T} \\([^;]*\\);?$`),
  new RegExp(`^ALTER TABLE ${T} ADD CONSTRAINT "\\w+" [^;]*;?$`),
  new RegExp(`^CREATE (?:UNIQUE )?INDEX "\\w+" ON ${T} [^;]*;?$`),
]

/** Why a migration file is not purely additive; empty when it is. */
function onlyAddsViolations(text: string): string[] {
  const found: string[] = []
  if (/\r/.test(text)) found.push("a carriage return (Postgres reads it as a line end)")
  for (const chunk of statementsOf(text)) {
    if (!ALLOWED_STATEMENTS.some((re) => re.test(chunk))) {
      found.push(`not an allowed form: ${chunk.slice(0, 80)}`)
      continue
    }
    if (/\bINHERITS?\b/i.test(chunk)) found.push(`inheritance: ${chunk.slice(0, 80)}`)
  }
  return found
}

describe("the designs migration (files)", () => {
  it("the journal holds <M>_designs right after 0010_intent, every earlier entry unchanged, and its files exist", () => {
    const { entries, i, tag } = designsEntry()
    expect(i, "the designs entry exists").toBeGreaterThanOrEqual(0)
    expect(i).toBe(EARLIER_JOURNAL.length)
    expect(tag.slice(0, 4)).toBe("0011")
    expect(entries.slice(0, EARLIER_JOURNAL.length)).toEqual(EARLIER_JOURNAL)
    expect(entries.map((e) => e.idx)).toEqual(entries.map((_, k) => k))
    // Strictly later than the entry before, or drizzle skips the migration.
    entries.slice(1).forEach((e, k) => expect(e.when, e.tag).toBeGreaterThan(entries[k]?.when ?? 0))
    expect(entries[i]).toMatchObject({ version: "7", breakpoints: true })
    expect(readdirSync(HQ_MIGRATIONS_FOLDER)).toContain(`${tag}.sql`)
    expect(readdirSync(join(HQ_MIGRATIONS_FOLDER, "meta"))).toContain("0011_snapshot.json")
  })

  it("earlier migrations are byte-identical and this one only adds", () => {
    for (const [path, hash] of Object.entries(EARLIER_FILE_HASHES)) {
      expect(sha256(path), path).toBe(hash)
    }
    const { entries, i } = designsEntry()
    expect(entries.length - EARLIER_JOURNAL.length).toBeGreaterThanOrEqual(1)
    // Every migration file in the folder up to the designs one is one of the pinned files.
    const pinned = new Set(Object.keys(EARLIER_FILE_HASHES).filter((p) => p.endsWith(".sql")))
    const onDisk = readdirSync(HQ_MIGRATIONS_FOLDER).filter((f) => /^00(?:0\d|10)_.*\.sql$/.test(f))
    expect(new Set(onDisk)).toEqual(pinned)
    expect(i).toBe(11)
    const text = read(designsEntry().tag)
    expect(onlyAddsViolations(text)).toEqual([])
    // The foreign keys' own "ON DELETE no action ON UPDATE no action" is not a statement.
    const code = text
      .replace(/^[ \t]*--.*$/gm, "")
      .replaceAll("ON DELETE no action ON UPDATE no action", "")
    expect(code).not.toMatch(/\b(?:DROP|DELETE|TRUNCATE|INHERIT)/i)
    expect(code).not.toMatch(
      /ALTER TABLE "hq"\."(?!(?:designs|design_versions|design_comments|design_replies)")/,
    )
    const created = statementsOf(text).flatMap((c) =>
      [...c.matchAll(/^CREATE TABLE "hq"\."(\w+)"/g)].map((m) => m[1]),
    )
    expect(created).toHaveLength(NEW_TABLES.length)
    expect(new Set(created)).toEqual(new Set(NEW_TABLES))
  })

  it("the only-add check refuses what would alter or remove an existing thing, however written", () => {
    const real = read(designsEntry().tag).trimEnd()
    const sneaks = [
      "ALTER TABLE hq.entries ADD COLUMN x text;",
      'ALTER TABLE "hq"."specs" ADD COLUMN "x" text;',
      'DROP TABLE "hq"."designs";',
      'DELETE FROM "hq"."designs";',
      'TRUNCATE "hq"."designs";',
      'CREATE TABLE "hq"."design_kids" () INHERITS ("hq"."entries");',
    ]
    for (const s of sneaks) {
      expect(onlyAddsViolations(`${real}\n--> statement-breakpoint\n${s}\n`), s).not.toEqual([])
      expect(onlyAddsViolations(`${real}\n${s}\n`), s).not.toEqual([])
    }
  })

  it("the schema imports the design vocabulary and the design folder never imports the schema", () => {
    const folder = join(import.meta.dirname, "..", "design")
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".ts"))) {
      expect(readFileSync(join(folder, file), "utf8"), file).not.toMatch(
        /from "(?:\.\.\/db|\.\.\/\.\.\/db)(?:\/|")/,
      )
    }
    expect(readFileSync(join(import.meta.dirname, "schema.ts"), "utf8")).toMatch(
      /from "\.\.\/design\/constants"/,
    )
  })
})

/** One row in each table the baseline (0000 to 0009) leaves beyond SEED_0005 and SEED_WORK. */
const SEED_POLICY = `
  INSERT INTO hq.autonomy_policies (version, config, created_at, created_by, note)
    VALUES (1, '{"k":1}'::jsonb, now(), 'founder-1', 'n');
  INSERT INTO hq.policy_audit (at, kind, actor_type, actor_id, subject, message)
    VALUES (now(), 'policy_saved', 'founder', 'founder-1', 's', 'm');
  INSERT INTO hq.readiness_results (id, repo, check_id, status, detail, evidence, probed_at, recorded_by)
    VALUES ('rr1', 'o/r', 'one_command', 'pass', 'd', '["a"]'::jsonb, now(), 'agent');
  INSERT INTO hq.readiness_attestations (id, repo, check_id, note, attested_by, attested_at, expires_at)
    VALUES ('ra1', 'o/r', 'feature_flags', 'n', 'founder-1', now(), now());
  INSERT INTO hq.readiness_probe_requests (id, repo, requested_by, requested_at)
    VALUES ('rp1', 'o/r', 'founder-1', now());
  INSERT INTO hq.readiness_setups (id, repo, check_id, journey_id, item_id, created_by, created_at)
    VALUES ('rs1', 'o/r', 'e2e_core_journeys', 'checkout', 'w1', 'founder-1', now());
`

/** One row in each of the five intent tables (0010), after SEED_WORK's item w1 and SEED_0005's e1. */
const SEED_INTENT = `
  INSERT INTO hq.goals (id, name, metric_label, unit, baseline, target, source, state, created_by,
    created_at, updated_at)
    VALUES ('go1', 'g', 'Activation', '%', 10, 50, 'founder', 'active', 'f1', now(), now());
  INSERT INTO hq.goal_values (id, goal_id, value, entered_by, at)
    VALUES ('gv1', 'go1', 12, 'f1', now());
  INSERT INTO hq.specs (id, goal_id, entry_id, repo, created_by, created_at)
    VALUES ('sp1', 'go1', 'e1', 'o/r', 'f1', now());
  INSERT INTO hq.spec_item_links (spec_id, step_key, item_id, created_by, created_at)
    VALUES ('sp1', 'step-one', 'w1', 'f1', now());
  INSERT INTO hq.spec_refinements (id, spec_id, base_version, status, requested_by, requested_at)
    VALUES ('sr1', 'sp1', 1, 'requested', 'f1', now());
`

/** The oracle's spec for the real migration, with the text replaceable for a mutant. */
function designsCatalog(over: { m?: string } = {}) {
  const { entries, i, tag } = designsEntry()
  return catalogViolations({
    baseline: entries.slice(0, i).map((e) => e.tag),
    seed: SEED_0005 + SEED_WORK + SEED_POLICY + SEED_INTENT,
    apply: [over.m ?? read(tag)],
    newTables: [...NEW_TABLES],
    newSequences: [],
    newTriggers: [],
    newFunctions: [],
    newIndexes: NEW_INDEXES,
    extra: (added: Catalog) => {
      const own = (added.constraints ?? []).map((r) => r.d.split(" ")[0])
      return NEW_CHECKS.filter((n) => !own.includes(n)).map(
        (n) => `constraints: ${n} is not a new constraint`,
      )
    },
  })
}

describe("the designs migration (the catalog, as Postgres reads it)", () => {
  it("earlier migrations are byte-identical and this one only adds: the catalog changes nothing that existed and adds only the four design tables", async () => {
    expect(await designsCatalog()).toEqual([])
  }, 120_000)

  it("the catalog test refuses what only Postgres's own reading reveals", async () => {
    const m = read(designsEntry().tag)
    const chunk = (sqlText: string) => `${m}\n--> statement-breakpoint\n${sqlText}`
    const mutants: Record<string, { text: string; expect: RegExp }> = {
      "a column added to an existing table": {
        text: chunk('ALTER TABLE "hq"."goals" ADD COLUMN "x" text;'),
        expect: /columns: added to an existing table: hq\.goals/,
      },
      "an UPDATE of an existing table": {
        text: chunk("UPDATE hq.specs SET repo = 'x';"),
        expect: /rows: hq\.specs changed/,
      },
      "an extra table": {
        text: chunk('CREATE TABLE "hq"."design_extras" ("id" text PRIMARY KEY NOT NULL);'),
        expect: /classes: the new tables are not exactly/,
      },
      "an extra index": {
        text: chunk('CREATE INDEX "extra_idx" ON "hq"."designs" USING btree ("name");'),
        expect: /indexes: the new indexes are not exactly/,
      },
    }
    for (const [name, mutant] of Object.entries(mutants)) {
      const violations = await designsCatalog({ m: mutant.text })
      expect(violations, name).not.toEqual([])
      expect(violations.join("\n"), name).toMatch(mutant.expect)
    }
  }, 300_000)
})

describe("the design tables (types)", () => {
  it("the exports are the four tables of I21", () => {
    expect(
      [schema.designs, schema.designVersions, schema.designComments, schema.designReplies].map(
        getTableName,
      ),
    ).toEqual([...NEW_TABLES])
  })

  it("the text enums match the design vocabulary", () => {
    type Select<
      T extends { $inferSelect: object },
      K extends keyof T["$inferSelect"],
    > = T["$inferSelect"][K]
    expectTypeOf<Select<typeof schema.designs, "extension">>().toEqualTypeOf<
      (typeof DESIGN_EXTENSIONS)[number]
    >()
    expectTypeOf<Select<typeof schema.designComments, "authorType">>().toEqualTypeOf<
      "person" | "agent"
    >()
    expectTypeOf<Select<typeof schema.designComments, "status">>().toEqualTypeOf<
      "open" | "resolved"
    >()
    expectTypeOf<Select<typeof schema.designVersions, "prState">>().toEqualTypeOf<
      "open" | "merged" | "closed" | null
    >()
  })
})

describe("the design tables (in-process Postgres)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  const at = "2030-01-01T00:00:00Z"
  const run = (q: ReturnType<typeof sql>) => test.db.execute(q)
  const rows = async (q: ReturnType<typeof sql>) => (await run(q)).rows as Record<string, unknown>[]
  /** What the database said when it refused: the driver error's message and SQLSTATE. */
  async function refusal(q: ReturnType<typeof sql>): Promise<{ message: string; code: string }> {
    const error = await run(q).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error, "the statement was refused").not.toBeNull()
    const cause = ((error as { cause?: unknown }).cause ?? error) as {
      message?: string
      code?: string
    }
    return { message: String(cause.message), code: String(cause.code) }
  }

  const design = (id: string, slug = id, repo = "o/r") =>
    run(
      sql.raw(`INSERT INTO hq.designs (id, slug, repo, name, extension, created_by, created_at)
      VALUES ('${id}', '${slug}', '${repo}', 'N', 'svg', 'f1', '${at}')`),
    )
  const version = (id: string, designId: string, n: number, branch: string, extra = "") =>
    run(
      sql.raw(`INSERT INTO hq.design_versions (id, design_id, number, branch, head_sha, summary,
        size_bytes, created_at) VALUES ('${id}', '${designId}', ${n}, '${branch}', 'abc', 's',
        ${extra || "10"}, '${at}')`),
    )
  const comment = (id: string, designId: string, n: number, anchor = "NULL, NULL") =>
    run(
      sql.raw(`INSERT INTO hq.design_comments (id, design_id, number, version_number, anchor_x,
        anchor_y, body, author_type, author_id, status, created_at)
        VALUES ('${id}', '${designId}', ${n}, 1, ${anchor}, 'b', 'person', 'f1', 'open', '${at}')`),
    )

  it("the columns are the ones I21 names, with their types and nullability", async () => {
    const ts = "timestamp with time zone"
    const spec: Record<string, [string, string, "NO" | "YES"][]> = {
      designs: [
        ["id", "text", "NO"],
        ["slug", "text", "NO"],
        ["repo", "text", "NO"],
        ["name", "text", "NO"],
        ["extension", "text", "NO"],
        ["brief", "text", "YES"],
        ["spec_id", "text", "YES"],
        ["revision_requested_at", ts, "YES"],
        ["created_by", "text", "NO"],
        ["created_at", ts, "NO"],
      ],
      design_versions: [
        ["id", "text", "NO"],
        ["design_id", "text", "NO"],
        ["number", "integer", "NO"],
        ["branch", "text", "NO"],
        ["head_sha", "text", "NO"],
        ["pr_head_sha", "text", "YES"],
        ["summary", "text", "NO"],
        ["content", "text", "YES"],
        ["size_bytes", "integer", "NO"],
        ["pr_number", "integer", "YES"],
        ["pr_state", "text", "YES"],
        ["merged_at", ts, "YES"],
        ["accepted_by", "text", "YES"],
        ["accepted_at", ts, "YES"],
        ["accepted_head_sha", "text", "YES"],
        ["created_at", ts, "NO"],
      ],
      design_comments: [
        ["id", "text", "NO"],
        ["design_id", "text", "NO"],
        ["number", "integer", "NO"],
        ["version_number", "integer", "NO"],
        ["anchor_x", "integer", "YES"],
        ["anchor_y", "integer", "YES"],
        ["body", "text", "NO"],
        ["author_type", "text", "NO"],
        ["author_id", "text", "NO"],
        ["status", "text", "NO"],
        ["resolved_in_version", "integer", "YES"],
        ["resolved_at", ts, "YES"],
        ["created_at", ts, "NO"],
      ],
      design_replies: [
        ["id", "text", "NO"],
        ["comment_id", "text", "NO"],
        ["body", "text", "NO"],
        ["author_type", "text", "NO"],
        ["author_id", "text", "NO"],
        ["in_version", "integer", "YES"],
        ["asks_founder", "boolean", "NO"],
        ["created_at", ts, "NO"],
      ],
    }
    for (const [table, columns] of Object.entries(spec)) {
      const found = await rows(sql`SELECT column_name, data_type, is_nullable
        FROM information_schema.columns WHERE table_schema = 'hq' AND table_name = ${table}
        ORDER BY ordinal_position`)
      expect(
        found.map((r) => [r.column_name, r.data_type, r.is_nullable]),
        table,
      ).toEqual(columns)
    }
  })

  it("the indexes and foreign keys are the ones I21 names", async () => {
    const found = await rows(sql`SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'hq' AND tablename = ANY(${sql.raw(`ARRAY['${NEW_TABLES.join("','")}']`)})
        AND indexname NOT LIKE '%_pkey'`)
    const byName = Object.fromEntries(found.map((r) => [r.indexname as string, String(r.indexdef)]))
    expect(Object.keys(byName).sort()).toEqual([...NEW_INDEXES].sort())
    expect(byName.designs_repo_slug_unique).toMatch(/UNIQUE INDEX .*\(repo, slug\)/)
    expect(byName.design_versions_design_number_unique).toMatch(
      /UNIQUE INDEX .*\(design_id, number\)/,
    )
    expect(byName.design_versions_branch_unique).toMatch(/UNIQUE INDEX .*\(branch\)/)
    expect(byName.design_comments_design_number_unique).toMatch(
      /UNIQUE INDEX .*\(design_id, number\)/,
    )
    expect(byName.design_replies_comment_idx).not.toMatch(/UNIQUE/)
    expect(byName.design_replies_comment_idx).toMatch(/\(comment_id\)/)
    const fks = await rows(sql`SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS d
      FROM pg_constraint WHERE contype = 'f' AND connamespace = 'hq'::regnamespace
        AND conrelid::regclass::text = ANY(${sql.raw(`ARRAY['${NEW_TABLES.map((t) => `hq.${t}`).join("','")}']`)})
      ORDER BY 1, 2`)
    expect(fks.map((r) => `${String(r.t)} ${String(r.d)}`)).toEqual(
      [
        "hq.designs FOREIGN KEY (spec_id) REFERENCES hq.specs(id)",
        "hq.design_versions FOREIGN KEY (design_id) REFERENCES hq.designs(id)",
        "hq.design_comments FOREIGN KEY (design_id) REFERENCES hq.designs(id)",
        "hq.design_replies FOREIGN KEY (comment_id) REFERENCES hq.design_comments(id)",
      ].sort(),
    )
  })

  it("a design, versions, comments and replies round-trip", async () => {
    await design("d-rt", "onboarding-checklist")
    await run(sql`INSERT INTO hq.design_versions (id, design_id, number, branch, head_sha, pr_head_sha,
        summary, content, size_bytes, pr_number, pr_state, merged_at, accepted_by, accepted_at,
        accepted_head_sha, created_at)
      VALUES ('v-rt1', 'd-rt', 1, 'agent/design-onboarding-checklist-v1', 'a1', NULL, 's1',
        '<svg/>', 6, NULL, NULL, NULL, NULL, NULL, NULL, ${at}),
        ('v-rt2', 'd-rt', 2, 'agent/design-onboarding-checklist-v2', 'a2', 'a2', 's2', NULL, 0,
        7, 'open', NULL, 'f1', ${at}, 'a2', ${at})`)
    await comment("c-rt1", "d-rt", 1, "25, 75")
    await comment("c-rt2", "d-rt", 2)
    await run(sql`INSERT INTO hq.design_replies (id, comment_id, body, author_type, author_id,
        in_version, asks_founder, created_at)
      VALUES ('r-rt1', 'c-rt1', 'done', 'agent', 'key1', 2, false, ${at}),
        ('r-rt2', 'c-rt1', 'which?', 'agent', 'key1', NULL, true, ${at})`)

    expect(
      await rows(sql`SELECT slug, repo, extension, brief, spec_id, revision_requested_at
        FROM hq.designs WHERE id = 'd-rt'`),
    ).toEqual([
      {
        slug: "onboarding-checklist",
        repo: "o/r",
        extension: "svg",
        brief: null,
        spec_id: null,
        revision_requested_at: null,
      },
    ])
    expect(
      await rows(sql`SELECT number, branch, content, size_bytes, pr_state, accepted_by,
        accepted_head_sha FROM hq.design_versions WHERE design_id = 'd-rt' ORDER BY number`),
    ).toEqual([
      {
        number: 1,
        branch: "agent/design-onboarding-checklist-v1",
        content: "<svg/>",
        size_bytes: 6,
        pr_state: null,
        accepted_by: null,
        accepted_head_sha: null,
      },
      {
        number: 2,
        branch: "agent/design-onboarding-checklist-v2",
        content: null,
        size_bytes: 0,
        pr_state: "open",
        accepted_by: "f1",
        accepted_head_sha: "a2",
      },
    ])
    expect(
      await rows(sql`SELECT number, anchor_x, anchor_y, status FROM hq.design_comments
        WHERE design_id = 'd-rt' ORDER BY number`),
    ).toEqual([
      { number: 1, anchor_x: 25, anchor_y: 75, status: "open" },
      { number: 2, anchor_x: null, anchor_y: null, status: "open" },
    ])
    expect(
      await rows(sql`SELECT body, in_version, asks_founder FROM hq.design_replies
        WHERE comment_id = 'c-rt1' ORDER BY id`),
    ).toEqual([
      { body: "done", in_version: 2, asks_founder: false },
      { body: "which?", in_version: null, asks_founder: true },
    ])
  })

  it("a design links to a spec", async () => {
    await run(sql`INSERT INTO hq.goals (id, name, metric_label, unit, baseline, target, source,
        state, created_by, created_at, updated_at)
      VALUES ('g-sp', 'g', 'm', '%', 1, 2, 'founder', 'active', 'f1', ${at}, ${at})`)
    await run(sql`INSERT INTO hq.entries (id, kind, slug, created_at)
      VALUES ('e-sp', 'spec', 'sp', ${at})`)
    await run(sql`INSERT INTO hq.specs (id, goal_id, entry_id, repo, created_by, created_at)
      VALUES ('s-sp', 'g-sp', 'e-sp', 'o/r', 'f1', ${at})`)
    await run(sql`INSERT INTO hq.designs (id, slug, repo, name, extension, spec_id, created_by,
        created_at) VALUES ('d-sp', 'with-spec', 'o/r', 'N', 'md', 's-sp', 'f1', ${at})`)
    const e = await refusal(sql`INSERT INTO hq.designs (id, slug, repo, name, extension, spec_id,
        created_by, created_at) VALUES ('d-sp2', 'bad-spec', 'o/r', 'N', 'md', 'nope', 'f1', ${at})`)
    expect(e.code).toBe("23503")
  })

  it("a design slug is unique per repo, not across repos", async () => {
    await design("d-u1", "same-slug", "o/a")
    await design("d-u2", "same-slug", "o/b")
    const e = await refusal(sql`INSERT INTO hq.designs (id, slug, repo, name, extension,
        created_by, created_at) VALUES ('d-u3', 'same-slug', 'o/a', 'N', 'html', 'f1', ${at})`)
    expect(e.code).toBe("23505")
    expect(e.message).toMatch(/designs_repo_slug_unique/)
  })

  it("two versions with one branch are refused", async () => {
    await design("d-b1")
    await design("d-b2")
    await version("v-b1", "d-b1", 1, "agent/design-x-v1")
    const e = await refusal(
      sql.raw(`INSERT INTO hq.design_versions (id, design_id, number, branch,
        head_sha, summary, size_bytes, created_at)
      VALUES ('v-b2', 'd-b2', 1, 'agent/design-x-v1', 'abc', 's', 1, '${at}')`),
    )
    expect(e.code).toBe("23505")
    expect(e.message).toMatch(/design_versions_branch_unique/)
  })

  it("two versions with one number in a design are refused, and number 1 exists in each design", async () => {
    await design("d-n1")
    await design("d-n2")
    await version("v-n1", "d-n1", 1, "agent/design-n1-v1")
    await version("v-n2", "d-n2", 1, "agent/design-n2-v1")
    const e = await refusal(
      sql.raw(`INSERT INTO hq.design_versions (id, design_id, number, branch,
        head_sha, summary, size_bytes, created_at)
      VALUES ('v-n3', 'd-n1', 1, 'agent/design-n1-v1b', 'abc', 's', 1, '${at}')`),
    )
    expect(e.code).toBe("23505")
    expect(e.message).toMatch(/design_versions_design_number_unique/)
  })

  it("two comments with one number in a design are refused", async () => {
    await design("d-c1")
    await design("d-c2")
    await comment("c-1", "d-c1", 1)
    await comment("c-2", "d-c2", 1)
    const e = await refusal(
      sql.raw(`INSERT INTO hq.design_comments (id, design_id, number,
        version_number, body, author_type, author_id, status, created_at)
      VALUES ('c-3', 'd-c1', 1, 1, 'b', 'agent', 'k', 'open', '${at}')`),
    )
    expect(e.code).toBe("23505")
    expect(e.message).toMatch(/design_comments_design_number_unique/)
  })

  it("the checks refuse a bad slug, number, size and anchor, and accept the edges", async () => {
    await design("d-k")
    for (const bad of ["Bad", "a--b", "-a", "a/b", "a..b", ""]) {
      const e = await refusal(
        sql.raw(`INSERT INTO hq.designs (id, slug, repo, name, extension, created_by, created_at)
          VALUES ('d-bad', '${bad}', 'o/r', 'N', 'html', 'f1', '${at}')`),
      )
      expect(e.message, bad).toMatch(/designs_slug_format/)
    }
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.design_versions (id, design_id, number, branch,
        head_sha, summary, size_bytes, created_at)
        VALUES ('v-k0', 'd-k', 0, 'b0', 'abc', 's', 1, '${at}')`),
        )
      ).message,
    ).toMatch(/design_versions_number_positive/)
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.design_versions (id, design_id, number, branch,
        head_sha, summary, size_bytes, created_at)
        VALUES ('v-ks', 'd-k', 1, 'bs', 'abc', 's', -1, '${at}')`),
        )
      ).message,
    ).toMatch(/design_versions_size_bytes_nonneg/)
    // The content cap counts UTF-8 bytes: 66 667 three-byte characters are 200 001 bytes.
    const content = (n: number) => sql`INSERT INTO hq.design_versions (id, design_id, number,
        branch, head_sha, summary, content, size_bytes, created_at)
      VALUES (${`v-kc${n}`}, 'd-k', ${n}, ${`bc${n}`}, 'abc', 's', repeat(${"\u20ac"}, ${n}), 1, ${at})`
    expect((await refusal(content(66_667))).message).toMatch(/design_versions_content_max_bytes/)
    await run(content(66_666))
    // A file over the cap is recorded without a snapshot: its real size is stored.
    await version("v-k-big", "d-k", 3, "bk-big", "250000")
    await version("v-k-lo", "d-k", 1, "bk-lo", "0")
    await version("v-k-hi", "d-k", 2, "bk-hi", "200000")
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.design_comments (id, design_id, number,
        version_number, body, author_type, author_id, status, created_at)
        VALUES ('c-k0', 'd-k', 0, 1, 'b', 'agent', 'k', 'open', '${at}')`),
        )
      ).message,
    ).toMatch(/design_comments_number_positive/)
    for (const anchor of ["101, 5", "5, 101", "-1, 5", "5, -1", "5, NULL", "NULL, 5"]) {
      expect(
        (
          await refusal(
            sql.raw(`INSERT INTO hq.design_comments (id, design_id, number,
          version_number, anchor_x, anchor_y, body, author_type, author_id, status, created_at)
          VALUES ('c-ka', 'd-k', 9, 1, ${anchor}, 'b', 'person', 'f1', 'open', '${at}')`),
          )
        ).message,
        anchor,
      ).toMatch(/design_comments_anchor_range/)
    }
    await comment("c-k-lo", "d-k", 1, "0, 0")
    await comment("c-k-hi", "d-k", 2, "100, 100")
  })

  it("a row cannot point at a design or comment that does not exist", async () => {
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.design_versions (id, design_id, number, branch,
        head_sha, summary, size_bytes, created_at)
        VALUES ('v-x', 'nope', 1, 'bx', 'abc', 's', 1, '${at}')`),
        )
      ).code,
    ).toBe("23503")
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.design_replies (id, comment_id, body, author_type,
        author_id, asks_founder, created_at)
        VALUES ('r-x', 'nope', 'b', 'agent', 'k', false, '${at}')`),
        )
      ).code,
    ).toBe("23503")
  })
})
