import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { getTableName, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest"

import { createHqTestDb } from "../testing"
import { type Catalog, catalogViolations, SEED_0005, SEED_WORK } from "./catalog-oracle"
import { HQ_MIGRATIONS_FOLDER } from "./migrations"
import * as schema from "./schema"
import {
  EXPERIMENT_DECISIONS,
  EXPERIMENT_STATUSES,
  LADDER_CLASSES,
  type ExperimentDecision,
  type ExperimentStatus,
} from "../tuning/constants"

// Phase 7 Task 8: the tuning tables (experiments, experiment_events, tuning_proposals) and the two
// migrations that add them (`tuning`, 0012, the tables; `tuning_append_only`, 0013, the trigger).
// The migrations are found by name and adjacency, never by position from the end, so a later
// phase's migration cannot break these tests.

// The sha-256 of every file the journal owned before these two migrations, taken from lab main
// e9ac4a9 (`git show e9ac4a9:apps/hq/drizzle/<path> | sha256sum`; the designs migration included).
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
  "0011_designs.sql": "ba4a0602cb7a216383246fd6a51197c8d2e3f4c5c779512534f27cd9e1eab6fd",
  "meta/0011_snapshot.json": "daa51870661977f3174c5d6f23e17a58ce5cf60d3a87201cbb52c8ff5dc6c047",
}

// The journal entries before these two, exactly as at e9ac4a9: `when` orders the migrations for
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
  { idx: 11, version: "7", when: 1796078989512, tag: "0011_designs" },
].map((e) => ({ ...e, breakpoints: true }))

