import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { getTableName, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest"

import { JOURNEY_ID_PATTERN } from "../policy/constants"
import { READINESS_CHECKS } from "../policy/readiness"
import type { ProbeStatus, ReadinessCheckId } from "../policy/types"
import { createHqTestDb } from "../testing"
import { type Catalog, catalogViolations, SEED_0005, SEED_WORK } from "./catalog-oracle"
import { HQ_MIGRATIONS_FOLDER } from "./migrations"
import * as schema from "./schema"

// Phase 5 Task 2: the tables of policy, audit and readiness, and the two migrations that add them
// (0008 the tables, 0009 the append-only triggers). Numbers are looked up by name and adjacency,
// never by position from the end, so a later phase's migration cannot break these tests.

// The sha-256 of every file the journal owned before these two migrations, taken with
// `git show main:<path> | sha256sum` at lab main d3a4a72 (Phase 4 merged, A1 merged).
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
  "meta/0000_snapshot.json": "aa6157f270e45c124e0768b21aa215954664d1d7699da08b141ec8e5f6621c8a",
  "meta/0001_snapshot.json": "0896050fc32534dde08f9c2cf075460738aa64a0a2575a142a17762386fffd13",
  "meta/0002_snapshot.json": "ad41a9c86f764a7bb5d6b2ef72b091cc36190b1c37e8eeb7c8a0d1237a9883b6",
  "meta/0003_snapshot.json": "ac6e43a95727084073c26c8a980e7a5ee0ceda4e1d4e0febf593b588f185e7db",
  "meta/0004_snapshot.json": "9e8f5023f72262dd08b8447bb7bbb528110dd95aee0bc4e857dbffa5494bec0f",
  "meta/0005_snapshot.json": "0ce98dd730246aabe72d58d15f967d25f37203b6e4a30299cc3e404079461547",
  "meta/0006_snapshot.json": "5669f3b747a031a48d1ba96fbaa47af36e03948963dc4f1b9af97f49d77fe858",
  "meta/0007_snapshot.json": "dceb1b7bf5ffa71094bdfe272911927f2e94928bb9e2e8a76d3ea7e7700f4674",
}

// The journal entries before these two, exactly as at main d3a4a72: `when` orders the migrations
// for drizzle, so an edit to one would change which run.
const EARLIER_JOURNAL = [
  { idx: 0, version: "7", when: 1794945126518, tag: "0000_entries_and_proposals" },
  { idx: 1, version: "7", when: 1794945127251, tag: "0001_entry_versions_append_only" },
  { idx: 2, version: "7", when: 1794947840031, tag: "0002_runs_and_spend" },
  { idx: 3, version: "7", when: 1794961992489, tag: "0003_slack_approvals" },
  { idx: 4, version: "7", when: 1794967936360, tag: "0004_spend_grant_requests" },
  { idx: 5, version: "7", when: 1794970894262, tag: "0005_grant_request_amount_max" },
  { idx: 6, version: "7", when: 1795498405576, tag: "0006_work_pipeline" },
  { idx: 7, version: "7", when: 1795498411231, tag: "0007_work_events_append_only" },
].map((e) => ({ ...e, breakpoints: true }))

/** The six new tables and what their append-only message names. */
const TABLES = [
  { name: "autonomy_policies", noun: "a policy version", appendOnly: true },
  { name: "policy_audit", noun: "an audit row", appendOnly: true },
  { name: "readiness_results", noun: "a result", appendOnly: true },
  { name: "readiness_attestations", noun: "an attestation", appendOnly: true },
  { name: "readiness_probe_requests", noun: "a request", appendOnly: false },
  { name: "readiness_setups", noun: "a setup", appendOnly: true },
] as const
const NEW_TABLES = TABLES.map((t) => t.name)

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
function policyEntries() {
  const { entries } = readJournal()
  const a = entries.findIndex((e) => /^\d{4}_autonomy_and_readiness$/.test(e.tag))
  const b = entries.findIndex((e) => /^\d{4}_policy_append_only$/.test(e.tag))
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
    `^CREATE TRIGGER "\\w+"\\s+BEFORE (?:UPDATE(?: OF [\\w", ]+)?|DELETE)(?: OR (?:UPDATE(?: OF [\\w", ]+)?|DELETE))* ON ${T}\\s+FOR EACH ROW EXECUTE FUNCTION "hq"\\."\\w+"\\(\\);?$`,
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
    // INHERITS (or an INHERIT subcommand) makes every read of an existing table include a new one.
    if (/\bINHERITS?\b/i.test(chunk.replace(/\$\$[\s\S]*\$\$/, "")))
      found.push(`inheritance: ${chunk.slice(0, 80)}`)
  }
  return found
}

