import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { getTableName, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest"

import {
  CHECK_METHODS,
  GOAL_STATES,
  METRIC_SOURCES,
  REFINEMENT_STATUSES,
  type GoalState,
  type MetricSource,
  type RefinementStatus,
} from "../intent/constants"
import { createHqTestDb } from "../testing"
import { type Catalog, catalogViolations, SEED_0005, SEED_WORK } from "./catalog-oracle"
import { HQ_MIGRATIONS_FOLDER } from "./migrations"
import * as schema from "./schema"

// Phase 6 Task 2: the Intent tables (goals, goal_values, specs, spec_item_links, spec_refinements)
// and the migration that adds them (`intent`, 0010). The migration is found by name and by what
// precedes it, never by position from the end, so a later phase's migration cannot break these tests.

// The sha-256 of every file the journal owned before this migration, taken with
// `git show 731e4a2:apps/hq/drizzle/<path> | sha256sum` (lab main with V1 merged).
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
}

// The journal entries before this one, exactly as at 731e4a2: `when` orders the migrations for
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
].map((e) => ({ ...e, breakpoints: true }))

const NEW_TABLES = ["goals", "goal_values", "specs", "spec_item_links", "spec_refinements"] as const
const NEW_INDEXES = [
  "goals_state_idx",
  "goal_values_goal_at_idx",
  "specs_entry_id_unique",
  "specs_goal_idx",
  "spec_item_links_item_id_unique",
  "spec_refinements_one_requested_idx",
]
const NEW_CHECKS = [
  "goals_baseline_ne_target",
  "goal_values_value_finite",
  "spec_refinements_base_version_positive",
  "spec_item_links_step_key_slug",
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

/** The intent entry, found by name; the journal may grow after it. */
function intentEntry() {
  const { entries } = readJournal()
  const i = entries.findIndex((e) => /^\d{4}_intent$/.test(e.tag))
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

describe("the intent migration (files)", () => {
  it("the journal holds <M>_intent right after 0009, every earlier entry unchanged, and its files exist", () => {
    const { entries, i, tag } = intentEntry()
    expect(i, "the intent entry exists").toBeGreaterThanOrEqual(0)
    expect(i).toBe(EARLIER_JOURNAL.length)
    expect(tag.slice(0, 4)).toBe("0010")
    expect(entries.slice(0, EARLIER_JOURNAL.length)).toEqual(EARLIER_JOURNAL)
    expect(entries.map((e) => e.idx)).toEqual(entries.map((_, k) => k))
    // Strictly later than the entry before, or drizzle skips the migration.
    entries.slice(1).forEach((e, k) => expect(e.when, e.tag).toBeGreaterThan(entries[k]?.when ?? 0))
    expect(entries[i]).toMatchObject({ version: "7", breakpoints: true })
    expect(readdirSync(HQ_MIGRATIONS_FOLDER)).toContain(`${tag}.sql`)
    expect(readdirSync(join(HQ_MIGRATIONS_FOLDER, "meta"))).toContain("0010_snapshot.json")
  })

  it("an earlier migration file is byte-identical to main and the journal only gained one entry", () => {
    for (const [path, hash] of Object.entries(EARLIER_FILE_HASHES)) {
      expect(sha256(path), path).toBe(hash)
    }
    const { entries } = readJournal()
    expect(entries.length - EARLIER_JOURNAL.length).toBeGreaterThanOrEqual(1)
    // Every migration file in the folder before the intent one is one of the pinned files.
    const { i } = intentEntry()
    const pinned = new Set(Object.keys(EARLIER_FILE_HASHES).filter((p) => p.endsWith(".sql")))
    const onDisk = readdirSync(HQ_MIGRATIONS_FOLDER).filter((f) => /^000\d_.*\.sql$/.test(f))
    expect(new Set(onDisk)).toEqual(pinned)
    expect(i).toBe(10)
  })

  it("the new migration only adds: no DROP, no ALTER of an existing table, no DELETE, five tables", () => {
    const { tag } = intentEntry()
    const text = read(tag)
    expect(onlyAddsViolations(text)).toEqual([])
    // The foreign keys' own "ON DELETE no action ON UPDATE no action" is not a statement.
    const code = text
      .replace(/^[ \t]*--.*$/gm, "")
      .replaceAll("ON DELETE no action ON UPDATE no action", "")
    expect(code).not.toMatch(/\b(?:DROP|DELETE|TRUNCATE|INHERIT)/i)
    expect(code).not.toMatch(
      /ALTER TABLE "hq"\."(?!(?:goals|goal_values|specs|spec_item_links|spec_refinements)")/,
    )
    const created = statementsOf(text).flatMap((c) =>
      [...c.matchAll(/^CREATE TABLE "hq"\."(\w+)"/g)].map((m) => m[1]),
    )
    expect(created).toHaveLength(NEW_TABLES.length)
    expect(new Set(created)).toEqual(new Set(NEW_TABLES))
  })

  it("the only-add check refuses what would alter or remove an existing thing, however written", () => {
    const real = read(intentEntry().tag).trimEnd()
    const sneaks = [
      "ALTER TABLE hq.entries ADD COLUMN x text;",
      'ALTER TABLE "hq"."work_items" ADD COLUMN "x" text;',
      'DROP TABLE "hq"."goals";',
      'DELETE FROM "hq"."goals";',
      'TRUNCATE "hq"."goals";',
      'DROP TRIGGER "work_item_events_append_only" ON "hq"."work_item_events";',
      'CREATE TABLE "hq"."goals_kids" () INHERITS ("hq"."entries");',
    ]
    for (const s of sneaks) {
      expect(onlyAddsViolations(`${real}\n--> statement-breakpoint\n${s}\n`), s).not.toEqual([])
      expect(onlyAddsViolations(`${real}\n${s}\n`), s).not.toEqual([])
    }
    expect(
      onlyAddsViolations(`-- note\rALTER TABLE hq.entries ADD COLUMN x text;\n${real}`),
    ).not.toEqual([])
    expect(
      onlyAddsViolations(
        `${real}\n--> statement-breakpoint\nALTER TABLE "hq"."specs" ADD CONSTRAINT "k" CHECK (true), INHERIT "hq"."entries";`,
      ),
      "an INHERIT subcommand",
    ).not.toEqual([])
  })

  it("the schema imports the intent vocabulary and the intent folder never imports the schema", () => {
    const folder = join(import.meta.dirname, "..", "intent")
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".ts"))) {
      expect(readFileSync(join(folder, file), "utf8"), file).not.toMatch(
        /from "(?:\.\.\/db|\.\.\/\.\.\/db)(?:\/|")/,
      )
    }
    expect(readFileSync(join(import.meta.dirname, "schema.ts"), "utf8")).toMatch(
      /from "\.\.\/intent\/constants"/,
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

/** The oracle's spec for the real migration, with the text replaceable for a mutant. */
function intentCatalog(over: { m?: string } = {}) {
  const { entries, i, tag } = intentEntry()
  return catalogViolations({
    baseline: entries.slice(0, i).map((e) => e.tag),
    seed: SEED_0005 + SEED_WORK + SEED_POLICY,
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

describe("the intent migration (the catalog, as Postgres reads it)", () => {
  it("the catalog: the migration changes nothing that existed and adds only the five intent tables", async () => {
    expect(await intentCatalog()).toEqual([])
  }, 120_000)

  it("the catalog test refuses what only Postgres's own reading reveals", async () => {
    const m = read(intentEntry().tag)
    const chunk = (sqlText: string) => `${m}\n--> statement-breakpoint\n${sqlText}`
    const mutants: Record<string, { text: string; expect: RegExp }> = {
      "a column added to an existing table": {
        text: chunk('ALTER TABLE "hq"."entries" ADD COLUMN "x" text;'),
        expect: /columns: added to an existing table: hq\.entries/,
      },
      "an UPDATE of an existing table": {
        text: chunk("UPDATE hq.work_items SET title = 'x';"),
        expect: /rows: hq\.work_items changed/,
      },
      "a disabled trigger on an existing table": {
        text: chunk(
          'ALTER TABLE "hq"."work_item_events" DISABLE TRIGGER "work_item_events_append_only";',
        ),
        expect: /triggers: changed or removed/,
      },
      "an extra table": {
        text: chunk('CREATE TABLE "hq"."goal_extras" ("id" text PRIMARY KEY NOT NULL);'),
        expect: /classes: the new tables are not exactly/,
      },
      "an extra index": {
        text: chunk('CREATE INDEX "extra_idx" ON "hq"."goals" USING btree ("name");'),
        expect: /indexes: the new indexes are not exactly/,
      },
    }
    for (const [name, mutant] of Object.entries(mutants)) {
      const violations = await intentCatalog({ m: mutant.text })
      expect(violations, name).not.toEqual([])
      expect(violations.join("\n"), name).toMatch(mutant.expect)
    }
  }, 300_000)
})

describe("the intent tables (types)", () => {
  it("the exports are the five tables of I21", () => {
    expect(
      [
        schema.goals,
        schema.goalValues,
        schema.specs,
        schema.specItemLinks,
        schema.specRefinements,
      ].map(getTableName),
    ).toEqual([...NEW_TABLES])
  })

  it("the text enums match the intent vocabulary", () => {
    type Select<
      T extends { $inferSelect: object },
      K extends keyof T["$inferSelect"],
    > = T["$inferSelect"][K]
    expectTypeOf<Select<typeof schema.goals, "state">>().toEqualTypeOf<GoalState>()
    expectTypeOf<Select<typeof schema.goals, "source">>().toEqualTypeOf<MetricSource>()
    expectTypeOf<
      Select<typeof schema.specRefinements, "status">
    >().toEqualTypeOf<RefinementStatus>()
    expect(GOAL_STATES).toContain("active")
    expect(METRIC_SOURCES).toContain("founder")
    expect(REFINEMENT_STATUSES).toEqual(["requested", "drafted", "cancelled"])
    expect(CHECK_METHODS).toHaveLength(5)
  })
})

describe("the intent tables (in-process Postgres)", () => {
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

  const goal = (id: string, extra = "") =>
    run(
      sql.raw(`INSERT INTO hq.goals (id, name, metric_label, unit, baseline, target, source, state,
        created_by, created_at, updated_at)
      VALUES ('${id}', 'g', 'Activation', '%', 10, 50, 'founder', 'active', 'f1', '${at}', '${at}')
      ${extra}`),
    )
  const entry = (id: string) =>
    run(
      sql.raw(`INSERT INTO hq.entries (id, kind, slug, created_at)
      VALUES ('${id}', 'fact', 'slug-${id}', '${at}')`),
    )
  const item = (id: string) =>
    run(
      sql.raw(`INSERT INTO hq.work_items (id, title, repo, source, state, created_by_type,
        created_by_id, created_at, updated_at, state_changed_at)
      VALUES ('${id}', 't', 'o/r', 'manual', 'signal', 'system', 'system', '${at}', '${at}', '${at}')`),
    )
  const spec = async (id: string, goalId: string) => {
    await entry(`e-${id}`)
    return run(
      sql.raw(`INSERT INTO hq.specs (id, goal_id, entry_id, repo, created_by, created_at)
      VALUES ('${id}', '${goalId}', 'e-${id}', 'o/r', 'f1', '${at}')`),
    )
  }
  const link = (specId: string, step: string, itemId: string) =>
    run(
      sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id, created_by, created_at)
      VALUES ('${specId}', '${step}', '${itemId}', 'f1', '${at}')`),
    )
  const refinement = (id: string, specId: string, status: string) =>
    run(
      sql.raw(`INSERT INTO hq.spec_refinements (id, spec_id, base_version, status, requested_by,
        requested_at) VALUES ('${id}', '${specId}', 1, '${status}', 'f1', '${at}')`),
    )

  it("the columns are the ones I21 names, with their types and nullability", async () => {
    const spec: Record<string, [string, string, "NO" | "YES"][]> = {
      goals: [
        ["id", "text", "NO"],
        ["name", "text", "NO"],
        ["metric_label", "text", "NO"],
        ["unit", "text", "NO"],
        ["baseline", "double precision", "NO"],
        ["target", "double precision", "NO"],
        ["source", "text", "NO"],
        ["state", "text", "NO"],
        ["created_by", "text", "NO"],
        ["created_at", "timestamp with time zone", "NO"],
        ["updated_at", "timestamp with time zone", "NO"],
      ],
      goal_values: [
        ["id", "text", "NO"],
        ["goal_id", "text", "NO"],
        ["value", "double precision", "NO"],
        ["note", "text", "YES"],
        ["entered_by", "text", "NO"],
        ["at", "timestamp with time zone", "NO"],
      ],
      specs: [
        ["id", "text", "NO"],
        ["goal_id", "text", "NO"],
        ["entry_id", "text", "NO"],
        ["repo", "text", "NO"],
        ["created_by", "text", "NO"],
        ["created_at", "timestamp with time zone", "NO"],
      ],
      spec_item_links: [
        ["spec_id", "text", "NO"],
        ["step_key", "text", "NO"],
        ["item_id", "text", "NO"],
        ["created_by", "text", "NO"],
        ["created_at", "timestamp with time zone", "NO"],
      ],
      spec_refinements: [
        ["id", "text", "NO"],
        ["spec_id", "text", "NO"],
        ["base_version", "integer", "NO"],
        ["instructions", "text", "YES"],
        ["status", "text", "NO"],
        ["requested_by", "text", "NO"],
        ["requested_at", "timestamp with time zone", "NO"],
        ["proposal_id", "text", "YES"],
        ["drafted_at", "timestamp with time zone", "YES"],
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
    const keys = await rows(sql`SELECT tc.table_name, kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'hq' AND tc.constraint_type = 'PRIMARY KEY'
        AND tc.table_name = ANY(${sql.raw(`ARRAY['${NEW_TABLES.join("','")}']`)})
      ORDER BY tc.table_name, kcu.ordinal_position`)
    expect(keys.map((r) => [r.table_name, r.column_name])).toEqual([
      ["goal_values", "id"],
      ["goals", "id"],
      ["spec_item_links", "spec_id"],
      ["spec_item_links", "step_key"],
      ["spec_refinements", "id"],
      ["specs", "id"],
    ])
  })

  it("the indexes and foreign keys are the ones I21 names", async () => {
    const found = await rows(sql`SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'hq' AND tablename = ANY(${sql.raw(`ARRAY['${NEW_TABLES.join("','")}']`)})
        AND indexname NOT LIKE '%_pkey'`)
    const byName = Object.fromEntries(found.map((r) => [r.indexname as string, String(r.indexdef)]))
    expect(Object.keys(byName).sort()).toEqual([...NEW_INDEXES].sort())
    expect(byName.goals_state_idx).toMatch(/\(state\)/)
    expect(byName.goal_values_goal_at_idx).toMatch(/\(goal_id, at\)/)
    expect(byName.specs_entry_id_unique).toMatch(/UNIQUE INDEX .*\(entry_id\)/)
    expect(byName.specs_goal_idx).toMatch(/\(goal_id\)/)
    expect(byName.spec_item_links_item_id_unique).toMatch(/UNIQUE INDEX .*\(item_id\)/)
    expect(byName.spec_refinements_one_requested_idx).toMatch(
      /UNIQUE INDEX .*\(spec_id\) WHERE \(\(?status\)? = 'requested'::text\)/,
    )
    const fks = await rows(sql`SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS d
      FROM pg_constraint WHERE contype = 'f' AND connamespace = 'hq'::regnamespace
        AND conrelid::regclass::text = ANY(${sql.raw(`ARRAY['${NEW_TABLES.map((t) => `hq.${t}`).join("','")}']`)})
      ORDER BY 1, 2`)
    expect(fks.map((r) => `${String(r.t)} ${String(r.d)}`)).toEqual(
      [
        "hq.goal_values FOREIGN KEY (goal_id) REFERENCES hq.goals(id)",
        "hq.spec_item_links FOREIGN KEY (item_id) REFERENCES hq.work_items(id)",
        "hq.spec_item_links FOREIGN KEY (spec_id) REFERENCES hq.specs(id)",
        "hq.spec_refinements FOREIGN KEY (proposal_id) REFERENCES hq.proposals(id)",
        "hq.spec_refinements FOREIGN KEY (spec_id) REFERENCES hq.specs(id)",
        "hq.specs FOREIGN KEY (entry_id) REFERENCES hq.entries(id)",
        "hq.specs FOREIGN KEY (goal_id) REFERENCES hq.goals(id)",
      ].sort(),
    )
  })

  it("a goal, its values, a spec, a link and a refinement round-trip", async () => {
    await goal("g-rt")
    await run(sql`INSERT INTO hq.goal_values (id, goal_id, value, note, entered_by, at)
      VALUES ('v1', 'g-rt', 41.5, 'n', 'f1', ${at}), ('v2', 'g-rt', 44, NULL, 'f1', ${at})`)
    await spec("s-rt", "g-rt")
    await item("w-rt")
    await link("s-rt", "step-one", "w-rt")
    await run(sql`INSERT INTO hq.proposals (id, kind, slug, title, body, reason, status,
        proposed_by_type, proposed_by_id, created_at)
      VALUES ('p-rt', 'fact', 'x', 't', '{"text":"x"}'::jsonb, 'r', 'pending', 'agent', 'k', ${at})`)
    await run(sql`INSERT INTO hq.spec_refinements (id, spec_id, base_version, instructions, status,
        requested_by, requested_at, proposal_id, drafted_at)
      VALUES ('r-rt', 's-rt', 2, 'tighten it', 'drafted', 'f1', ${at}, 'p-rt', ${at})`)

    expect(
      await rows(sql`SELECT name, baseline, target, source, state FROM hq.goals WHERE id = 'g-rt'`),
    ).toEqual([{ name: "g", baseline: 10, target: 50, source: "founder", state: "active" }])
    expect(
      await rows(sql`SELECT value, note FROM hq.goal_values WHERE goal_id = 'g-rt' ORDER BY id`),
    ).toEqual([
      { value: 41.5, note: "n" },
      { value: 44, note: null },
    ])
    expect(await rows(sql`SELECT goal_id, entry_id, repo FROM hq.specs WHERE id = 's-rt'`)).toEqual(
      [{ goal_id: "g-rt", entry_id: "e-s-rt", repo: "o/r" }],
    )
    expect(
      await rows(sql`SELECT step_key, item_id FROM hq.spec_item_links WHERE spec_id = 's-rt'`),
    ).toEqual([{ step_key: "step-one", item_id: "w-rt" }])
    expect(
      await rows(sql`SELECT base_version, instructions, status, proposal_id FROM hq.spec_refinements
        WHERE id = 'r-rt'`),
    ).toEqual([
      { base_version: 2, instructions: "tighten it", status: "drafted", proposal_id: "p-rt" },
    ])
  })

  it("two links for one item are refused (unique item_id) and two for one step are refused (primary key)", async () => {
    await goal("g-lk")
    await spec("s-lk", "g-lk")
    await spec("s-lk2", "g-lk")
    for (const id of ["w-lk1", "w-lk2", "w-lk3"]) await item(id)
    await link("s-lk", "build-it", "w-lk1")
    // The same item under another step, and under another spec's step: both refused.
    const sameItem = await refusal(
      sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id, created_by, created_at)
        VALUES ('s-lk', 'other-step', 'w-lk1', 'f1', '${at}')`),
    )
    expect(sameItem.code).toBe("23505")
    expect(sameItem.message).toMatch(/spec_item_links_item_id_unique/)
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id,
        created_by, created_at) VALUES ('s-lk2', 'build-it', 'w-lk1', 'f1', '${at}')`),
        )
      ).code,
    ).toBe("23505")
    // The same step with a different item: the primary key.
    const sameStep = await refusal(
      sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id, created_by, created_at)
        VALUES ('s-lk', 'build-it', 'w-lk2', 'f1', '${at}')`),
    )
    expect(sameStep.code).toBe("23505")
    expect(sameStep.message).toMatch(/spec_item_links_pkey/)
    // The same step key in another spec, with its own item, is fine.
    await link("s-lk2", "build-it", "w-lk3")
    expect(
      await rows(sql`SELECT 1 FROM hq.spec_item_links WHERE item_id LIKE 'w-lk%'`),
    ).toHaveLength(2)
  })

  it("a link needs a real spec and a real work item, and a step key that is a slug", async () => {
    await goal("g-fk")
    await spec("s-fk", "g-fk")
    await item("w-fk")
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id,
        created_by, created_at) VALUES ('nope', 'a', 'w-fk', 'f1', '${at}')`),
        )
      ).code,
    ).toBe("23503")
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id,
        created_by, created_at) VALUES ('s-fk', 'a', 'nope', 'f1', '${at}')`),
        )
      ).code,
    ).toBe("23503")
    for (const bad of ["Build", "a b", "-a", "a--b", ""]) {
      const refused = await refusal(
        sql.raw(`INSERT INTO hq.spec_item_links (spec_id, step_key, item_id, created_by, created_at)
          VALUES ('s-fk', '${bad}', 'w-fk', 'f1', '${at}')`),
      )
      expect(refused.code, bad).toBe("23514")
      expect(refused.message, bad).toMatch(/spec_item_links_step_key_slug/)
    }
  })

  it("a second requested refinement for one spec is refused while a drafted one is not", async () => {
    await goal("g-rf")
    await spec("s-rf", "g-rf")
    await spec("s-rf2", "g-rf")
    await refinement("r-rf1", "s-rf", "requested")
    const second = await refusal(
      sql.raw(`INSERT INTO hq.spec_refinements (id, spec_id, base_version, status, requested_by,
        requested_at) VALUES ('r-rf2', 's-rf', 1, 'requested', 'f1', '${at}')`),
    )
    expect(second.code).toBe("23505")
    expect(second.message).toMatch(/spec_refinements_one_requested_idx/)
    // Any number of drafted or cancelled ones, beside the requested one.
    await refinement("r-rf3", "s-rf", "drafted")
    await refinement("r-rf4", "s-rf", "drafted")
    await refinement("r-rf5", "s-rf", "cancelled")
    // Another spec has its own one.
    await refinement("r-rf6", "s-rf2", "requested")
    // Once the requested one is drafted, a new request is allowed.
    await run(sql`UPDATE hq.spec_refinements SET status = 'drafted' WHERE id = 'r-rf1'`)
    await refinement("r-rf7", "s-rf", "requested")
    expect(
      await rows(
        sql`SELECT id FROM hq.spec_refinements WHERE spec_id = 's-rf' AND status = 'requested'`,
      ),
    ).toEqual([{ id: "r-rf7" }])
  })

  it("a spec has one entry (unique entry_id)", async () => {
    await goal("g-en")
    await spec("s-en", "g-en")
    const second = await refusal(
      sql.raw(`INSERT INTO hq.specs (id, goal_id, entry_id, repo, created_by, created_at)
        VALUES ('s-en2', 'g-en', 'e-s-en', 'o/r', 'f1', '${at}')`),
    )
    expect(second.code).toBe("23505")
    expect(second.message).toMatch(/specs_entry_id_unique/)
    await entry("e-en3")
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.specs (id, goal_id, entry_id, repo, created_by,
        created_at) VALUES ('s-en3', 'nope', 'e-en3', 'o/r', 'f1', '${at}')`),
        )
      ).code,
    ).toBe("23503")
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.specs (id, goal_id, entry_id, repo, created_by,
        created_at) VALUES ('s-en4', 'g-en', 'nope', 'o/r', 'f1', '${at}')`),
        )
      ).code,
    ).toBe("23503")
  })

  it("a goal needs distinct baseline and target, a value must be a finite number, a base version at least 1", async () => {
    const same = await refusal(
      sql.raw(`INSERT INTO hq.goals (id, name, metric_label, unit, baseline, target, source, state,
        created_by, created_at, updated_at)
        VALUES ('g-ck', 'g', 'l', 'u', 5, 5, 'founder', 'draft', 'f1', '${at}', '${at}')`),
    )
    expect(same.code).toBe("23514")
    expect(same.message).toMatch(/goals_baseline_ne_target/)
    await goal("g-ck2")
    for (const v of ["'NaN'::float8", "'Infinity'::float8", "'-Infinity'::float8"]) {
      const refused = await refusal(
        sql.raw(`INSERT INTO hq.goal_values (id, goal_id, value, entered_by, at)
          VALUES ('v-bad', 'g-ck2', ${v}, 'f1', '${at}')`),
      )
      expect(refused.code, v).toBe("23514")
      expect(refused.message, v).toMatch(/goal_values_value_finite/)
    }
    await spec("s-ck", "g-ck2")
    const base = await refusal(
      sql.raw(`INSERT INTO hq.spec_refinements (id, spec_id, base_version, status, requested_by,
        requested_at) VALUES ('r-ck', 's-ck', 0, 'drafted', 'f1', '${at}')`),
    )
    expect(base.code).toBe("23514")
    expect(base.message).toMatch(/spec_refinements_base_version_positive/)
  })

  it("a value needs a goal", async () => {
    expect(
      (
        await refusal(
          sql.raw(`INSERT INTO hq.goal_values (id, goal_id, value, entered_by, at)
      VALUES ('v-x', 'nope', 1, 'f1', '${at}')`),
        )
      ).code,
    ).toBe("23503")
  })
})