const NEW_TABLES = ["experiments", "experiment_events", "tuning_proposals"] as const
const NEW_INDEXES = [
  "experiments_number_unique",
  "experiments_status_idx",
  "experiment_events_experiment_idx",
  "tuning_proposals_dedupe_key_unique",
]
const NEW_CHECKS = [
  "experiments_title_length",
  "experiments_hypothesis_length",
  "experiments_changes_count",
  "experiments_guardrails_count",
  "experiments_window_n_positive",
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

/** The two new entries, found by name; the journal may grow after them. */
function tuningEntries() {
  const { entries } = readJournal()
  const a = entries.findIndex((e) => /^\d{4}_tuning$/.test(e.tag))
  const b = entries.findIndex((e) => /^\d{4}_tuning_append_only$/.test(e.tag))
  return { entries, a, b }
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
/** The only forms the two migrations may contain; each must match a whole chunk. */
const ALLOWED_STATEMENTS: readonly RegExp[] = [
  new RegExp(`^CREATE TABLE ${T} \\([^;]*\\);?$`),
  new RegExp(`^ALTER TABLE ${T} ADD CONSTRAINT "\\w+" [^;]*;?$`),
  new RegExp(`^CREATE (?:UNIQUE )?INDEX "\\w+" ON ${T} [^;]*;?$`),
  /^CREATE FUNCTION "hq"\."\w+"\(\) RETURNS trigger AS \$\$(?:(?!\$\$)[\s\S])*\$\$ LANGUAGE plpgsql;?$/,
  new RegExp(
    `^CREATE TRIGGER "\\w+"\\s+BEFORE (?:UPDATE|DELETE)(?: OR (?:UPDATE|DELETE))* ON ${T}\\s+FOR EACH ROW EXECUTE FUNCTION "hq"\\."\\w+"\\(\\);?$`,
  ),
]
const BODY_FORBIDDEN = /\b(?:ALTER|DROP|TRUNCATE|DELETE|UPDATE|INSERT|CREATE)\b/i

/** Why a migration file is not purely additive; empty when it is. */
function onlyAddsViolations(text: string): string[] {
  const found: string[] = []
  if (/\r/.test(text)) found.push("a carriage return (Postgres reads it as a line end)")
  for (const chunk of statementsOf(text)) {
    if (!ALLOWED_STATEMENTS.some((re) => re.test(chunk))) {
      found.push(`not an allowed form: ${chunk.slice(0, 80)}`)
      continue
    }
    const body = /\$\$([\s\S]*)\$\$/.exec(chunk)?.[1]
    if (body !== undefined && BODY_FORBIDDEN.test(body)) found.push(`function body: ${body}`)
    if (/\bINHERITS?\b/i.test(chunk.replace(/\$\$[\s\S]*\$\$/, "")))
      found.push(`inheritance: ${chunk.slice(0, 80)}`)
  }
  return found
}

describe("the tuning migrations (files)", () => {
  it("the journal ends with tuning_append_only", () => {
    const { entries, a, b } = tuningEntries()
    expect(a, "the tuning entry exists").toBeGreaterThanOrEqual(0)
    expect(b, "the append-only entry follows it directly").toBe(a + 1)
    expect(a).toBe(EARLIER_JOURNAL.length)
    expect(entries[a]?.tag.slice(0, 4)).toBe("0012")
    expect(entries[b]?.tag.slice(0, 4)).toBe("0013")
    expect(entries.slice(0, EARLIER_JOURNAL.length)).toEqual(EARLIER_JOURNAL)
    expect(entries.map((e) => e.idx)).toEqual(entries.map((_, i) => i))
    // Strictly later than the entry before, or drizzle skips the migration.
    entries.slice(1).forEach((e, i) => expect(e.when, e.tag).toBeGreaterThan(entries[i]?.when ?? 0))
    for (const e of [entries[a], entries[b]]) {
      expect(e).toMatchObject({ version: "7", breakpoints: true })
      expect(readdirSync(HQ_MIGRATIONS_FOLDER)).toContain(`${e?.tag}.sql`)
      expect(readdirSync(join(HQ_MIGRATIONS_FOLDER, "meta"))).toContain(
        `${e?.tag.slice(0, 4)}_snapshot.json`,
      )
    }
  })

  it("earlier migrations are byte-unchanged", () => {
    for (const [path, hash] of Object.entries(EARLIER_FILE_HASHES)) {
      expect(sha256(path), path).toBe(hash)
    }
    // Every migration file before 0012 is one of the pinned files.
    const pinned = new Set(Object.keys(EARLIER_FILE_HASHES).filter((p) => p.endsWith(".sql")))
    const onDisk = readdirSync(HQ_MIGRATIONS_FOLDER).filter((f) =>
      /^00(?:0\d|10|11)_.*\.sql$/.test(f),
    )
    expect(new Set(onDisk)).toEqual(pinned)
  })

  it("the migrations only add: no DROP, no ALTER of an existing table, no DELETE", () => {
    const { entries, a, b } = tuningEntries()
    const first = read(entries[a]?.tag ?? "")
    const second = read(entries[b]?.tag ?? "")
    expect(onlyAddsViolations(first)).toEqual([])
    expect(onlyAddsViolations(second)).toEqual([])
    for (const file of [first, second]) {
      const code = file
        .replace(/^[ \t]*--.*$/gm, "") // the headers say what they leave alone
        .replaceAll("ON DELETE no action ON UPDATE no action", "")
      expect(code).not.toMatch(/\b(?:DROP|DELETE FROM|TRUNCATE|INHERIT)/i)
      expect(code).not.toMatch(
        /ALTER TABLE "hq"\."(?!(?:experiments|experiment_events|tuning_proposals)")/,
      )
    }
    // The first creates the three tables and no other; the second only a function and a trigger.
    const created = statementsOf(first).flatMap((c) =>
      [...c.matchAll(/^CREATE TABLE "hq"\."(\w+)"/g)].map((m) => m[1]),
    )
    expect(created).toHaveLength(NEW_TABLES.length)
    expect(new Set(created)).toEqual(new Set(NEW_TABLES))
    expect(statementsOf(second).map((c) => c.split(/\s/)[1])).toEqual(["FUNCTION", "TRIGGER"])
    expect(second).toMatch(/BEFORE UPDATE OR DELETE ON "hq"\."experiment_events"/)
  })

  it("the only-add check refuses what would alter or remove an existing thing, however written", () => {
    const { entries, a, b } = tuningEntries()
    const real = read(entries[b]?.tag ?? "").trimEnd()
    expect(read(entries[a]?.tag ?? "")).not.toBe("")
    const sneaks = [
      "ALTER TABLE hq.entries ADD COLUMN x text;",
      'ALTER TABLE "hq"."work_items" ADD COLUMN "x" text;',
      'DROP TABLE "hq"."experiments";',
      'DELETE FROM "hq"."experiments";',
      'TRUNCATE "hq"."experiment_events";',
      'DROP TRIGGER "work_item_events_append_only" ON "hq"."work_item_events";',
      'CREATE OR REPLACE FUNCTION "hq"."entry_versions_append_only"() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;',
      'CREATE TABLE "hq"."tuning_kids" () INHERITS ("hq"."entries");',
    ]
    for (const s of sneaks) {
      expect(onlyAddsViolations(`${real}\n--> statement-breakpoint\n${s}\n`), s).not.toEqual([])
      expect(onlyAddsViolations(`${real}\n${s}\n`), s).not.toEqual([])
    }
    expect(
      onlyAddsViolations(`-- note\rALTER TABLE hq.entries ADD COLUMN x text;\n${real}`),
    ).not.toEqual([])
    expect(
      onlyAddsViolations(real.replace("RAISE EXCEPTION", "DELETE FROM hq.spend; RAISE EXCEPTION")),
    ).not.toEqual([])
  })

  it("the schema imports the tuning vocabulary and the tuning folder never imports the schema", () => {
    const folder = join(import.meta.dirname, "..", "tuning")
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".ts"))) {
      expect(readFileSync(join(folder, file), "utf8"), file).not.toMatch(
        /from "(?:\.\.\/db|\.\.\/\.\.\/db)(?:\/|")/,
      )
    }
    expect(readFileSync(join(import.meta.dirname, "schema.ts"), "utf8")).toMatch(
      /from "\.\.\/tuning\/constants"/,
    )
  })
})