describe("the policy migrations (files)", () => {
  it("the journal holds <M1>_autonomy_and_readiness then <M2>_policy_append_only consecutively, in that order, and every earlier entry is unchanged", () => {
    const { entries, a, b } = policyEntries()
    expect(a, "the 0008 entry exists").toBeGreaterThanOrEqual(0)
    expect(b, "the 0009 entry follows it directly").toBe(a + 1)
    // Numbered after everything that existed at main d3a4a72, in order.
    expect(entries[a]?.tag.slice(0, 4)).toBe(String(EARLIER_JOURNAL.length).padStart(4, "0"))
    expect(entries[b]?.tag.slice(0, 4)).toBe(String(EARLIER_JOURNAL.length + 1).padStart(4, "0"))
    expect(a).toBe(EARLIER_JOURNAL.length)
    expect(entries.slice(0, EARLIER_JOURNAL.length)).toEqual(EARLIER_JOURNAL)
    expect(entries.map((e) => e.idx)).toEqual(entries.map((_, i) => i))
    // Strictly later than the entry before, or drizzle skips the migration.
    entries.slice(1).forEach((e, i) => expect(e.when, e.tag).toBeGreaterThan(entries[i]?.when ?? 0))
    for (const e of [entries[a], entries[b]]) {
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
  })

  it("the migrations only add: <M1> and <M2> contain no DROP, no ALTER of an existing table, no DELETE", () => {
    const { entries, a, b } = policyEntries()
    const first = read(entries[a]?.tag ?? "")
    const second = read(entries[b]?.tag ?? "")
    expect(onlyAddsViolations(first)).toEqual([])
    expect(onlyAddsViolations(second)).toEqual([])
    for (const file of [first, second]) {
      const text = file.replace(/^[ \t]*--.*$/gm, "") // the headers say what they leave alone
      expect(text).not.toMatch(/\b(?:DROP|DELETE FROM|TRUNCATE)\b/)
      expect(text).not.toMatch(
        /ALTER TABLE "hq"\."(?!(?:autonomy_policies|policy_audit|readiness_))/,
      )
    }
    // The first creates the six tables and no other; the second only functions and triggers.
    const created = statementsOf(first).flatMap((c) =>
      [...c.matchAll(/^CREATE TABLE "hq"\."(\w+)"/g)].map((m) => m[1]),
    )
    expect(created).toHaveLength(NEW_TABLES.length)
    expect(new Set(created)).toEqual(new Set(NEW_TABLES))
    const kinds = statementsOf(second).map((c) => c.split(/\s/)[1])
    expect(new Set(kinds)).toEqual(new Set(["FUNCTION", "TRIGGER"]))
    expect(kinds.filter((k) => k === "FUNCTION")).toHaveLength(NEW_TABLES.length)
    expect(kinds.filter((k) => k === "TRIGGER")).toHaveLength(NEW_TABLES.length)
  })

  it("the only-add check refuses what would alter or remove an existing thing, however written", () => {
    const { entries, a, b } = policyEntries()
    const real = read(entries[b]?.tag ?? "").trimEnd()
    expect(read(entries[a]?.tag ?? "")).not.toBe("")
    const sneaks = [
      "ALTER TABLE hq.entries ADD COLUMN x text;",
      'ALTER TABLE "hq"."work_items" ADD COLUMN "x" text;',
      'DROP TABLE "hq"."policy_audit";',
      'DELETE FROM "hq"."policy_audit";',
      'TRUNCATE "hq"."policy_audit";',
      'DROP TRIGGER "work_item_events_append_only" ON "hq"."work_item_events";',
      'CREATE OR REPLACE FUNCTION "hq"."entry_versions_append_only"() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;',
    ]
    for (const s of sneaks) {
      expect(onlyAddsViolations(`${real}\n--> statement-breakpoint\n${s}\n`), s).not.toEqual([])
      expect(onlyAddsViolations(`${real}\n${s}\n`), s).not.toEqual([])
    }
    expect(
      onlyAddsViolations(`-- note\rALTER TABLE hq.entries ADD COLUMN x text;\n${real}`),
    ).not.toEqual([])
    // The two forms the oracle caught in Phase 4: INHERITS on a CREATE TABLE of ours, and an
    // INHERIT subcommand that makes one of ours a child of an existing table.
    const tables = read(entries[a]?.tag ?? "")
    expect(onlyAddsViolations(tables)).toEqual([])
    expect(
      onlyAddsViolations(inheritsMutant(tables)),
      "INHERITS appended to a CREATE TABLE of ours",
    ).not.toEqual([])
    expect(
      onlyAddsViolations(
        `${tables}\n--> statement-breakpoint\nALTER TABLE "hq"."readiness_setups" ADD CONSTRAINT "k" CHECK (true), INHERIT "hq"."entries";`,
      ),
      "an INHERIT subcommand",
    ).not.toEqual([])
    expect(
      onlyAddsViolations(real.replace("RAISE EXCEPTION", "DELETE FROM hq.spend; RAISE EXCEPTION")),
    ).not.toEqual([])
  })

  it("the schema imports the policy vocabulary and the policy folder never imports the schema", () => {
    const folder = join(import.meta.dirname, "..", "policy")
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".ts"))) {
      expect(readFileSync(join(folder, file), "utf8"), file).not.toMatch(
        /from "(?:\.\.\/db|\.\.\/\.\.\/db)\//,
      )
    }
  })
})

