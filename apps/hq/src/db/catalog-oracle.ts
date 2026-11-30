// Test support: Postgres as the oracle for "this migration only adds". Shared by the schema tests of
// every phase that adds hq migrations (work-schema.test.ts, policy-schema.test.ts, and the ones to
// come), so the check is written once.
//
// A text check of a migration file re-implements a corner of Postgres's lexer, so it can only be as
// complete as that copy (Phase 4 learned this the hard way: a breakpoint split, a `--` line in a
// literal or a `$$` body, INHERITS). This asks Postgres itself: apply the earlier migrations to a
// fresh database, record what exists (the catalog of schemas hq and public) and every row, apply
// the migrations under test exactly as drizzle's migrator sends them (each `--> statement-breakpoint`
// chunk, unmodified, here by the simple-query `exec` that also accepts several statements in one
// chunk), and compare. Nothing that existed may differ; what is new must be what the spec names.
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { createTestDb } from "@proof/db/testing"

import { HQ_MIGRATIONS_FOLDER } from "./migrations"

interface CatalogRow {
  /** `schema.table` the item belongs to, or empty when it belongs to none. */
  t: string
  d: string
}
export type Catalog = Record<string, CatalogRow[]>
type PgClient = Awaited<ReturnType<typeof createTestDb>>["db"]["$client"]

const IN_SCHEMAS = "('hq', 'public')"
const CATALOG_QUERIES: Record<string, string> = {
  columns: `SELECT table_schema || '.' || table_name AS t,
      column_name || ' #' || ordinal_position || ' ' || udt_name || ' null=' || is_nullable
        || ' default=' || coalesce(column_default, '') || ' identity=' || coalesce(identity_generation, '')
        || ' generated=' || coalesce(generation_expression, '') AS d
    FROM information_schema.columns WHERE table_schema IN ${IN_SCHEMAS}`,
  constraints: `SELECT n.nspname || '.' || r.relname AS t,
      c.conname || ' ' || pg_get_constraintdef(c.oid) || ' validated=' || c.convalidated AS d
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname IN ${IN_SCHEMAS}`,
  indexes: `SELECT schemaname || '.' || tablename AS t, indexname || ' ' || indexdef AS d
    FROM pg_indexes WHERE schemaname IN ${IN_SCHEMAS}`,
  // `NOT tgisinternal`: a foreign key's own referential-integrity triggers are internal and sit on
  // the referenced table (hq.work_items); they are not a migration's triggers and must not count.
  triggers: `SELECT n.nspname || '.' || r.relname AS t,
      tg.tgname || ' ' || pg_get_triggerdef(tg.oid) || ' enabled=' || tg.tgenabled::text AS d
    FROM pg_trigger tg JOIN pg_class r ON r.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE NOT tg.tgisinternal AND n.nspname IN ${IN_SCHEMAS}`,
  functions: `SELECT '' AS t, n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid)
      || ') secdef=' || p.prosecdef || ' ' || p.prosrc AS d
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ${IN_SCHEMAS}`,
  inherits: `SELECT '' AS t, i.inhrelid::regclass::text || ' inherits ' || i.inhparent::regclass::text AS d
    FROM pg_inherits i`,
  classes: `SELECT n.nspname || '.' || c.relname AS t,
      c.relkind::text || ' owner=' || pg_get_userbyid(c.relowner) || ' acl=' || coalesce(c.relacl::text, '')
        || ' rls=' || c.relrowsecurity || ' options=' || coalesce(c.reloptions::text, '') AS d
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ${IN_SCHEMAS}`,
  policies: `SELECT schemaname || '.' || tablename AS t,
      policyname || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') AS d
    FROM pg_policies WHERE schemaname IN ${IN_SCHEMAS}`,
  rules: `SELECT schemaname || '.' || tablename AS t, rulename || ' ' || definition AS d
    FROM pg_rules WHERE schemaname IN ${IN_SCHEMAS}`,
  types: `SELECT '' AS t, n.nspname || '.' || ty.typname || ' ' || ty.typtype::text AS d
    FROM pg_type ty JOIN pg_namespace n ON n.oid = ty.typnamespace
    WHERE n.nspname IN ${IN_SCHEMAS} AND ty.typtype IN ('e', 'd', 'r', 'm')`,
}