/** One row in each table the baseline (0000 to 0011) leaves beyond SEED_0005 and SEED_WORK. */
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
const SEED_DESIGNS = `
  INSERT INTO hq.designs (id, slug, repo, name, extension, created_by, created_at)
    VALUES ('d1', 'onboarding', 'o/r', 'N', 'svg', 'f1', now());
  INSERT INTO hq.design_versions (id, design_id, number, branch, head_sha, summary, size_bytes, created_at)
    VALUES ('dv1', 'd1', 1, 'agent/design-onboarding-v1', 'abc', 's', 1, now());
  INSERT INTO hq.design_comments (id, design_id, number, version_number, body, author_type,
    author_id, status, created_at)
    VALUES ('dc1', 'd1', 1, 1, 'b', 'person', 'f1', 'open', now());
  INSERT INTO hq.design_replies (id, comment_id, body, author_type, author_id, asks_founder, created_at)
    VALUES ('dr1', 'dc1', 'b', 'agent', 'k', false, now());
`

/** The oracle's spec for the two real migrations, with texts replaceable for a mutant. */
function tuningCatalog(over: { m1?: string; m2?: string } = {}) {
  const { entries, a, b } = tuningEntries()
  const m1 = over.m1 ?? read(entries[a]?.tag ?? "")
  const m2 = over.m2 ?? read(entries[b]?.tag ?? "")
  return catalogViolations({
    baseline: entries.slice(0, a).map((e) => e.tag),
    seed: SEED_0005 + SEED_WORK + SEED_POLICY + SEED_INTENT + SEED_DESIGNS,
    apply: [m1, m2],
    newTables: [...NEW_TABLES],
    newSequences: ["hq.experiments_number_seq"],
    newTriggers: [{ table: "experiment_events", name: "experiment_events_append_only" }],
    newFunctions: ["experiment_events_append_only"],
    newIndexes: NEW_INDEXES,
    extra: (added: Catalog) => {
      const own = (added.constraints ?? []).map((r) => r.d.split(" ")[0])
      return NEW_CHECKS.filter((n) => !own.includes(n)).map(
        (n) => `constraints: ${n} is not a new constraint`,
      )
    },
  })
}

