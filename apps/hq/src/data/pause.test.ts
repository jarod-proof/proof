// The kill switch on in-process Postgres (PGlite): what pause and resume write, what they reply,
// and that nothing else writes a paused or resumed row. The two-connection behaviour (the lock, the
// re-read after it) is in pause-race.test.ts: PGlite has one connection and serialises transactions.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { AppError } from "@proof/errors"
import { eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { policyAudit } from "../db/schema"
import { createHqTestDb } from "../testing"
import { pauseAgents, readPause, resumeAgents } from "./pause"
import { readPauseState } from "./policy-audit"

const T0 = new Date("2026-11-17T12:00:00Z")
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
const ALONE = { paused: false, since: null, by: null, note: null }

describe("pause and resume (PGlite)", () => {
  let test: Awaited<ReturnType<typeof createHqTestDb>>
  beforeAll(async () => {
    test = await createHqTestDb()
  })
  afterAll(() => test.close())

  const rows = () =>
    test.db
      .select()
      .from(policyAudit)
      .where(inArray(policyAudit.kind, ["paused", "resumed"]))
      .orderBy(policyAudit.seq)
  const caught = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    )

  it("nothing paused or resumed reads as not paused", async () => {
    expect(await readPause(test.db)).toEqual(ALONE)
    expect(await rows()).toHaveLength(0)
  })

  it("pausing writes one paused audit row with the founder and the note and reads as paused", async () => {
    const reply = await pauseAgents(test.db, { founderId: "f1", note: "stop the line", now: T0 })
    expect(reply).toEqual({ paused: true, since: T0, by: "f1", changed: true })
    const written = await rows()
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({
      kind: "paused",
      actorType: "founder",
      actorId: "f1",
      message: "stop the line",
      at: T0,
    })
    expect(await readPause(test.db)).toEqual({
      paused: true,
      since: T0,
      by: "f1",
      note: "stop the line",
    })
  })

  it("pausing twice writes one row and the second reply is changed false and names the first pause", async () => {
    const again = await pauseAgents(test.db, { founderId: "f2", note: "again", now: at(30) })
    expect(again).toEqual({ paused: true, since: T0, by: "f1", changed: false })
    expect(await rows()).toHaveLength(1)
    expect((await readPause(test.db)).by).toBe("f1")
  })

  it("resume restores and is idempotent", async () => {
    const first = await resumeAgents(test.db, { founderId: "f2", now: at(60) })
    expect(first).toEqual({ paused: false, changed: true })
    expect(await readPause(test.db)).toEqual(ALONE)
    const written = await rows()
    expect(written.map((r) => r.kind)).toEqual(["paused", "resumed"])
    expect(written[1]).toMatchObject({ actorType: "founder", actorId: "f2", at: at(60) })
    const second = await resumeAgents(test.db, { founderId: "f2", now: at(90) })
    expect(second).toEqual({ paused: false, changed: false })
    expect(await rows()).toHaveLength(2)
  })

  it("a pause after a resume is a new pause with its own since", async () => {
    const reply = await pauseAgents(test.db, { founderId: "f3", now: at(120) })
    expect(reply).toEqual({ paused: true, since: at(120), by: "f3", changed: true })
    expect(await readPause(test.db)).toEqual({
      paused: true,
      since: at(120),
      by: "f3",
      note: null,
    })
    await resumeAgents(test.db, { founderId: "f3", now: at(150) })
  })

  it("resuming when nothing was ever paused writes nothing", async () => {
    const fresh = await createHqTestDb()
    try {
      expect(await resumeAgents(fresh.db, { founderId: "f", now: T0 })).toEqual({
        paused: false,
        changed: false,
      })
      expect(await fresh.db.select().from(policyAudit)).toHaveLength(0)
    } finally {
      await fresh.close()
    }
  })

  it("the newest event by seq wins, not the newest by clock (rows inserted out of clock order)", async () => {
    const fresh = await createHqTestDb()
    try {
      // paused at a LATER clock, then resumed at an EARLIER one: the resume is the newest event
      await pauseAgents(fresh.db, { founderId: "f", now: at(100) })
      const reply = await resumeAgents(fresh.db, { founderId: "f", now: T0 })
      expect(reply).toEqual({ paused: false, changed: true })
      expect(await readPause(fresh.db)).toEqual(ALONE)
      // and the other way: a resume at a later clock, then a pause at an earlier one
      const pause = await pauseAgents(fresh.db, { founderId: "g", now: at(-500) })
      expect(pause).toMatchObject({ paused: true, changed: true, since: at(-500) })
      expect(await readPause(fresh.db)).toMatchObject({ paused: true, by: "g" })
      // rows written straight into the table, out of clock order, read the same way
      await fresh.db.insert(policyAudit).values([
        { at: at(900), kind: "paused", actorType: "founder", actorId: "x" },
        { at: at(10), kind: "resumed", actorType: "founder", actorId: "y" },
      ])
      expect(await readPause(fresh.db)).toEqual(ALONE)
    } finally {
      await fresh.close()
    }
  })

  it("a long note is kept whole in detail.note and cut in the message; readPause returns it whole", async () => {
    const fresh = await createHqTestDb()
    try {
      const note = `${"é".repeat(499)}z`
      await pauseAgents(fresh.db, { founderId: "f", note, now: T0 })
      const [row] = await fresh.db.select().from(policyAudit).where(eq(policyAudit.kind, "paused"))
      expect(row?.detail).toEqual({ note })
      expect(row?.message).toBe(note.slice(0, 300))
      expect((await readPause(fresh.db)).note).toBe(note)
      // a short note needs no detail
      await resumeAgents(fresh.db, { founderId: "f", now: at(1) })
      await pauseAgents(fresh.db, { founderId: "f", note: "  brief  ", now: at(2) })
      expect((await readPause(fresh.db)).note).toBe("brief")
    } finally {
      await fresh.close()
    }
  })

  it("a blank note is no note, and a note over 500 characters is BAD_REQUEST and writes nothing", async () => {
    const fresh = await createHqTestDb()
    try {
      await pauseAgents(fresh.db, { founderId: "f", note: "   ", now: T0 })
      expect((await readPause(fresh.db)).note).toBeNull()
      await resumeAgents(fresh.db, { founderId: "f", now: at(1) })
      const before = (await fresh.db.select().from(policyAudit)).length
      for (const run of [
        () => pauseAgents(fresh.db, { founderId: "f", note: "x".repeat(501), now: at(2) }),
        () => resumeAgents(fresh.db, { founderId: "f", note: "x".repeat(501), now: at(2) }),
      ]) {
        const e = await caught(run())
        expect(e).toBeInstanceOf(AppError)
        expect((e as AppError).code).toBe("BAD_REQUEST")
      }
      expect((await fresh.db.select().from(policyAudit)).length).toBe(before)
    } finally {
      await fresh.close()
    }
  })

  it("a resume's note is kept on its row", async () => {
    const fresh = await createHqTestDb()
    try {
      await pauseAgents(fresh.db, { founderId: "f", now: T0 })
      await resumeAgents(fresh.db, { founderId: "f", note: "all clear", now: at(1) })
      const [row] = await fresh.db.select().from(policyAudit).where(eq(policyAudit.kind, "resumed"))
      expect(row?.message).toBe("all clear")
    } finally {
      await fresh.close()
    }
  })

  it("two pauses started at once write one row and exactly one reply has changed true", async () => {
    const fresh = await createHqTestDb()
    try {
      const replies = await Promise.all([
        pauseAgents(fresh.db, { founderId: "a", now: T0 }),
        pauseAgents(fresh.db, { founderId: "b", now: T0 }),
        pauseAgents(fresh.db, { founderId: "c", now: T0 }),
      ])
      expect(replies.filter((r) => r.changed)).toHaveLength(1)
      expect(
        (await fresh.db.select().from(policyAudit).where(eq(policyAudit.kind, "paused"))).length,
      ).toBe(1)
      // every reply names the one pause that holds
      const winner = replies.find((r) => r.changed)
      for (const r of replies) expect(r).toMatchObject({ by: winner?.by, since: T0 })
    } finally {
      await fresh.close()
    }
  })

  it("readPauseState, A3's name for the read, is the same function", async () => {
    expect(readPauseState).toBe(readPause)
  })
})

