// The kill switch: pause and resume every agent, a founder's decision, kept as audit rows. The state
// is the newest `paused` or `resumed` row of the policy audit by `seq`, so there is no flag to drift
// from the history.
//
// WHY THE LOCK. `seq` is an identity value: assigned when the row is inserted, not when its
// transaction commits, and a rolled-back insert uses one up (there are gaps; nobody may treat it as a
// contiguous high-water mark). Two writers that read, decide and insert without a lock can therefore
// both decide from the same state, or commit in the opposite order to their `seq`. So `pauseAgents`
// and `resumeAgents` each run in ONE transaction whose FIRST statement takes
// `pg_advisory_xact_lock(hashtext('hq.pause'))` (exclusive), read the state AFTER taking it, return
// `changed: false` without inserting when the state already holds, and otherwise insert and build the
// reply before the lock is released at commit. Under that lock `seq` order is commit order, and each
// reply is the state at its own commit.
//
// THE GUARDS. Every guard that reads the pause state to let an agent act (Phase 5, Task 5: attempt
// starts, claims, requests, the dispatch gates) takes the SHARED form, `lockPauseShared`, in its own
// transaction BEFORE it reads `readPause`, and holds it to its commit: a pause cannot commit between
// the guard's read and its write, and a guard cannot act on a read that predates a committed pause.
// Many guards share the lock and never wait for each other; only a pause or a resume waits for them.
// LOCK ORDER, everywhere: the attempt-start lock, then the item lock, then this one. Never take the
// pause lock first and then another: that is the order a deadlock needs.
//
// WHO WRITES. ONLY the two functions below write `paused` and `resumed` rows (a source test proves
// it: `pause.test.ts` greps every non-test file for the shape of such a write). `appendAudit` and
// `insertAuditRow` still accept any kind, so a variable kind cannot be caught by a grep; the same test
// narrows who may insert into the audit table at all.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { desc, inArray, sql } from "drizzle-orm"

import { policyAudit } from "../db/schema"
import { MAX_NOTE_CHARS } from "../policy/constants"
import type { Tx } from "./work-items"

type Db = Database | Tx

export interface PauseState {
  paused: boolean
  since: Date | null
  by: string | null
  note: string | null
}

/** The audit row's `message` holds at most this much; a longer note is kept whole in `detail.note`. */
const MESSAGE_MAX = 300
const ACTOR_MAX = 200

/** Exclusive: the first statement of a pause or a resume. */
const PAUSE_LOCK = sql`select pg_advisory_xact_lock(hashtext('hq.pause'))`

/**
 * The shared form, for guards: take it before `readPause` in the transaction that acts on the answer,
 * after the start lock and the item lock (lock order: start, item, pause). Held to commit.
 */
export async function lockPauseShared(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext('hq.pause'))`)
}

/**
 * The pause state: the newest `paused` or `resumed` row by `seq` (never by clock). A read only. A
 * caller that acts on the answer reads it inside a transaction that holds `lockPauseShared`.
 */
export async function readPause(db: Db): Promise<PauseState> {
  const [row] = await db
    .select()
    .from(policyAudit)
    .where(inArray(policyAudit.kind, ["paused", "resumed"]))
    .orderBy(desc(policyAudit.seq))
    .limit(1)
  if (!row || row.kind !== "paused") return { paused: false, since: null, by: null, note: null }
  const fromDetail = row.detail?.note
  return {
    paused: true,
    since: row.at,
    by: row.actorId,
    note: typeof fromDetail === "string" ? fromDetail : row.message,
  }
}

/** A blank note is no note; one over the policy's note limit is refused before anything is touched. */
function cleanNote(note: string | undefined): string | null {
  const text = note?.trim() || null
  if (text !== null && text.length > MAX_NOTE_CHARS) {
    throw new AppError("BAD_REQUEST", `A note is at most ${MAX_NOTE_CHARS} characters`)
  }
  return text
}

/** The columns of a pause or resume row but its kind: the cut message and, when cut, the whole note. */
const rowOf = (founderId: string, note: string | null, now: Date) => ({
  at: now,
  actorType: "founder" as const,
  actorId: founderId.slice(0, ACTOR_MAX),
  message: note === null ? null : note.slice(0, MESSAGE_MAX),
  detail: note !== null && note.length > MESSAGE_MAX ? { note } : null,
})

/**
 * Pause every agent. Idempotent: when agents are already paused nothing is written and the reply is
 * `changed: false` and names the pause that holds (its `since` and `by`, not this call's).
 */
export async function pauseAgents(
  db: Database,
  input: { founderId: string; note?: string; now: Date },
): Promise<{ paused: true; since: Date; by: string; changed: boolean }> {
  const note = cleanNote(input.note)
  return db.transaction(async (tx) => {
    await tx.execute(PAUSE_LOCK)
    const state = await readPause(tx)
    if (state.paused && state.since !== null && state.by !== null) {
      return { paused: true as const, since: state.since, by: state.by, changed: false }
    }
    await tx
      .insert(policyAudit)
      .values({ ...rowOf(input.founderId, note, input.now), kind: "paused" })
    return { paused: true as const, since: input.now, by: input.founderId, changed: true }
  })
}

/** Resume every agent. Idempotent: when nothing is paused nothing is written and the reply is `changed: false`. */
export async function resumeAgents(
  db: Database,
  input: { founderId: string; note?: string; now: Date },
): Promise<{ paused: false; changed: boolean }> {
  const note = cleanNote(input.note)
  return db.transaction(async (tx) => {
    await tx.execute(PAUSE_LOCK)
    const state = await readPause(tx)
    if (!state.paused) return { paused: false as const, changed: false }
    await tx
      .insert(policyAudit)
      .values({ ...rowOf(input.founderId, note, input.now), kind: "resumed" })
    return { paused: false as const, changed: true }
  })
}