describe("the tuning migrations (the catalog, as Postgres reads it)", () => {
  it("the catalog: <M1> and <M2> change nothing that existed and add only the three tuning tables", async () => {
    expect(await tuningCatalog()).toEqual([])
  }, 120_000)

  it("the catalog test refuses what only Postgres's own reading reveals", async () => {
    const { entries, a, b } = tuningEntries()
    const m2 = read(entries[b]?.tag ?? "")
    const chunk = (sqlText: string) => `${m2}\n--> statement-breakpoint\n${sqlText}`
    const mutants: Record<string, { over: Parameters<typeof tuningCatalog>[0]; expect: RegExp }> = {
      "a column added to an existing table": {
        over: { m2: chunk('ALTER TABLE "hq"."goals" ADD COLUMN "x" text;') },
        expect: /columns: added to an existing table: hq\.goals/,
      },
      "an UPDATE of an existing table": {
        over: { m2: chunk("UPDATE hq.work_items SET title = 'x';") },
        expect: /rows: hq\.work_items changed/,
      },
      "an extra table": {
        over: { m2: chunk('CREATE TABLE "hq"."tuning_extras" ("id" text PRIMARY KEY NOT NULL);') },
        expect: /classes: the new tables are not exactly/,
      },
      "a replaced trigger function": {
        over: {
          m2: chunk(
            'CREATE OR REPLACE FUNCTION "hq"."work_item_events_append_only"() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;',
          ),
        },
        expect: /functions: changed or removed/,
      },
      "a disabled trigger on an existing table": {
        over: {
          m2: chunk(
            'ALTER TABLE "hq"."work_item_events" DISABLE TRIGGER "work_item_events_append_only";',
          ),
        },
        expect: /triggers: changed or removed/,
      },
      "an INHERIT subcommand onto an existing table": {
        over: {
          m2: chunk(
            `CREATE TABLE "hq"."tuning_kids" ("id" text NOT NULL, "kind" text NOT NULL, "slug" text NOT NULL, "created_at" timestamp with time zone NOT NULL);\n--> statement-breakpoint\nALTER TABLE "hq"."tuning_kids" ADD CONSTRAINT "k" CHECK (true), INHERIT "hq"."entries";`,
          ),
        },
        expect: /inherits: unexpected/,
      },
    }
    expect(read(entries[a]?.tag ?? "")).not.toBe("")
    for (const [name, mutant] of Object.entries(mutants)) {
      const violations = await tuningCatalog(mutant.over)
      expect(violations, name).not.toEqual([])
      expect(violations.join("\n"), name).toMatch(mutant.expect)
    }
  }, 300_000)
})

describe("the tuning tables (types)", () => {
  it("the exports are the three tables of I28", () => {
    expect(
      [schema.experiments, schema.experimentEvents, schema.tuningProposals].map(getTableName),
    ).toEqual([...NEW_TABLES])
  })

  it("the text enums match the tuning vocabulary", () => {
    type Select<
      T extends { $inferSelect: object },
      K extends keyof T["$inferSelect"],
    > = T["$inferSelect"][K]
    expectTypeOf<Select<typeof schema.experiments, "status">>().toEqualTypeOf<ExperimentStatus>()
    expectTypeOf<
      Select<typeof schema.experiments, "decision">
    >().toEqualTypeOf<ExperimentDecision | null>()
    expectTypeOf<Select<typeof schema.experiments, "scopeClass">>().toEqualTypeOf<
      (typeof LADDER_CLASSES)[number] | null
    >()
    expectTypeOf<Select<typeof schema.experiments, "windowKind">>().toEqualTypeOf<
      "items" | "days"
    >()
    expectTypeOf<Select<typeof schema.experiments, "primaryDirection">>().toEqualTypeOf<
      "lower" | "higher"
    >()
    expectTypeOf<Select<typeof schema.experimentEvents, "actorType">>().toEqualTypeOf<
      "founder" | "system"
    >()
    expectTypeOf<Select<typeof schema.tuningProposals, "kind">>().toEqualTypeOf<
      "experiment" | "promotion"
    >()
    expectTypeOf<Select<typeof schema.tuningProposals, "status">>().toEqualTypeOf<
      "pending" | "accepted" | "declined"
    >()
    expectTypeOf<Select<typeof schema.tuningProposals, "source">>().toEqualTypeOf<
      "tuner" | "earned_autonomy"
    >()
    expect(schema.EXPERIMENT_EVENT_KINDS).toEqual([
      "started",
      "evaluated",
      "guardrail_tripped",
      "reverted",
      "awaiting_founder",
      "kept",
      "superseded",
      "revert_failed",
    ])
    expect(EXPERIMENT_STATUSES).toContain("running")
    expect(EXPERIMENT_DECISIONS).toContain("kept_auto")
  })
})

