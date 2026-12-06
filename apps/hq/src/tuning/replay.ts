// Replay on past incidents (I31): a policy dry run. Recorded items go through Phase 5's own
// `evaluateStart` and `evaluateMerge` under the policy as it is and under the proposed one; no agent
// runs and no model is asked. Pure: facts in, a report out, no clock, no database. Whatever the
// engine does not enforce is named in `cannotReplay` and changes nothing.
import { evaluateMerge, evaluateStart } from "../policy/evaluate"
import { classifyChange } from "../policy/widening"
import type {
  FounderDecisions,
  MergeFacts,
  PolicyConfig,
  SignalClass,
  TierId,
  UnlockRow,
  Violation,
} from "../policy/types"

/** At most this many rows come back; `rowsTotal` counts them all. */
export const ROWS_MAX = 50
export const TITLE_MAX_CHARS = 120

/** Said whenever a change widens: a refused start leaves no attempt, so the record cannot show it. */
export const WIDENING_NOTE =
  "Only work that started is in the record: a wider limit shows what it would stop, not what it would add."

/** What a replay never models, as the decision record words it. */
export const REPLAY_LIMITS =
  "Replay does not model prompts, model choices, notification rules, headroom reserve, sandbox " +
  "tools, turn limit and timeout (recorded, not enforced), or anything outside the candidate paths."

/** The settings the engine itself reads: a change to one of these is replayed. */
const REPLAYED = ["attempts.perItem", "attempts.perDay", "autoMerge.maxDiffLines"] as const
const isReplayed = (path: string): boolean =>
  path.startsWith("autonomy.") || (REPLAYED as readonly string[]).includes(path)

export interface ReplayItem {
  itemId: string
  displayId: string
  title: string
  cls: SignalClass
  /** When the item's newest fix attempt was requested: the start this replay asks about. */
  at: Date
  /** Attempt rows created on that UTC day before it, of every kind. */
  attemptsToday: number
  /** Fix attempts of the item's cycle that counted as used before it. */
  itemAttemptsUsed: number
  /** The limit stored on the item; null reads as the policy's per-item limit. */
  itemAttemptLimit: number | null
  /**
   * The readiness this item's own repo has (null: none, which is locked). Unset: the report's.
   */
  unlocks?: UnlockRow[] | null
  /** The repo the item belongs to: how the data layer finds its readiness. */
  repo?: string
  /** Null when the item has no MERGED pull request: only a merge counts as one. */
  merge: MergeFacts | null
  /** The item has a pull request that was opened or closed but never merged (not counted). */
  unmergedPullRequest?: boolean
  outcome: "done" | "reopened" | "stopped" | "open"
}

export interface ReplayChange {
  path: string
  before: unknown
  after: unknown
}

type Label<T extends string> = { before: T; after: T }

export interface ReplayRow {
  itemId: string
  displayId: string
  /** Plain text: control characters removed, at most TITLE_MAX_CHARS. Markup stays characters. */
  title: string
  cls: SignalClass
  at: Date
  outcome: ReplayItem["outcome"]
  /** "allowed", or the refusal reason: the agent's own start, limited by budgets only. */
  start: Label<string>
  /** The same for a start by policy, the only origin a class level limits. */
  dispatch: Label<string>
  /** Null when the item has no pull request. */
  merge: (Label<"founder" | "policy"> & { tier: TierId; reasons: string[] }) | null
  what: string
}

export interface ReplayReport {
  /** The items the changed settings could touch. */
  evaluated: number
  changes: ReplayChange[]
  /** Changed paths whose setting replay does not model. */
  cannotReplay: string[]
  limits: string
  /** Set by the caller when the change is refused: `after` is then `before`. */
  blocked: { message: string; violations: Violation[] } | null
  notes: string[]
  headline: string
  /** Agent starts allowed before and refused after. */
  startsRefused: number
  startsNewlyAllowed: number
  dispatch: { allowedBefore: number; allowedAfter: number }
  mergeByPolicyBefore: number
  mergeByPolicy: number
  /** Merges that would have gone by policy whose item was reopened afterwards. */
  mergeByPolicyLaterReopened: number
  /** Merges that still need a founder under the changed policy: by tier and by reason. */
  mergeStaysFounder: {
    total: number
    tiers: Record<string, number>
    reasons: Record<string, number>
  }
  rowsTotal: number
  rows: ReplayRow[]
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** Every leaf path whose value differs, sorted; an array is one value. */
function changesBetween(before: unknown, after: unknown, path = ""): ReplayChange[] {
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    return keys.flatMap((k) =>
      changesBetween(before[k], after[k], path === "" ? k : `${path}.${k}`),
    )
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, before, after }]
}

