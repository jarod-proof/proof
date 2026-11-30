// Readiness: what hq has been told about a repo, and the three things a founder does about it.
//
// Honest data. A result is a probe's recorded fact: hq stamps the time (never the caller) and the
// agent's key may write one, so a result is evidence and can only clamp what an agent may do. An
// attestation is a founder's word, good for ATTESTATION_DAYS, and the only thing besides a probe
// that makes a check pass. A setup request is a work item. Nothing is derived or invented here, and
// nothing here raises what an agent may do: the maths is `policy/readiness.ts` and the levels are
// the policy engine's.
//
// `decisions` is a parameter, never imported (the data layer never names the founders' constant).
// Locks (each an advisory transaction lock, none held across a call to another door):
//  - `hq.readiness.record`: the repo count and the insert of a recording, and a fulfilment;
//  - `hq.readiness.probe`: one pending probe request per repo;
//  - `hq.readiness.setup`: one open setup per (repo, check, journey).
// The setup lock is taken without the attempt-start lock: `requestAttempt` is a second door, called
// on the root database after the item and the setup row have committed, never inside a transaction.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, desc, eq, inArray, isNull, lte, notInArray, sql } from "drizzle-orm"

import {
  readinessAttestations,
  readinessProbeRequests,
  readinessResults,
  readinessSetups,
  workItems,
} from "../db/schema"
import { ATTESTATION_DAYS, JOURNEY_ID_PATTERN, PARTIAL_ONLY_CHECKS } from "../policy/constants"
import {
  computeUnlocks,
  effectiveStatus,
  READINESS_CHECKS,
  READINESS_GROUPS,
  SETUP_BRIEFS,
  suggestSetups,
  unlockStatuses,
  type ProbeKind,
  type ProbeStatus,
  type ReadinessCheckId,
  type ResultInput,
  type UnlockRow,
} from "../policy/readiness"
import type { AttestationFacts, EffectiveStatus, FounderDecisions } from "../policy/types"
import { displayId } from "../work/machine"
import { requestAttempt } from "./attempts"
import { loadUnlocks } from "./policy"
import { insertAuditRow } from "./policy-audit"
import { checkRepo, checkText, createManualItem, type Actor, type Tx } from "./work-items"

type Db = Database | Tx

/** Hq keeps results for at most this many distinct repos: a result is evidence, and an agent's key writes it. */
export const READINESS_REPO_CAP = 5
export const RESULTS_MAX_PER_CALL = 10
export const DETAIL_MAX_CHARS = 300
export const EVIDENCE_MAX_ITEMS = 10
export const EVIDENCE_ITEM_MAX_CHARS = 300
export const JOURNEYS_MAX = 50
export const NOTE_MAX_CHARS = 300

const STATUSES: readonly ProbeStatus[] = ["pass", "partial", "missing", "unknown"]
const DAY_MS = 86_400_000

const bad = (message: string, hint?: string) =>
  new AppError("BAD_REQUEST", message, hint === undefined ? undefined : { hint })