describe("the tuning tables (in-process Postgres)", () => {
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

  const change = `'[{"path":"attempts.perDay","before":30,"after":40}]'::jsonb`
  const guardrail = `'[{"id":"changeFailRate","limit":0.1}]'::jsonb`
  const experiment = (
    id: string,
    over: {
      title?: string
      hypothesis?: string
      changes?: string
      guardrails?: string
      n?: number
      number?: string
    } = {},
  ) =>
    run(
      sql.raw(`INSERT INTO hq.experiments (${over.number ? "number, " : ""}id, title, hypothesis,
        status, changes, primary_metric, primary_direction, guardrails, window_kind, window_n,
        auto_keep, widening, base_version, applied_version, baseline, started_by, started_at,
        created_at)
        VALUES (${over.number ? `${over.number}, ` : ""}'${id}', '${over.title ?? "t"}',
        '${over.hypothesis ?? "h"}', 'running', ${over.changes ?? change}, 'reworkRate', 'lower',
        ${over.guardrails ?? guardrail}, 'items', ${over.n ?? 10}, false, true, 1, 2,
        '{"reworkRate":null}'::jsonb, 'founder-1', '${at}', '${at}')`),
    )
  const proposal = (id: string, dedupeKey: string) =>
    run(sql`INSERT INTO hq.tuning_proposals (id, kind, status, source, title, evidence, risk,
        changes, dedupe_key, created_at)
      VALUES (${id}, 'experiment', 'pending', 'tuner', 't', 'e', 'r', ${"[]"}::jsonb, ${dedupeKey},
        ${at})`)
  const event = (id: string, experimentId: string) =>
    run(sql`INSERT INTO hq.experiment_events (id, experiment_id, at, kind, actor_type, actor_id)
      VALUES (${id}, ${experimentId}, ${at}, 'started', 'founder', 'founder-1')`)

  it("the three tables exist in schema hq", async () => {
    const found = await rows(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'hq'`,
    )
    const names = found.map((r) => r.table_name)
    for (const t of NEW_TABLES) expect(names, t).toContain(t)
  })

  it("the columns are the ones I28 names, with their types and nullability", async () => {
    const ts = "timestamp with time zone"
    const spec: Record<string, [string, string, "NO" | "YES"][]> = {
      experiments: [
        ["id", "text", "NO"],
        ["number", "integer", "NO"],
        ["title", "text", "NO"],
        ["hypothesis", "text", "NO"],
        ["status", "text", "NO"],
        ["scope_class", "text", "YES"],
        ["changes", "jsonb", "NO"],
        ["primary_metric", "text", "NO"],
        ["primary_direction", "text", "NO"],
        ["guardrails", "jsonb", "NO"],
        ["window_kind", "text", "NO"],
        ["window_n", "integer", "NO"],
        ["auto_keep", "boolean", "NO"],
        ["widening", "boolean", "NO"],
        ["base_version", "integer", "NO"],
        ["applied_version", "integer", "NO"],
        ["ended_version", "integer", "YES"],
        ["baseline", "jsonb", "NO"],
        ["result", "jsonb", "YES"],
        ["decision", "text", "YES"],
        ["decision_note", "text", "YES"],
        ["decided_by", "text", "YES"],
        ["decided_at", ts, "YES"],
        ["proposal_id", "text", "YES"],
        ["started_by", "text", "NO"],
        ["started_at", ts, "NO"],
        ["created_at", ts, "NO"],
      ],
      experiment_events: [
        ["id", "text", "NO"],
        ["experiment_id", "text", "NO"],
        ["at", ts, "NO"],
        ["kind", "text", "NO"],
        ["actor_type", "text", "NO"],
        ["actor_id", "text", "NO"],
        ["detail", "jsonb", "YES"],
      ],
      tuning_proposals: [
        ["id", "text", "NO"],
        ["kind", "text", "NO"],
        ["status", "text", "NO"],
        ["source", "text", "NO"],
        ["title", "text", "NO"],
        ["evidence", "text", "NO"],
        ["risk", "text", "NO"],
        ["changes", "jsonb", "NO"],
        ["signal_class", "text", "YES"],
        ["dedupe_key", "text", "NO"],
        ["experiment_id", "text", "YES"],
        ["created_at", ts, "NO"],
        ["decided_by", "text", "YES"],
        ["decided_at", ts, "YES"],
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

  it("the indexes and the foreign key are the ones I28 names", async () => {
    const found = await rows(sql`SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'hq' AND tablename = ANY(${sql.raw(`ARRAY['${NEW_TABLES.join("','")}']`)})
        AND indexname NOT LIKE '%_pkey'`)
    const byName = Object.fromEntries(found.map((r) => [r.indexname as string, String(r.indexdef)]))
    expect(Object.keys(byName).sort()).toEqual([...NEW_INDEXES].sort())
    expect(byName.experiments_number_unique).toMatch(/UNIQUE INDEX .*\(number\)/)
    expect(byName.experiments_status_idx).not.toMatch(/UNIQUE/)
    expect(byName.experiments_status_idx).toMatch(/\(status\)/)
    expect(byName.tuning_proposals_dedupe_key_unique).toMatch(/UNIQUE INDEX .*\(dedupe_key\)/)
    const fks = await rows(sql`SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS d
      FROM pg_constraint WHERE contype = 'f' AND connamespace = 'hq'::regnamespace
        AND conrelid::regclass::text = ANY(${sql.raw(`ARRAY['${NEW_TABLES.map((t) => `hq.${t}`).join("','")}']`)})`)
    expect(fks.map((r) => `${String(r.t)} ${String(r.d)}`)).toEqual([
      "hq.experiment_events FOREIGN KEY (experiment_id) REFERENCES hq.experiments(id)",
    ])
  })

  it("experiments.number is generated: two inserts get increasing values and an insert that sets number is refused", async () => {
    await experiment("x-n1")
    await experiment("x-n2")
    const found = await rows(
      sql`SELECT id, number FROM hq.experiments WHERE id IN ('x-n1', 'x-n2') ORDER BY number`,
    )
    expect(found.map((r) => r.id)).toEqual(["x-n1", "x-n2"])
    const [first, second] = found.map((r) => Number(r.number))
    expect(first).toBeGreaterThanOrEqual(1)
    expect(second).toBeGreaterThan(first ?? 0)
    const e = await refusal(
      sql.raw(`INSERT INTO hq.experiments (number, id, title, hypothesis, status, changes,
        primary_metric, primary_direction, guardrails, window_kind, window_n, auto_keep, widening,
        base_version, applied_version, baseline, started_by, started_at, created_at)
        VALUES (777, 'x-n3', 't', 'h', 'running', ${change}, 'reworkRate', 'lower', ${guardrail},
        'items', 10, false, true, 1, 2, '{}'::jsonb, 'f', '${at}', '${at}')`),
    )
    expect(e.code).toBe("428C9")
    expect(e.message).toMatch(/number/)
  })

  it("the checks refuse a long title or hypothesis, and a changes or guardrails list out of range, and accept the edges", async () => {
    const bad = async (id: string, over: Parameters<typeof experiment>[1], name: string) => {
      const e = await refusal(
        sql.raw(`INSERT INTO hq.experiments (id, title, hypothesis, status, changes,
          primary_metric, primary_direction, guardrails, window_kind, window_n, auto_keep, widening,
          base_version, applied_version, baseline, started_by, started_at, created_at)
          VALUES ('${id}', '${over?.title ?? "t"}', '${over?.hypothesis ?? "h"}', 'running',
          ${over?.changes ?? change}, 'reworkRate', 'lower', ${over?.guardrails ?? guardrail},
          'items', ${over?.n ?? 10}, false, true, 1, 2, '{}'::jsonb, 'f', '${at}', '${at}')`),
      )
      expect(e.message, id).toMatch(new RegExp(name))
    }
    await bad("x-c1", { title: "a".repeat(121) }, "experiments_title_length")
    await bad("x-c2", { hypothesis: "a".repeat(501) }, "experiments_hypothesis_length")
    await bad("x-c3", { changes: "'[]'::jsonb" }, "experiments_changes_count")
    const one = '{"path":"p","before":1,"after":2}'
    await bad(
      "x-c4",
      { changes: `'[${[one, one, one, one].join(",")}]'::jsonb` },
      "experiments_changes_count",
    )
    await bad("x-c5", { changes: `'{"path":"p"}'::jsonb` }, "experiments_changes_count")
    await bad("x-c6", { guardrails: "'[]'::jsonb" }, "experiments_guardrails_count")
    const g = '{"id":"changeFailRate","limit":0.1}'
    await bad(
      "x-c7",
      { guardrails: `'[${Array(6).fill(g).join(",")}]'::jsonb` },
      "experiments_guardrails_count",
    )
    await bad("x-c8", { n: 0 }, "experiments_window_n_positive")
    await experiment("x-ok1", { title: "a".repeat(120), hypothesis: "b".repeat(500) })
    await experiment("x-ok2", { changes: `'[${[one, one, one].join(",")}]'::jsonb` })
    await experiment("x-ok3", { guardrails: `'[${Array(5).fill(g).join(",")}]'::jsonb` })
  })

  it("experiment_events refuses UPDATE and DELETE and allows INSERT", async () => {
    await experiment("x-ev")
    await event("ev-1", "x-ev")
    await event("ev-2", "x-ev")
    const update = await refusal(
      sql`UPDATE hq.experiment_events SET actor_id = 'x' WHERE id = 'ev-1'`,
    )
    expect(update.code).toBe("23001")
    expect(update.message).toMatch(/hq\.experiment_events is append-only/)
    const del = await refusal(sql`DELETE FROM hq.experiment_events WHERE id = 'ev-1'`)
    expect(del.code).toBe("23001")
    expect(del.message).toMatch(/hq\.experiment_events is append-only/)
    const found = await rows(
      sql`SELECT id, actor_id FROM hq.experiment_events WHERE experiment_id = 'x-ev' ORDER BY id`,
    )
    expect(found).toEqual([
      { id: "ev-1", actor_id: "founder-1" },
      { id: "ev-2", actor_id: "founder-1" },
    ])
  })

  it("an event cannot point at an experiment that does not exist", async () => {
    expect(
      (
        await refusal(sql`INSERT INTO hq.experiment_events (id, experiment_id, at, kind,
        actor_type, actor_id) VALUES ('ev-x', 'nope', ${at}, 'started', 'founder', 'f')`)
      ).code,
    ).toBe("23503")
  })

  it("tuning_proposals.dedupe_key is unique", async () => {
    await proposal("tp-1", "raise-per-day")
    await proposal("tp-2", "other")
    const e = await refusal(
      sql`INSERT INTO hq.tuning_proposals (id, kind, status, source, title, evidence, risk, changes,
          dedupe_key, created_at)
        VALUES ('tp-3', 'promotion', 'pending', 'earned_autonomy', 't', 'e', 'r', '[]'::jsonb,
          'raise-per-day', ${at})`,
    )
    expect(e.code).toBe("23505")
    expect(e.message).toMatch(/tuning_proposals_dedupe_key_unique/)
  })
})