/** Control, zero-width, line-separator and bidirectional-override characters. */
const isUnsafe = (c: number): boolean =>
  c < 0x20 ||
  (c >= 0x7f && c <= 0x9f) ||
  (c >= 0x200b && c <= 0x200f) ||
  c === 0x2028 ||
  c === 0x2029 ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069)

/** A title as text: control and direction characters become spaces, runs collapse, then it is cut. */
export function plainTitle(title: string): string {
  const spaced = Array.from(String(title), (ch) => (isUnsafe(ch.codePointAt(0) ?? 0) ? " " : ch))
  const flat = spaced.join("").replace(/ {2,}/g, " ").trim()
  return flat.length > TITLE_MAX_CHARS ? `${flat.slice(0, TITLE_MAX_CHARS - 1)}…` : flat
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function replayPolicy(i: {
  items: ReplayItem[]
  before: PolicyConfig
  after: PolicyConfig
  decisions: FounderDecisions
  unlocks: UnlockRow[] | null
}): ReplayReport {
  const { before, after, decisions, unlocks } = i
  const changes = changesBetween(before, after)
  const replayed = changes.filter((c) => isReplayed(c.path))
  const cannotReplay = changes.filter((c) => !isReplayed(c.path)).map((c) => c.path)

  // A change to class levels only reaches those classes; a budget or a size limit reaches every item.
  const classOnly = replayed.length > 0 && replayed.every((c) => c.path.startsWith("autonomy."))
  const classes = new Set(replayed.map((c) => c.path.slice("autonomy.".length)))
  const inScope = (cls: string) => replayed.length > 0 && (!classOnly || classes.has(cls))

  const items = [...i.items]
    .filter((it) => inScope(it.cls))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || (a.displayId < b.displayId ? -1 : 1))

  const rows: ReplayRow[] = []
  let rowsTotal = 0
  let startsRefused = 0
  let startsNewlyAllowed = 0
  let dispatchBefore = 0
  let dispatchAfter = 0
  let mergeBefore = 0
  let mergeAfter = 0
  let mergeReopened = 0
  const stays = {
    total: 0,
    tiers: {} as Record<string, number>,
    reasons: {} as Record<string, number>,
  }

  for (const it of items) {
    const startFacts = (origin: "agent_start" | "policy_dispatch") => ({
      origin,
      signalClass: it.cls,
      paused: false,
      attemptsToday: it.attemptsToday,
      itemAttemptsUsed: it.itemAttemptsUsed,
      itemAttemptLimit: it.itemAttemptLimit,
      // The Eve spend cap is not replayed (headroom is in `limits`): assume room.
      headroomPercent: 100,
    })
    const itemUnlocks = it.unlocks === undefined ? unlocks : it.unlocks
    const startB = evaluateStart(startFacts("agent_start"), before, decisions, itemUnlocks)
    const startA = evaluateStart(startFacts("agent_start"), after, decisions, itemUnlocks)
    const dispB = evaluateStart(startFacts("policy_dispatch"), before, decisions, itemUnlocks)
    const dispA = evaluateStart(startFacts("policy_dispatch"), after, decisions, itemUnlocks)
    const label = (v: typeof startB) => (v.allowed ? "allowed" : v.reason)
    if (startB.allowed && !startA.allowed) startsRefused++
    if (!startB.allowed && startA.allowed) startsNewlyAllowed++
    if (dispB.allowed) dispatchBefore++
    if (dispA.allowed) dispatchAfter++

    const mergeB = it.merge ? evaluateMerge(it.merge, before, decisions, itemUnlocks) : null
    const mergeA = it.merge ? evaluateMerge(it.merge, after, decisions, itemUnlocks) : null
    if (mergeB?.requires === "policy") mergeBefore++
    if (mergeA?.requires === "policy") {
      mergeAfter++
      if (it.outcome === "reopened") mergeReopened++
    } else if (mergeA) {
      stays.total++
      stays.tiers[mergeA.tier] = (stays.tiers[mergeA.tier] ?? 0) + 1
      for (const r of mergeA.reasons) stays.reasons[r] = (stays.reasons[r] ?? 0) + 1
    }

    const what: string[] = []
    if (label(startB) !== label(startA)) {
      what.push(
        startA.allowed
          ? "The agent's start would have been allowed"
          : `The agent's start would have been refused: ${startA.message}`,
      )
    }
    if (label(dispB) !== label(dispA)) {
      what.push(
        dispA.allowed
          ? "A start by policy would have been allowed"
          : `A start by policy would not have been allowed: ${dispA.message}`,
      )
    }
    if (mergeB && mergeA && mergeB.requires !== mergeA.requires) {
      what.push(
        mergeA.requires === "policy"
          ? "The merge would have gone by policy, with no founder"
          : `The merge would have needed a founder: ${mergeA.reasons.join(", ")}`,
      )
    }
    if (what.length === 0) continue
    rowsTotal++
    if (rows.length >= ROWS_MAX) continue
    rows.push({
      itemId: it.itemId,
      displayId: it.displayId,
      title: plainTitle(it.title),
      cls: it.cls,
      at: it.at,
      outcome: it.outcome,
      start: { before: label(startB), after: label(startA) },
      dispatch: { before: label(dispB), after: label(dispA) },
      merge:
        mergeB && mergeA
          ? {
              before: mergeB.requires,
              after: mergeA.requires,
              tier: mergeA.tier,
              reasons: mergeA.reasons,
            }
          : null,
      what: what.join("; "),
    })
  }

  const widening = replayed.some((c) => classifyChange(c) === "widens")
  const notes: string[] = []
  if (widening) notes.push(WIDENING_NOTE)
  const unmerged = items.filter((it) => it.unmergedPullRequest === true).length
  if (unmerged > 0) {
    notes.push(
      `${plural(unmerged, "item has", "items have")} a pull request that was never merged: not counted as a merge.`,
    )
  }

  const parts: string[] = []
  if (startsRefused > 0) parts.push(`refused ${plural(startsRefused, "start", "starts")}`)
  if (startsNewlyAllowed > 0) {
    parts.push(`allowed ${plural(startsNewlyAllowed, "more start", "more starts")}`)
  }
  if (dispatchAfter > dispatchBefore) {
    parts.push(
      `started ${plural(dispatchAfter - dispatchBefore, "more item", "more items")} by policy`,
    )
  } else if (dispatchAfter < dispatchBefore) {
    parts.push(
      `started ${plural(dispatchBefore - dispatchAfter, "fewer item", "fewer items")} by policy`,
    )
  }
  if (mergeAfter !== mergeBefore) {
    parts.push(
      `merged ${plural(mergeAfter, "change", "changes")} by policy instead of the ${mergeBefore} ` +
        `the current policy would allow (${mergeReopened} later reopened)`,
    )
  }
  const scope = plural(items.length, "item", "items")
  const headline =
    items.length === 0
      ? changes.length === 0
        ? "Nothing to replay: no setting changes."
        : "Nothing to replay: no past item this change could touch."
      : parts.length === 0
        ? widening
          ? `Among the ${scope} that started, this would have changed nothing.`
          : `Over ${scope}, this would have changed nothing.`
        : `Over ${scope}, this would have ${parts.join(" and ")}.`

  return {
    evaluated: items.length,
    changes,
    cannotReplay,
    limits: REPLAY_LIMITS,
    blocked: null,
    notes,
    headline,
    startsRefused,
    startsNewlyAllowed,
    dispatch: { allowedBefore: dispatchBefore, allowedAfter: dispatchAfter },
    mergeByPolicyBefore: mergeBefore,
    mergeByPolicy: mergeAfter,
    mergeByPolicyLaterReopened: mergeReopened,
    mergeStaysFounder: stays,
    rowsTotal,
    rows,
  }
}