/** 0008's own readiness_results CREATE TABLE, with ` INHERITS ("hq"."entries")` before the `;`. */
function inheritsMutant(m1: string): string {
  const mutated = m1.replace(
    '"recorded_by" text NOT NULL\n);',
    '"recorded_by" text NOT NULL\n) INHERITS ("hq"."entries");',
  )
  expect(mutated, "the INHERITS mutant applied").not.toBe(m1)
  return mutated
}

const TRIGGERS = TABLES.map((t) => ({
  table: t.name,
  name: t.appendOnly ? `${t.name}_append_only` : `${t.name}_frozen`,
}))

/** The oracle's spec for the two real migrations, with texts replaceable for a mutant. */
function policyCatalog(over: { m1?: string; m2?: string; extraChunks?: string[] } = {}) {
  const { entries, a, b } = policyEntries()
  const m1 = over.m1 ?? read(entries[a]?.tag ?? "")
  const m2 = over.m2 ?? read(entries[b]?.tag ?? "")
  return catalogViolations({
    // Every journal entry before 0008, found by name (not a count): work tables included.
    baseline: entries.slice(0, a).map((e) => e.tag),
    seed: SEED_0005 + SEED_WORK,
    apply: [m1, m2, ...(over.extraChunks ?? [])],
    newTables: [...NEW_TABLES],
    newSequences: ["hq.policy_audit_seq_seq"],
    newTriggers: TRIGGERS,
    newFunctions: TRIGGERS.map((t) => t.name),
    newIndexes: [
      "policy_audit_kind_seq_idx",
      "readiness_results_repo_check_probed_idx",
      "readiness_setups_repo_check_idx",
    ],
    extra: (added: Catalog) => {
      const own = (added.constraints ?? [])
        .filter((r) => r.t === "hq.readiness_setups")
        .map((r) => r.d.split(" ")[0])
      return ["readiness_setups_item_id_work_items_id_fk", "readiness_setups_journey_id_slug"]
        .filter((n) => !own.includes(n))
        .map((n) => `constraints: ${n} is not a new constraint of hq.readiness_setups`)
    },
  })
}