const lock = (tx: Tx, name: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${name}))`)

const nameOf = (id: ReadinessCheckId) => READINESS_CHECKS.find((c) => c.id === id)?.name ?? id
const isCheckId = (value: unknown): value is ReadinessCheckId =>
  READINESS_CHECKS.some((c) => c.id === value)

/** The mock's four groups: a name and the one line it gives for why the group matters. */
const GROUP_COPY: Record<(typeof READINESS_GROUPS)[number], { name: string; why: string }> = {
  reproduce: {
    name: "Can reproduce",
    why: "An agent that cannot reproduce a bug can only guess",
  },
  detect: { name: "Can detect", why: "Signals must point at the code" },
  verify: {
    name: "Can verify",
    why: "A fix is only done when something independent checks it",
  },
  undo: { name: "Can undo", why: "Every automatic change must be reversible" },
}

// ---- what hq knows ------------------------------------------------------------------------------

/** A repo hq knows: one a work item names, one a founder asked a probe of, or one with results. */
async function isKnownRepo(db: Db, repo: string): Promise<boolean> {
  const [item] = await db
    .select({ id: workItems.id })
    .from(workItems)
    .where(sql`lower(${workItems.repo}) = ${repo}`)
    .limit(1)
  if (item) return true
  const [request] = await db
    .select({ id: readinessProbeRequests.id })
    .from(readinessProbeRequests)
    .where(eq(readinessProbeRequests.repo, repo))
    .limit(1)
  if (request) return true
  const [result] = await db
    .select({ id: readinessResults.id })
    .from(readinessResults)
    .where(eq(readinessResults.repo, repo))
    .limit(1)
  return result !== undefined
}

async function knownRepos(db: Db): Promise<string[]> {
  const found = new Set<string>()
  const add = (rows: { repo: string }[]) => {
    for (const r of rows) found.add(r.repo.toLowerCase())
  }
  add(await db.selectDistinct({ repo: workItems.repo }).from(workItems))
  add(await db.selectDistinct({ repo: readinessProbeRequests.repo }).from(readinessProbeRequests))
  add(await db.selectDistinct({ repo: readinessResults.repo }).from(readinessResults))
  add(await db.selectDistinct({ repo: readinessAttestations.repo }).from(readinessAttestations))
  add(await db.selectDistinct({ repo: readinessSetups.repo }).from(readinessSetups))
  return [...found].sort()
}

// ---- reading ------------------------------------------------------------------------------------

export interface ReadinessCheckRow {
  id: ReadinessCheckId
  name: string
  /** The static line under the check's name. */
  detail: string
  /** What the newest probe found, as it recorded it (at most 300 characters, plain text). */
  finding: string | null
  status: ProbeStatus
  source: "probe" | "attested" | "none"
  /** The newest probe's evidence as stored, plain text. */
  evidence: string[]
  probedAt: Date | null
  attestedBy: string | null
  expiresAt: Date | null
  probeKind: ProbeKind | null
  attestable: boolean
}

export interface RepoReadinessRow {
  repo: string
  probedAt: Date | null
  passing: number
  total: 10
  groups: { id: string; name: string; why: string; checks: ReadinessCheckRow[] }[]
  unlocks: UnlockRow[]
  setups: {
    checkId: ReadinessCheckId
    journeyId: string | null
    title: string
    open: { itemId: string; displayId: string } | null
  }[]
  probeRequestedAt: Date | null
}

const NO_FACTS = (): {
  effective: Record<ReadinessCheckId, EffectiveStatus>
  attested: Record<ReadinessCheckId, AttestationFacts | null>
} => ({
  effective: Object.fromEntries(
    READINESS_CHECKS.map((c) => [c.id, { status: "unknown", source: "none" }]),
  ) as Record<ReadinessCheckId, EffectiveStatus>,
  attested: Object.fromEntries(READINESS_CHECKS.map((c) => [c.id, null])) as Record<
    ReadinessCheckId,
    AttestationFacts | null
  >,
})

/**
 * Per repo: the newest result and newest attestation of each check, what each reads as now, the
 * unlocks (the policy engine's own `loadUnlocks`, so what is shown is what is judged), the setups
 * the results suggest with the open ones joined, and the pending probe request. The newest result
 * is the latest `probed_at`, ties by the later id, exactly `loadUnlocks`'s order. Without `repo`,
 * every repo hq knows; a repo hq does not know has no row.
 */
export async function readReadiness(
  db: Database,
  input: { repo?: string; decisions: FounderDecisions; now: Date },
): Promise<RepoReadinessRow[]> {
  const { now } = input
  let repos: string[]
  if (input.repo === undefined) repos = await knownRepos(db)
  else {
    const repo = checkRepo(input.repo)
    repos = (await isKnownRepo(db, repo)) ? [repo] : []
  }
  if (repos.length === 0) return []

  const results = await db
    .selectDistinctOn([readinessResults.repo, readinessResults.checkId])
    .from(readinessResults)
    .where(inArray(readinessResults.repo, repos))
    .orderBy(
      readinessResults.repo,
      readinessResults.checkId,
      desc(readinessResults.probedAt),
      desc(readinessResults.id),
    )
  const attestations = await db
    .selectDistinctOn([readinessAttestations.repo, readinessAttestations.checkId])
    .from(readinessAttestations)
    .where(inArray(readinessAttestations.repo, repos))
    .orderBy(
      readinessAttestations.repo,
      readinessAttestations.checkId,
      desc(readinessAttestations.attestedAt),
      desc(readinessAttestations.id),
    )
  const pending = await db
    .select()
    .from(readinessProbeRequests)
    .where(
      and(inArray(readinessProbeRequests.repo, repos), isNull(readinessProbeRequests.fulfilledAt)),
    )
    .orderBy(readinessProbeRequests.requestedAt)
  const open = await db
    .select({
      repo: readinessSetups.repo,
      checkId: readinessSetups.checkId,
      journeyId: readinessSetups.journeyId,
      itemId: readinessSetups.itemId,
      number: workItems.number,
    })
    .from(readinessSetups)
    .innerJoin(workItems, eq(workItems.id, readinessSetups.itemId))
    .where(
      and(inArray(readinessSetups.repo, repos), notInArray(workItems.state, ["done", "stopped"])),
    )
    .orderBy(readinessSetups.createdAt, readinessSetups.id)

  const out: RepoReadinessRow[] = []
  for (const repo of repos) {
    const facts = NO_FACTS()
    const rowFor: Partial<Record<ReadinessCheckId, ReadinessCheckRow>> = {}
    let probedAt: Date | null = null
    let journeys: { id: string; covered: boolean }[] = []
    for (const check of READINESS_CHECKS) {
      const probe = results.find((r) => r.repo === repo && r.checkId === check.id)
      const attestation = attestations.find((a) => a.repo === repo && a.checkId === check.id)
      const attestedFacts: AttestationFacts | null = attestation
        ? { attestedAt: attestation.attestedAt, expiresAt: attestation.expiresAt }
        : null
      const effective = effectiveStatus(
        check.id,
        probe ? { status: probe.status, probedAt: probe.probedAt } : null,
        attestedFacts,
        now,
      )
      facts.effective[check.id] = effective
      facts.attested[check.id] = attestedFacts
      if (check.id === "e2e_core_journeys" && probe?.data) journeys = probe.data.journeys
      if (probe && (probedAt === null || probe.probedAt > probedAt)) probedAt = probe.probedAt
      const live =
        attestation !== undefined && attestation.attestedAt <= now && now < attestation.expiresAt
      rowFor[check.id] = {
        id: check.id,
        name: check.name,
        detail: check.detail,
        finding: probe ? probe.detail : null,
        status: effective.status,
        source: effective.source,
        evidence: probe ? probe.evidence : [],
        probedAt: probe ? probe.probedAt : null,
        attestedBy: live ? attestation.attestedBy : null,
        expiresAt: live ? attestation.expiresAt : null,
        probeKind: check.probe,
        attestable: check.attestable,
      }
    }
    const hasResults = results.some((r) => r.repo === repo)
    const unlocks = hasResults
      ? ((await loadUnlocks(db, input.decisions, now, repo)) ?? lockedUnlocks(input.decisions, now))
      : lockedUnlocks(input.decisions, now)
    const statuses = Object.fromEntries(
      READINESS_CHECKS.map((c) => [c.id, facts.effective[c.id].status]),
    ) as Record<ReadinessCheckId, ProbeStatus>
    const mine = open.filter((o) => o.repo === repo)
    out.push({
      repo,
      probedAt,
      passing: READINESS_CHECKS.filter((c) => facts.effective[c.id].status === "pass").length,
      total: 10,
      groups: READINESS_GROUPS.map((id) => ({
        id,
        ...GROUP_COPY[id],
        checks: READINESS_CHECKS.filter((c) => c.group === id).map(
          (c) => rowFor[c.id] as ReadinessCheckRow,
        ),
      })),
      unlocks,
      setups: suggestSetups(statuses, journeys).map((s) => {
        const found = mine.find((o) => o.checkId === s.checkId && o.journeyId === s.journeyId)
        return {
          ...s,
          open: found ? { itemId: found.itemId, displayId: displayId(found.number) } : null,
        }
      }),
      probeRequestedAt: pending.find((p) => p.repo === repo)?.requestedAt ?? null,
    })
  }
  return out
}

/** The unlock list of a repo with no results: what `loadUnlocks` calls null, every level above Open PR locked. */
function lockedUnlocks(decisions: FounderDecisions, now: Date): UnlockRow[] {
  const none = NO_FACTS()
  return computeUnlocks(unlockStatuses(none.effective, none.attested, now), [], decisions)
}

// ---- recording ----------------------------------------------------------------------------------

/** The repo as hq stores it: owner/name, already lower-case. A recording is refused otherwise. */
function strictRepo(value: unknown): string {
  const repo = checkRepo(value)
  if (repo !== value) throw bad("repo must be lower-case owner/name")
  return repo
}

type CheckedResult = {
  checkId: ReadinessCheckId
  status: ProbeStatus
  detail: string
  evidence: string[]
  data: { journeys: { id: string; covered: boolean }[] } | null
}

function checkJourneys(value: unknown): { id: string; covered: boolean }[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw bad("data must be an object with a journeys list")
  }
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== "journeys") throw bad("data holds only a journeys list")
  const list = (value as { journeys: unknown }).journeys
  if (!Array.isArray(list)) throw bad("journeys must be a list")
  if (list.length > JOURNEYS_MAX) throw bad(`journeys holds more than ${JOURNEYS_MAX} journeys`)
  const seen = new Set<string>()
  return list.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw bad("a journey is an object with an id and covered")
    }
    const { id, covered, ...rest } = entry as Record<string, unknown>
    if (Object.keys(rest).length > 0) throw bad("a journey holds only an id and covered")
    if (typeof id !== "string" || !JOURNEY_ID_PATTERN.test(id)) {
      throw bad("A journey id is a lowercase slug of at most 40 characters")
    }
    if (typeof covered !== "boolean") throw bad("covered must be true or false")
    if (seen.has(id)) throw bad(`The journey ${id} is listed twice`)
    seen.add(id)
    return { id, covered }
  })
}

function checkResult(value: unknown): CheckedResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw bad("A result is an object")
  }
  const r = value as Partial<Record<keyof ResultInput, unknown>>
  if (!isCheckId(r.checkId)) throw bad("That is not a readiness check")
  if (typeof r.status !== "string" || !STATUSES.includes(r.status as ProbeStatus)) {
    throw bad("status must be pass, partial, missing or unknown")
  }
  const status = r.status as ProbeStatus
  if (status === "pass" && PARTIAL_ONLY_CHECKS.includes(r.checkId)) {
    throw bad(
      `No probe can fully prove "${nameOf(r.checkId)}", so a probe may record partial or missing only`,
      "A founder attests the pass.",
    )
  }
  const detail = checkText("detail", r.detail, { max: DETAIL_MAX_CHARS, allowEmpty: true })
  if (!Array.isArray(r.evidence)) throw bad("evidence must be a list of text")
  if (r.evidence.length > EVIDENCE_MAX_ITEMS) {
    throw bad(`evidence holds more than ${EVIDENCE_MAX_ITEMS} items`)
  }
  const evidence = r.evidence.map((item: unknown) =>
    checkText("evidence", item, { max: EVIDENCE_ITEM_MAX_CHARS }),
  )
  let data: CheckedResult["data"] = null
  if (r.data !== undefined && r.data !== null) {
    if (r.checkId !== "e2e_core_journeys") throw bad("Only e2e_core_journeys carries journeys")
    data = { journeys: checkJourneys(r.data) }
  }
  return { checkId: r.checkId, status, detail, evidence, data }
}

/**
 * Record a probe's results for one repo, in one transaction: the rows (probed_at is `now`, hq's
 * clock, never an input), the fulfilment of the repo's pending probe request, and one
 * `readiness_recorded` audit row. A `pass` on a check no probe can fully prove, a journey id off the
 * slug pattern, a repo that is not lower-case owner/name, a repo hq does not know and a sixth
 * distinct repo are BAD_REQUEST, and a refused call stores nothing. Returns how many were stored.
 */
export async function recordResults(
  db: Database,
  input: { repo: string; results: ResultInput[]; recorder: Actor; now: Date },
): Promise<number> {
  const repo = strictRepo(input.repo)
  if (!Array.isArray(input.results) || input.results.length === 0) {
    throw bad("Record at least one result")
  }
  if (input.results.length > RESULTS_MAX_PER_CALL) {
    throw bad(`Record at most ${RESULTS_MAX_PER_CALL} results at a time`)
  }
  const results = input.results.map(checkResult)
  if (new Set(results.map((r) => r.checkId)).size !== results.length) {
    throw bad("Each check may appear once in a recording")
  }
  const { now, recorder } = input
  await db.transaction(async (tx) => {
    await lock(tx, "hq.readiness.record")
    const [have] = await tx
      .select({ id: readinessResults.id })
      .from(readinessResults)
      .where(eq(readinessResults.repo, repo))
      .limit(1)
    if (!have) {
      if (!(await isKnownRepo(tx, repo))) {
        throw bad(
          "hq does not know this repo",
          "A repo is known once a work item or a probe request names it.",
        )
      }
      const [counted] = await tx
        .select({ n: sql<number>`count(distinct ${readinessResults.repo})::int` })
        .from(readinessResults)
      if ((counted?.n ?? 0) >= READINESS_REPO_CAP) {
        throw bad(`hq keeps readiness results for at most ${READINESS_REPO_CAP} repos`)
      }
    }
    await tx.insert(readinessResults).values(
      results.map((r) => ({
        id: crypto.randomUUID(),
        repo,
        checkId: r.checkId,
        status: r.status,
        detail: r.detail,
        evidence: r.evidence,
        data: r.data,
        probedAt: now,
        recordedBy: recorder.id,
      })),
    )
    // The first fulfilment wins: the trigger refuses a second one, so only a request that is still
    // open is touched, and never one asked for after this recording's clock.
    await tx
      .update(readinessProbeRequests)
      .set({ fulfilledAt: now })
      .where(
        and(
          eq(readinessProbeRequests.repo, repo),
          isNull(readinessProbeRequests.fulfilledAt),
          lte(readinessProbeRequests.requestedAt, now),
        ),
      )
    await insertAuditRow(tx, {
      kind: "readiness_recorded",
      actorType: recorder.type === "founder" ? "founder" : "agent",
      actorId: recorder.id,
      subject: repo,
      message: `Recorded ${results.length} readiness result${results.length === 1 ? "" : "s"}`,
      detail: { results: results.map((r) => ({ checkId: r.checkId, status: r.status })) },
      now,
    })
  })
  return results.length
}

// ---- a founder's word, a founder's ask ------------------------------------------------------------

/** A founder's word that a check holds: good for ATTESTATION_DAYS from hq's clock. */
export async function attestCheck(
  db: Database,
  input: { repo: string; checkId: ReadinessCheckId; note: string; founderId: string; now: Date },
): Promise<{ expiresAt: Date }> {
  const repo = checkRepo(input.repo)
  const check = READINESS_CHECKS.find((c) => c.id === input.checkId)
  if (!check) throw bad("That is not a readiness check")
  if (!check.attestable) {
    throw bad(
      `"${check.name}" cannot be attested`,
      "Only a probe of the repo's own files can show it.",
    )
  }
  const note = checkText("note", typeof input.note === "string" ? input.note.trim() : input.note, {
    max: NOTE_MAX_CHARS,
  })
  const founderId = checkText("founderId", input.founderId, { max: 200 })
  const attestedAt = input.now
  const expiresAt = new Date(attestedAt.getTime() + ATTESTATION_DAYS * DAY_MS)
  if (!(expiresAt > attestedAt))
    throw new AppError("INTERNAL", "An attestation must end after it begins")
  await db.transaction(async (tx) => {
    if (!(await isKnownRepo(tx, repo))) throw bad("hq does not know this repo")
    await tx.insert(readinessAttestations).values({
      id: crypto.randomUUID(),
      repo,
      checkId: check.id,
      note,
      attestedBy: founderId,
      attestedAt,
      expiresAt,
    })
    await insertAuditRow(tx, {
      kind: "readiness_attested",
      actorType: "founder",
      actorId: founderId,
      subject: repo,
      message: `Attested "${check.name}"`,
      detail: { checkId: check.id, expiresAt: expiresAt.toISOString() },
      now: attestedAt,
    })
  })
  return { expiresAt }
}

/**
 * A founder asks for a probe of a repo. One request is pending per repo: asking again while one is
 * pending is that request. The request is what makes a repo known to hq before it has any work.
 */
export async function requestProbe(
  db: Database,
  input: { repo: string; founderId: string; now: Date },
): Promise<{ requestedAt: Date }> {
  const repo = checkRepo(input.repo)
  const founderId = checkText("founderId", input.founderId, { max: 200 })
  return db.transaction(async (tx) => {
    await lock(tx, "hq.readiness.probe")
    const [pending] = await tx
      .select({ requestedAt: readinessProbeRequests.requestedAt })
      .from(readinessProbeRequests)
      .where(and(eq(readinessProbeRequests.repo, repo), isNull(readinessProbeRequests.fulfilledAt)))
      .orderBy(readinessProbeRequests.requestedAt)
      .limit(1)
    if (pending) return { requestedAt: pending.requestedAt }
    await tx.insert(readinessProbeRequests).values({
      id: crypto.randomUUID(),
      repo,
      requestedBy: founderId,
      requestedAt: input.now,
    })
    return { requestedAt: input.now }
  })
}

// ---- the setup request ----------------------------------------------------------------------------

export interface SetupReply {
  itemId: string
  displayId: string
  brief: string
  started: boolean
  dispatch: "label" | "claim"
  /** Label mode: that nothing has started. Claim mode: why the attempt was refused, or null. */
  message: string | null
}

const labelNote = (repo: string) =>
  `Creating this item starts nothing. To start the work, open a GitHub issue in ${repo} with the ` +
  "brief above as its text and add the agent:build label."

/**
 * A founder asks for a readiness gap to be closed. Two commits, in this order: (1) the work item
 * (`manual`, titled for the check, the static brief as its text) and the `readiness_setups` row
 * that makes its class `readiness_setup`, under the setup lock and with no attempt-start lock; (2)
 * in `claim` mode only, `requestAttempt` as the founder, on the root database, never inside the
 * first transaction. A refusal of that attempt (a pause, a budget) leaves the item and the row, and
 * the reply says `started: false` with the refusal. In `label` mode (the shipped one) no attempt is
 * requested and the founder starts the work by opening a GitHub issue with the brief and adding the
 * `agent:build` label: the reply says so.
 */
export async function requestSetup(
  db: Database,
  input: {
    repo: string
    checkId: ReadinessCheckId
    journeyId?: string | null
    founderId: string
    dispatchMode: "label" | "claim"
    now: Date
  },
): Promise<SetupReply> {
  const repo = checkRepo(input.repo)
  const founderId = checkText("founderId", input.founderId, { max: 200 })
  if (!isCheckId(input.checkId)) throw bad("That is not a readiness check")
  const checkId = input.checkId
  const makeBrief = SETUP_BRIEFS[checkId]
  if (!makeBrief)
    throw bad(
      `There is no setup for "${nameOf(checkId)}"`,
      "Only a gap an agent can close has one.",
    )
  const journeyId = input.journeyId ?? null
  if (checkId === "e2e_core_journeys") {
    if (journeyId === null || !JOURNEY_ID_PATTERN.test(journeyId)) {
      throw bad("A journey id is a lowercase slug of at most 40 characters")
    }
  } else if (journeyId !== null) {
    throw bad(`"${nameOf(checkId)}" has no journey`)
  }
  const brief = makeBrief(journeyId)
  const now = input.now

  const created = await db.transaction(async (tx) => {
    await lock(tx, "hq.readiness.setup")
    if (!(await isKnownRepo(tx, repo))) throw bad("hq does not know this repo")
    if (journeyId !== null) {
      const [latest] = await tx
        .select({ data: readinessResults.data })
        .from(readinessResults)
        .where(and(eq(readinessResults.repo, repo), eq(readinessResults.checkId, checkId)))
        .orderBy(desc(readinessResults.probedAt), desc(readinessResults.id))
        .limit(1)
      if (!latest?.data?.journeys.some((j) => j.id === journeyId)) {
        throw bad("That journey is not in the latest results", "Ask for a probe first.")
      }
    }
    const [already] = await tx
      .select({ number: workItems.number })
      .from(readinessSetups)
      .innerJoin(workItems, eq(workItems.id, readinessSetups.itemId))
      .where(
        and(
          eq(readinessSetups.repo, repo),
          eq(readinessSetups.checkId, checkId),
          sql`${readinessSetups.journeyId} IS NOT DISTINCT FROM ${journeyId}::text`,
          notInArray(workItems.state, ["done", "stopped"]),
        ),
      )
      .limit(1)
    if (already) {
      throw new AppError(
        "CONFLICT",
        `A setup for this is already open: ${displayId(already.number)}`,
        {
          hint: "Stop that work item to ask again.",
        },
      )
    }
    // The item's own transaction becomes a savepoint inside this one.
    const item = await createManualItem(tx as Database, {
      title: `Readiness setup: ${nameOf(checkId)}`,
      body: brief,
      repo,
      founderId,
      now,
    })
    await tx.insert(readinessSetups).values({
      id: crypto.randomUUID(),
      repo,
      checkId,
      journeyId,
      itemId: item.itemId,
      createdBy: founderId,
      createdAt: now,
    })
    await insertAuditRow(tx, {
      kind: "setup_requested",
      actorType: "founder",
      actorId: founderId,
      subject: item.itemId,
      message: `Requested a setup for "${nameOf(checkId)}"`,
      detail: { repo, checkId, journeyId },
      now,
    })
    return item
  })

  if (input.dispatchMode === "label") {
    const note = labelNote(repo)
    return {
      ...created,
      brief: `${brief}\n\n---\n${note}`,
      started: false,
      dispatch: "label",
      message: note,
    }
  }
  try {
    await requestAttempt(db, {
      itemId: created.itemId,
      kind: "investigate",
      origin: "founder_request",
      instructions: brief,
      founderId,
      now,
    })
  } catch (error) {
    if (error instanceof AppError && (error.code === "CONFLICT" || error.code === "FORBIDDEN")) {
      return { ...created, brief, started: false, dispatch: "claim", message: error.message }
    }
    throw error
  }
  return { ...created, brief, started: true, dispatch: "claim", message: null }
}