// ONLY the locked functions of pause.ts write paused or resumed rows. A grep cannot see a kind held
// in a variable (a caller that builds the kind at run time would pass it), so the second check
// narrows who may touch the audit table at all: policy-audit.ts (its writers) and pause.ts.
describe("only pause.ts writes paused and resumed rows (a source test)", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..")
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name)
      if (e.isDirectory()) return sources(path)
      return /\.tsx?$/.test(e.name) && !/\.test(\.helpers)?\.tsx?$/.test(e.name) ? [path] : []
    })
  const rel = (path: string) => relative(SRC, path)
  const all = sources(SRC)

  it("no other non-test source names the kinds in a row it writes", () => {
    // `kind: "paused"` and `kind: 'resumed'` (any spacing), the shape of every audit write
    const WRITE = /\bkind\s*:\s*["'`](paused|resumed)["'`]/
    const found = all.filter((p) => WRITE.test(readFileSync(p, "utf8"))).map(rel)
    expect(found).toEqual(["data/pause.ts"])
  })

  it("the audit table is inserted into only by policy-audit.ts and pause.ts", () => {
    const INSERT = /\.insert\(\s*policyAudit\s*\)/
    const found = all.filter((p) => INSERT.test(readFileSync(p, "utf8"))).map(rel)
    expect(found.sort()).toEqual(["data/pause.ts", "data/policy-audit.ts"])
  })

  it("no non-test source passes a computed kind to appendAudit or insertAuditRow", () => {
    // every caller names its kind as a literal, so the check above sees what it writes
    const CALL = /\b(appendAudit|insertAuditRow)\(/g
    for (const path of all) {
      const text = readFileSync(path, "utf8")
      for (const match of text.matchAll(CALL)) {
        const body = text.slice(match.index, match.index + 400)
        const kind = /\bkind\s*:\s*([^,\n]+)/.exec(body)?.[1]?.trim() ?? ""
        if (kind === "" && /\.\.\./.test(body.slice(0, 120))) {
          throw new Error(`${rel(path)} spreads a row into ${match[1]}: name the kind literally`)
        }
        if (kind !== "" && !/^["'`]/.test(kind) && !/^e\.kind$/.test(kind)) {
          throw new Error(`${rel(path)} computes the audit kind (${kind})`)
        }
      }
    }
  })
})