describe("the policy migrations (the catalog, as Postgres reads it)", () => {
  it("the catalog: <M1> and <M2> change nothing that existed and add only the six policy tables", async () => {
    expect(await policyCatalog()).toEqual([])
  }, 120_000)

  it("the catalog test refuses what only Postgres's own reading reveals", async () => {
    const { entries, a, b } = policyEntries()
    const m1 = read(entries[a]?.tag ?? "")
    const m2 = read(entries[b]?.tag ?? "")
    const chunk = (sqlText: string) => `${m2}\n--> statement-breakpoint\n${sqlText}`
    const mutants: Record<string, { over: Parameters<typeof policyCatalog>[0]; expect: RegExp }> = {
      // The exact statement a text allowlist accepted: INHERITS before the `;` of our own table.
      "INHERITS appended to readiness_results": {
        over: { m1: inheritsMutant(m1) },
        expect: /inherits: unexpected/,
      },
      // INHERIT as an ALTER TABLE subcommand makes every read of hq.entries include a new table.
      "an INHERIT subcommand onto an existing table": {
        over: {
          m2: chunk(
            `CREATE TABLE "hq"."policy_kids" ("id" text NOT NULL, "kind" text NOT NULL, "slug" text NOT NULL, "created_at" timestamp with time zone NOT NULL);\n--> statement-breakpoint\nALTER TABLE "hq"."policy_kids" ADD CONSTRAINT "k" CHECK (true), INHERIT "hq"."entries";`,
          ),
        },
        expect: /inherits: unexpected/,
      },
      "an UPDATE of an existing table": {
        over: { m2: chunk("UPDATE hq.work_items SET title = 'x';") },
        expect: /rows: hq\.work_items changed/,
      },
      "a replaced trigger function": {
        over: {
          m2: chunk(
            'CREATE OR REPLACE FUNCTION "hq"."work_item_events_append_only"() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;',
          ),
        },
        expect: /functions: changed or removed/,
      },
      // Specific to a migration made of triggers: switching one on an old table off.
      "a disabled trigger on an existing table": {
        over: {
          m2: chunk(
            'ALTER TABLE "hq"."work_item_events" DISABLE TRIGGER "work_item_events_append_only";',
          ),
        },
        expect: /triggers: changed or removed/,
      },
      // A carriage return ends a `--` comment in Postgres: the ALTER below is a statement.
      "a carriage return in a header comment": {
        over: { m2: `-- note\rALTER TABLE hq.entries ADD COLUMN x text;\n${m2}` },
        expect: /columns: added to an existing table: hq\.entries/,
      },
    }
    for (const [name, mutant] of Object.entries(mutants)) {
      const violations = await policyCatalog(mutant.over)
      expect(violations, name).not.toEqual([])
      expect(violations.join("\n"), name).toMatch(mutant.expect)
    }
  }, 300_000)
})

describe("the policy tables (types)", () => {
  it("the exports and the audit kinds are the ones I15 names", () => {
    expect(schema.POLICY_AUDIT_KINDS).toEqual([
      "policy_saved",
      "policy_refused",
      "paused",
      "resumed",
      "action_refused",
      "merge_gate",
      "readiness_recorded",
      "readiness_attested",
      "setup_requested",
      "auto_dispatched",
      "auto_merge_decided",
      "default_applied",
    ])
    expect(schema.POLICY_ACTOR_TYPES).toEqual(["founder", "agent", "system", "policy"])
    expect(
      [
        schema.autonomyPolicies,
        schema.policyAudit,
        schema.readinessResults,
        schema.readinessAttestations,
        schema.readinessProbeRequests,
        schema.readinessSetups,
      ].map(getTableName),
    ).toEqual(TABLES.map((t) => t.name))
  })

  it("the text enums match the policy vocabulary", () => {
    type Select<
      T extends { $inferSelect: object },
      K extends keyof T["$inferSelect"],
    > = T["$inferSelect"][K]
    expectTypeOf<
      Select<typeof schema.readinessResults, "checkId">
    >().toEqualTypeOf<ReadinessCheckId>()
    expectTypeOf<Select<typeof schema.readinessResults, "status">>().toEqualTypeOf<ProbeStatus>()
    expectTypeOf<
      Select<typeof schema.readinessAttestations, "checkId">
    >().toEqualTypeOf<ReadinessCheckId>()
    expectTypeOf<
      Select<typeof schema.readinessSetups, "checkId">
    >().toEqualTypeOf<ReadinessCheckId>()
    expectTypeOf<
      Select<typeof schema.policyAudit, "kind">
    >().toEqualTypeOf<schema.PolicyAuditKind>()
    expect(READINESS_CHECKS.map((c) => c.id).sort()).toEqual(
      [
        "e2e_core_journeys",
        "e2e_on_production",
        "feature_flags",
        "one_command",
        "preview_deploys",
        "release_tracking",
        "revert_rollback",
        "seeded_data",
        "session_replay",
        "source_maps",
      ].sort(),
    )
  })
})