async function takeCatalog(client: PgClient): Promise<Catalog> {
  const out: Catalog = {}
  for (const [name, query] of Object.entries(CATALOG_QUERIES)) {
    out[name] = (await client.query<CatalogRow>(query)).rows
  }
  return out
}

/** Every row of every table in schema hq, as JSON, in a stable order. */
async function takeRows(client: PgClient): Promise<Record<string, string[]>> {
  const tables = (
    await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'hq' ORDER BY 1`,
    )
  ).rows.map((r) => r.table_name)
  const out: Record<string, string[]> = {}
  for (const table of tables) {
    const rows = await client.query<{ j: string }>(
      `SELECT to_jsonb(x)::text AS j FROM hq."${table}" x ORDER BY 1`,
    )
    out[table] = rows.rows.map((r) => r.j)
  }
  return out
}

/** Each chunk as drizzle's migrator sends it: the file split on the breakpoint, nothing stripped. */
export const chunksOf = (text: string): string[] => text.split("--> statement-breakpoint")

/** The text of a journal entry's migration file. */
export const migrationText = (tag: string): string =>
  readFileSync(join(HQ_MIGRATIONS_FOLDER, `${tag}.sql`), "utf8")

/** One row in each table that exists at 0005 (entries to spend holds), so a rewrite or an empty shows. */
export const SEED_0005 = `
  INSERT INTO hq.entries (id, kind, slug, created_at) VALUES ('e1', 'fact', 'f', now());
  INSERT INTO hq.entry_versions (id, entry_id, version, title, body, author_type, author_id, created_at)
    VALUES ('v1', 'e1', 1, 't', '{"text":"x"}'::jsonb, 'person', 'u', now());
  INSERT INTO hq.proposals (id, kind, slug, title, body, reason, status, proposed_by_type, proposed_by_id, created_at)
    VALUES ('p1', 'fact', 'f', 't', '{"text":"x"}'::jsonb, 'r', 'pending', 'agent', 'k', now());
  INSERT INTO hq.founders (user_id, slack_user_id, created_at) VALUES ('u1', 'S1', now());
  INSERT INTO hq.slack_actions (key, outcome, slack_user_id, user_id, created_at) VALUES ('k1', 'grant', 'S1', 'u1', now());
  INSERT INTO hq.runs (id, task, trigger, runner, started_at) VALUES ('r1', 't', 'x', 'eve', now());
  INSERT INTO hq.spend (id, day, source, amount_usd, model, estimated, created_at) VALUES ('s1', '2030-01-01', 'eve', 1, 'm', false, now());
  INSERT INTO hq.spend_grant_requests (id, amount_usd, reason, status, requested_by, created_at) VALUES ('g1', 1, 'r', 'pending', 'k', now());
  INSERT INTO hq.spend_grants (id, day, amount_usd, granted_by, reason, created_at) VALUES ('sg1', '2030-01-01', 1, 'u1', 'r', now());
  INSERT INTO hq.spend_holds (id, day, estimate_usd, created_at) VALUES ('h1', '2030-01-01', 1, now());
`

/** One row in each of the nine work tables (0006). Run after SEED_0005 on a database at 0007. */
export const SEED_WORK = `
  INSERT INTO hq.work_items (id, title, repo, source, state, created_by_type, created_by_id,
    created_at, updated_at, state_changed_at)
    VALUES ('w1', 't', 'o/r', 'manual', 'signal', 'system', 'system', now(), now(), now());
  INSERT INTO hq.signals (id, source, external_id, dedupe_key, repo, title, summary, occurred_at,
    received_at, item_id, recorded_by_type, recorded_by_id)
    VALUES ('sg1', 'github_issue', '1', 'k', 'o/r', 't', 's', now(), now(), 'w1', 'agent', 'key');
  INSERT INTO hq.attempts (id, item_id, number, cycle, kind, status, created_at)
    VALUES ('a1', 'w1', 1, 1, 'fix', 'succeeded', now());
  INSERT INTO hq.pull_requests (id, item_id, number, url, branch, base, head_sha, is_draft, state,
    opened_at, updated_at)
    VALUES ('pr1', 'w1', 1, 'https://github.com/o/r/pull/1', 'b', 'main', 'abc', false, 'open', now(), now());
  INSERT INTO hq.contract_items (id, item_id, cycle, position, text, verifier_kind, status,
    created_by_type, created_by_id)
    VALUES ('c1', 'w1', 1, 0, 't', 'ci', 'pending', 'agent', 'key');
  INSERT INTO hq.agent_questions (id, item_id, prompt, options, status, created_at)
    VALUES ('q1', 'w1', 'which?', '[{"id":"a","label":"A"}]'::jsonb, 'open', now());
  INSERT INTO hq.merge_approvals (id, item_id, pull_request_id, head_sha, status, requested_at)
    VALUES ('m1', 'w1', 'pr1', 'abc', 'pending', now());
  INSERT INTO hq.verification_windows (id, item_id, cycle, starts_at, ends_at, status)
    VALUES ('vw1', 'w1', 1, now(), now(), 'running');
  INSERT INTO hq.work_item_events (id, item_id, at, kind, actor_type, actor_id, cycle)
    VALUES ('ev1', 'w1', now(), 'transition', 'system', 'system', 1);
`

/** What a migration under test is expected to add, and what to apply it to. */
export interface CatalogSpec {
  /** The journal tags applied first, in order (found by name by the caller). */
  baseline: string[]
  /** SQL that puts a row in every hq table the baseline creates. */
  seed: string
  /** The texts of the migrations under test, in order, as the migrator would send them. */
  apply: string[]
  /** The tables they add, in schema hq. */
  newTables: string[]
  /** Sequences they add (identity columns), as `hq.<name>`. */
  newSequences: string[]
  /** The non-internal triggers they add: the table (schema hq) and the trigger's name. */
  newTriggers: { table: string; name: string }[]
  /** The functions they add, in schema hq, by name. */
  newFunctions: string[]
  /** The indexes they add other than primary keys, by name; omitted = not pinned. */
  newIndexes?: string[]
  /** A caller's own findings from what was added (e.g. a table's constraints). */
  extra?: (added: Catalog) => string[]
}

/**
 * Applies `spec.baseline`, seeds, snapshots, applies `spec.apply` and returns every way the result
 * differs from "only added what the spec names". Empty when it is exactly that. A migration the
 * database cannot apply at all is a violation too.
 */
export async function catalogViolations(spec: CatalogSpec): Promise<string[]> {
  const test = await createTestDb() // starter's migrations: the auth tables in `public`
  const client = test.db.$client
  const found: string[] = []
  try {
    for (const tag of spec.baseline) {
      for (const chunk of chunksOf(migrationText(tag))) await client.exec(chunk)
    }
    await client.exec(spec.seed)
    const rowsBefore = await takeRows(client)
    for (const [table, rows] of Object.entries(rowsBefore)) {
      if (rows.length === 0) throw new Error(`the seed left hq.${table} empty: extend the seed`)
    }
    const before = await takeCatalog(client)

    try {
      for (const text of spec.apply) {
        for (const chunk of chunksOf(text)) await client.exec(chunk)
      }
    } catch (error) {
      return [`a migration under test cannot be applied: ${String((error as Error).message)}`]
    }
    const after = await takeCatalog(client)
    const rowsAfter = await takeRows(client)

    const key = (r: CatalogRow) => `${r.t}\u0000${r.d}`
    const NEW = new Set(spec.newTables.map((t) => `hq.${t}`))
    const added: Catalog = {}
    for (const category of Object.keys(CATALOG_QUERIES)) {
      const had = new Set((before[category] ?? []).map(key))
      const has = new Set((after[category] ?? []).map(key))
      for (const r of before[category] ?? []) {
        if (!has.has(key(r))) found.push(`${category}: changed or removed: ${r.t} ${r.d}`)
      }
      added[category] = (after[category] ?? []).filter((r) => !had.has(key(r)))
    }
    // Rows: nothing existing changed, and the new tables start empty.
    for (const [table, rows] of Object.entries(rowsBefore)) {
      if (JSON.stringify(rowsAfter[table]) !== JSON.stringify(rows))
        found.push(`rows: hq.${table} changed`)
    }
    const newTablesWithRows = Object.keys(rowsAfter).filter(
      (t) => !(t in rowsBefore) && (rowsAfter[t]?.length ?? 0) > 0,
    )
    if (newTablesWithRows.length > 0)
      found.push(`rows: new tables hold rows: ${newTablesWithRows.join(", ")}`)

    // What is new belongs to the new tables, and only to them.
    for (const category of ["columns", "constraints", "indexes"]) {
      for (const r of added[category] ?? []) {
        if (!NEW.has(r.t)) found.push(`${category}: added to an existing table: ${r.t} ${r.d}`)
      }
    }
    const classTables = (added.classes ?? []).filter((r) => r.d.startsWith("r ")).map((r) => r.t)
    if (new Set(classTables).size !== NEW.size || !classTables.every((t) => NEW.has(t))) {
      found.push(
        `classes: the new tables are not exactly the ${NEW.size} expected: ${classTables.join(", ")}`,
      )
    }
    const indexName = (r: CatalogRow) => `${r.t.split(".")[0]}.${r.d.split(" ")[0]}`
    const newIndexNames = new Set((added.indexes ?? []).map(indexName))
    const sequences = new Set(spec.newSequences)
    for (const r of added.classes ?? []) {
      const kind = r.d[0]
      const ok =
        kind === "r" ||
        (kind === "i" && newIndexNames.has(r.t)) ||
        (kind === "S" && sequences.has(r.t)) ||
        (kind === "i" && /^hq\.\w+_pkey$/.test(r.t))
      if (!ok) found.push(`classes: unexpected new object: ${r.t} ${r.d}`)
    }
    const newSequenceNames = (added.classes ?? []).filter((r) => r.d[0] === "S").map((r) => r.t)
    if (
      newSequenceNames.length !== sequences.size ||
      !newSequenceNames.every((s) => sequences.has(s))
    ) {
      found.push(`classes: the new sequences are not exactly: ${[...sequences].join(", ")}`)
    }
    if (spec.newIndexes) {
      const named = (added.indexes ?? [])
        .map((r) => r.d.split(" ")[0] ?? "")
        .filter((n) => !n.endsWith("_pkey"))
      if (
        named.length !== spec.newIndexes.length ||
        !spec.newIndexes.every((n) => named.includes(n))
      ) {
        found.push(`indexes: the new indexes are not exactly: ${spec.newIndexes.join(", ")}`)
      }
    }
    for (const r of added.triggers ?? []) {
      const expected = spec.newTriggers.some(
        (t) => r.t === `hq.${t.table}` && r.d.startsWith(`${t.name} `),
      )
      if (!expected) found.push(`triggers: unexpected: ${r.t} ${r.d}`)
    }
    if ((added.triggers ?? []).length !== spec.newTriggers.length) {
      found.push(
        `triggers: expected ${spec.newTriggers.length} new triggers, found ${(added.triggers ?? []).length}`,
      )
    }
    for (const r of added.functions ?? []) {
      if (!spec.newFunctions.some((f) => r.d.startsWith(`hq.${f}() `)))
        found.push(`functions: unexpected: ${r.d}`)
    }
    if ((added.functions ?? []).length !== spec.newFunctions.length) {
      found.push(
        `functions: expected ${spec.newFunctions.length} new functions, found ${(added.functions ?? []).length}`,
      )
    }
    for (const category of ["inherits", "policies", "rules", "types"]) {
      for (const r of added[category] ?? []) found.push(`${category}: unexpected: ${r.t} ${r.d}`)
    }
    found.push(...(spec.extra?.(added) ?? []))
    return found
  } finally {
    await test.close()
  }
}