describe("the policy tables (in-process Postgres)", () => {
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

  const insert = {
    autonomy_policies: (id: string) =>
      run(sql`INSERT INTO hq.autonomy_policies (version, config, created_at, created_by, note)
        VALUES (${Number(id)}, '{"k":1}'::jsonb, ${at}, 'founder-1', 'n')`),
    policy_audit: (id: string) =>
      run(sql`INSERT INTO hq.policy_audit (at, kind, actor_type, actor_id, subject, message)
        VALUES (${at}, 'policy_saved', 'founder', 'founder-1', ${id}, 'm')`),
    readiness_results: (id: string) =>
      run(sql`INSERT INTO hq.readiness_results (id, repo, check_id, status, detail, evidence,
          probed_at, recorded_by)
        VALUES (${id}, 'o/r', 'one_command', 'pass', 'd', '["a"]'::jsonb, ${at}, 'agent')`),
    readiness_attestations: (id: string) =>
      run(sql`INSERT INTO hq.readiness_attestations (id, repo, check_id, note, attested_by,
          attested_at, expires_at)
        VALUES (${id}, 'o/r', 'feature_flags', 'n', 'founder-1', ${at}, ${at})`),
    readiness_probe_requests: (id: string) =>
      run(sql`INSERT INTO hq.readiness_probe_requests (id, repo, requested_by, requested_at)
        VALUES (${id}, 'o/r', 'founder-1', ${at})`),
    readiness_setups: async (id: string) => {
      await run(sql`
        INSERT INTO hq.work_items (id, title, repo, source, state, created_by_type, created_by_id,
          created_at, updated_at, state_changed_at)
        VALUES (${`item-${id}`}, 't', 'o/r', 'manual', 'signal', 'system', 'system', ${at}, ${at},
          ${at})`)
      return run(sql`INSERT INTO hq.readiness_setups (id, repo, check_id, journey_id, item_id,
          created_by, created_at)
        VALUES (${id}, 'o/r', 'e2e_core_journeys', 'checkout', ${`item-${id}`}, 'founder-1', ${at})`)
    },
  } as const

  it("the six policy and readiness tables exist in schema hq", async () => {
    const found = await rows(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'hq'`,
    )
    const names = found.map((r) => r.table_name)
    for (const t of NEW_TABLES) expect(names, t).toContain(t)
  })

  it("the columns are the ones I15 names, with their types and nullability", async () => {
    const spec: Record<string, [string, string, "NO" | "YES"][]> = {
      autonomy_policies: [
        ["version", "integer", "NO"],
        ["config", "jsonb", "NO"],
        ["created_at", "timestamp with time zone", "NO"],
        ["created_by", "text", "NO"],
        ["note", "text", "YES"],
      ],
      policy_audit: [
        ["seq", "bigint", "NO"],
        ["at", "timestamp with time zone", "NO"],
        ["kind", "text", "NO"],
        ["actor_type", "text", "NO"],
        ["actor_id", "text", "NO"],
        ["subject", "text", "YES"],
        ["reason", "text", "YES"],
        ["message", "text", "YES"],
        ["detail", "jsonb", "YES"],
        ["policy_version", "integer", "YES"],
      ],
      readiness_results: [
        ["id", "text", "NO"],
        ["repo", "text", "NO"],
        ["check_id", "text", "NO"],
        ["status", "text", "NO"],
        ["detail", "text", "NO"],
        ["evidence", "jsonb", "NO"],
        ["data", "jsonb", "YES"],
        ["probed_at", "timestamp with time zone", "NO"],
        ["recorded_by", "text", "NO"],
      ],
      readiness_attestations: [
        ["id", "text", "NO"],
        ["repo", "text", "NO"],
        ["check_id", "text", "NO"],
        ["note", "text", "NO"],
        ["attested_by", "text", "NO"],
        ["attested_at", "timestamp with time zone", "NO"],
        ["expires_at", "timestamp with time zone", "NO"],
      ],
      readiness_probe_requests: [
        ["id", "text", "NO"],
        ["repo", "text", "NO"],
        ["requested_by", "text", "NO"],
        ["requested_at", "timestamp with time zone", "NO"],
        ["fulfilled_at", "timestamp with time zone", "YES"],
      ],
      readiness_setups: [
        ["id", "text", "NO"],
        ["repo", "text", "NO"],
        ["check_id", "text", "NO"],
        ["journey_id", "text", "YES"],
        ["item_id", "text", "NO"],
        ["created_by", "text", "NO"],
        ["created_at", "timestamp with time zone", "NO"],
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
    // Primary keys: version, seq, then the text ids.
    const keys = await rows(sql`SELECT tc.table_name, kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'hq' AND tc.constraint_type = 'PRIMARY KEY'
        AND tc.table_name = ANY(${sql.raw(`ARRAY['${NEW_TABLES.join("','")}']`)})
      ORDER BY tc.table_name`)
    expect(keys.map((r) => [r.table_name, r.column_name])).toEqual([
      ["autonomy_policies", "version"],
      ["policy_audit", "seq"],
      ["readiness_attestations", "id"],
      ["readiness_probe_requests", "id"],
      ["readiness_results", "id"],
      ["readiness_setups", "id"],
    ])
  })

  it("the indexes exist: (kind, seq), (repo, check_id, probed_at), (repo, check_id)", async () => {
    const found = await rows(sql`SELECT tablename, indexdef FROM pg_indexes
      WHERE schemaname = 'hq' AND tablename IN ('policy_audit', 'readiness_results',
        'readiness_setups')`)
    const defs = found.map((r) => `${String(r.tablename)}: ${String(r.indexdef)}`)
    expect(
      defs.some((d) => /^policy_audit: .*\(kind, seq\)/.test(d)),
      defs.join("\n"),
    ).toBe(true)
    expect(
      defs.some((d) => /^readiness_results: .*\(repo, check_id, probed_at\)/.test(d)),
      defs.join("\n"),
    ).toBe(true)
    expect(
      defs.some((d) => /^readiness_setups: .*\(repo, check_id\)/.test(d)),
      defs.join("\n"),
    ).toBe(true)
  })

  it("policy_audit.seq is generated: two inserts get increasing values and an insert that sets seq is refused", async () => {
    await insert.policy_audit("seq-1")
    await insert.policy_audit("seq-2")
    const got = await rows(
      sql`SELECT seq, subject FROM hq.policy_audit WHERE subject IN ('seq-1', 'seq-2')
        ORDER BY subject`,
    )
    expect(got).toHaveLength(2)
    expect(Number(got[1]?.seq)).toBeGreaterThan(Number(got[0]?.seq))
    const identity = await rows(sql`SELECT is_identity, identity_generation
      FROM information_schema.columns
      WHERE table_schema = 'hq' AND table_name = 'policy_audit' AND column_name = 'seq'`)
    expect(identity).toEqual([{ is_identity: "YES", identity_generation: "ALWAYS" }])
    const refused = await refusal(sql`INSERT INTO hq.policy_audit (seq, at, kind, actor_type,
      actor_id) VALUES (9000, ${at}, 'paused', 'founder', 'founder-1')`)
    expect(refused.code).toBe("428C9") // generated_always
    expect(refused.message).toMatch(/seq/)
    expect(await rows(sql`SELECT 1 FROM hq.policy_audit WHERE seq = 9000`)).toEqual([])
    // OVERRIDING SYSTEM VALUE is the only way past it, and the app never writes it: the column
    // is still ALWAYS, so a plain insert cannot choose a value.
  })

  describe("autonomy_policies, policy_audit, readiness_results, readiness_attestations and readiness_setups refuse UPDATE and DELETE and allow INSERT", () => {
    for (const t of TABLES.filter((x) => x.appendOnly)) {
      it(`${t.name} refuses UPDATE and DELETE and allows INSERT`, async () => {
        const n = t.name === "autonomy_policies" ? "41" : `${t.name}-1`
        await insert[t.name](n)
        await insert[t.name](t.name === "autonomy_policies" ? "42" : `${t.name}-2`)
        const column = {
          autonomy_policies: "note",
          policy_audit: "message",
          readiness_results: "detail",
          readiness_attestations: "note",
          readiness_setups: "created_by",
        }[t.name as string] as string
        const expected = `hq.${t.name} is append-only: ${t.noun} is never updated or deleted`
        const before = await rows(sql`SELECT * FROM ${sql.raw(`hq.${t.name}`)} ORDER BY 1`)
        const update = await refusal(
          sql`UPDATE ${sql.raw(`hq.${t.name}`)} SET ${sql.raw(column)} = 'changed'`,
        )
        expect(update.code).toBe("23001") // restrict_violation
        expect(update.message).toContain(expected)
        const del = await refusal(sql`DELETE FROM ${sql.raw(`hq.${t.name}`)}`)
        expect(del.code).toBe("23001")
        expect(del.message).toContain(expected)
        // Both refused: the rows are as they were, and the table still takes inserts.
        expect(await rows(sql`SELECT * FROM ${sql.raw(`hq.${t.name}`)} ORDER BY 1`)).toEqual(before)
        expect(before.length).toBeGreaterThanOrEqual(2)
      })
    }
  })

  it("readiness_probe_requests allows setting fulfilled_at and nothing else is append-only there", async () => {
    const ask = (id: string) => insert.readiness_probe_requests(id)
    const read = (id: string) =>
      rows(sql`SELECT id, repo, requested_by, fulfilled_at FROM hq.readiness_probe_requests
        WHERE id = ${id}`)
    await ask("p1")
    // An unfulfilled request: nothing but fulfilled_at changes (an allow-list over every column).
    for (const column of [
      "id = 'p9'",
      "repo = 'o/x'",
      "requested_by = 'x'",
      `requested_at = '2031-01-01T00:00:00Z'`,
    ]) {
      const refused = await refusal(
        sql`UPDATE hq.readiness_probe_requests SET ${sql.raw(column)} WHERE id = 'p1'`,
      )
      expect(refused.code, column).toBe("23001")
      expect(refused.message, column).toMatch(/readiness_probe_requests/)
      // Together with fulfilled_at, still refused.
      const both = await refusal(
        sql`UPDATE hq.readiness_probe_requests SET ${sql.raw(column)}, fulfilled_at = ${at}
          WHERE id = 'p1'`,
      )
      expect(both.code, `${column} with fulfilled_at`).toBe("23001")
    }
    // A statement that changes nothing is allowed, and setting fulfilled_at is.
    await run(sql`UPDATE hq.readiness_probe_requests SET fulfilled_at = NULL WHERE id = 'p1'`)
    await run(sql`UPDATE hq.readiness_probe_requests SET fulfilled_at = ${at} WHERE id = 'p1'`)
    expect((await read("p1"))[0]?.fulfilled_at).not.toBeNull()
    const first = (await read("p1"))[0]?.fulfilled_at
    // One way: set back to NULL, moved, or fulfilled a second time (even to the same instant).
    for (const value of ["NULL", "'2031-01-01T00:00:00Z'", `'${at}'`]) {
      const refused = await refusal(
        sql`UPDATE hq.readiness_probe_requests SET fulfilled_at = ${sql.raw(value)}
          WHERE id = 'p1'`,
      )
      expect(refused.code, value).toBe("23001")
      expect(refused.message, value).toMatch(/only once/)
    }
    expect((await read("p1"))[0]?.fulfilled_at).toEqual(first)
    // Never deleted, fulfilled or not.
    await ask("p2")
    for (const id of ["p1", "p2"]) {
      const del = await refusal(sql`DELETE FROM hq.readiness_probe_requests WHERE id = ${id}`)
      expect(del.code, id).toBe("23001")
      expect(del.message, id).toMatch(/never deleted/)
    }
    expect(await rows(sql`SELECT id FROM hq.readiness_probe_requests ORDER BY id`)).toEqual([
      { id: "p1" },
      { id: "p2" },
    ])
  })

  it("a setup needs a real work item (foreign key)", async () => {
    const refused = await refusal(sql`INSERT INTO hq.readiness_setups (id, repo, check_id,
      item_id, created_by, created_at) VALUES ('s-x', 'o/r', 'one_command', 'no-such-item',
      'founder-1', ${at})`)
    expect(refused.code).toBe("23503")
  })

  it("a setup's journey_id is a slug at the database too, and the SQL reads the pattern the policy uses", async () => {
    const constraint = await rows(sql`SELECT pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
      WHERE r.relname = 'readiness_setups' AND c.contype = 'c'`)
    expect(constraint).toHaveLength(1)
    expect(String(constraint[0]?.def)).toContain(JOURNEY_ID_PATTERN.source)
    await run(sql`INSERT INTO hq.work_items (id, title, repo, source, state, created_by_type,
      created_by_id, created_at, updated_at, state_changed_at)
      VALUES ('slug-item', 't', 'o/r', 'manual', 'signal', 'system', 'system', ${at}, ${at}, ${at})`)
    const ids = [
      "checkout",
      "a",
      "0",
      "a-b-c",
      "a".repeat(40),
      "a".repeat(41),
      "",
      "-a",
      "A",
      "a_b",
      "a b",
      "a/b",
      "a\nb",
      "a;b",
      "../x",
      "é",
      "a--b'",
    ]
    for (const [i, id] of ids.entries()) {
      const attempt = run(sql`INSERT INTO hq.readiness_setups (id, repo, check_id, journey_id,
        item_id, created_by, created_at)
        VALUES (${`slug-${i}`}, 'o/r', 'e2e_core_journeys', ${id}, 'slug-item', 'f', ${at})`)
      if (JOURNEY_ID_PATTERN.test(id)) {
        await expect(attempt, JSON.stringify(id)).resolves.toBeDefined()
      } else {
        const error = await attempt.then(
          () => null,
          (e: unknown) => e,
        )
        expect(error, JSON.stringify(id)).not.toBeNull()
        const cause = ((error as { cause?: unknown }).cause ?? error) as { code?: string }
        expect(cause.code, JSON.stringify(id)).toBe("23514") // check_violation
      }
    }
    // A setup without a journey (a check that has none) is allowed.
    await run(sql`INSERT INTO hq.readiness_setups (id, repo, check_id, item_id, created_by,
      created_at) VALUES ('s-null', 'o/r', 'one_command', 'slug-item', 'f', ${at})`)
  })

  it("every readiness check id and status the policy names can be stored", async () => {
    for (const [i, c] of READINESS_CHECKS.entries()) {
      for (const status of ["pass", "partial", "missing", "unknown"] satisfies ProbeStatus[]) {
        await run(sql`INSERT INTO hq.readiness_results (id, repo, check_id, status, detail,
          evidence, data, probed_at, recorded_by)
          VALUES (${`r-${i}-${status}`}, 'o/r', ${c.id}, ${status}, 'd', '[]'::jsonb,
            '{"journeys":[{"id":"checkout","covered":true}]}'::jsonb, ${at}, 'agent')`)
      }
    }
    const stored = await rows(sql`SELECT count(*)::int AS n FROM hq.readiness_results
      WHERE id LIKE 'r-%'`)
    expect(stored).toEqual([{ n: READINESS_CHECKS.length * 4 }])
  })

  it("the audit kinds the schema lists can be stored", async () => {
    for (const [i, kind] of schema.POLICY_AUDIT_KINDS.entries()) {
      await run(sql`INSERT INTO hq.policy_audit (at, kind, actor_type, actor_id, reason, detail,
        policy_version) VALUES (${at}, ${kind}, ${schema.POLICY_ACTOR_TYPES[i % 4]}, 'a',
        'paused', '{"decisionsHash":"x"}'::jsonb, ${i})`)
    }
    const n = await rows(sql`SELECT count(DISTINCT kind)::int AS n FROM hq.policy_audit`)
    expect(Number(n[0]?.n)).toBe(schema.POLICY_AUDIT_KINDS.length)
  })
})
