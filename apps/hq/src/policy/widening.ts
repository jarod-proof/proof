// Whether a change to the policy narrows what agents may do, with no I/O and no clock. The rule is
// one-sided on purpose: a change is `narrows` only when it is PROVABLY narrower, so an unknown path,
// an equal value, a value of the wrong type, NaN and every setting without a defined direction all
// read `widens`. Only a founder saves a widening; the system form of `savePolicy` (the tuning
// sweep's) refuses anything that is not `narrows`.
import {
  levelIndex,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  SIGNAL_CLASSES,
  SYSTEM_SAVE_PATHS,
} from "./constants"
import type { PolicyChange } from "./types"

export type ChangeClass = "narrows" | "widens"

/** Counts that narrow when they go DOWN: a smaller allowance is less the agents may do. */
const LOWER_NARROWS = new Set([
  "attempts.perItem",
  "attempts.perDay",
  "attempts.turnLimit",
  "attempts.timeoutMinutes",
  "autoMerge.maxDiffLines",
])
/** A reserve held back from agents narrows when it goes UP. */
const HIGHER_NARROWS = new Set(["headroomReservePercent"])

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v)

const channelRank = (v: unknown): number => NOTIFICATION_CHANNELS.findIndex((c) => c === v) // push 0 < digest 1 < off 2; -1 is not a channel

const isClass = (name: string): boolean => SIGNAL_CLASSES.some((c) => c === name)
const isEvent = (name: string): boolean => NOTIFICATION_EVENTS.some((e) => e === name)

export function classifyChange(c: { path: string; before: unknown; after: unknown }): ChangeClass {
  const { path, before, after } = c
  if (LOWER_NARROWS.has(path)) {
    return isCount(before) && isCount(after) && after < before ? "narrows" : "widens"
  }
  if (HIGHER_NARROWS.has(path)) {
    return isCount(before) && isCount(after) && after > before ? "narrows" : "widens"
  }
  const [head, name, ...rest] = path.split(".")
  if (head === "autonomy" && name !== undefined && rest.length === 0 && isClass(name)) {
    // A level is narrower when it is lower; anything that is not a level is not provable.
    return levelIndex(before) >= 0 &&
      levelIndex(after) >= 0 &&
      levelIndex(after) < levelIndex(before)
      ? "narrows"
      : "widens"
  }
  if (head === "notifications" && name !== undefined && rest.length === 0 && isEvent(name)) {
    // More notification keeps a person informed, which is narrower: the order is push (0), digest
    // (1), off (2), and only a move toward push narrows (push -> digest and digest -> off widen).
    const [b, a] = [channelRank(before), channelRank(after)]
    return b >= 0 && a >= 0 && a < b ? "narrows" : "widens"
  }
  // tiers.*, flags.*, guardrails.*, sandboxTools and every unknown path: no defined direction.
  return "widens"
}

/** True unless every change narrows (an empty list is not a widening: nothing changed). */
export function isWidening(changes: readonly PolicyChange[]): boolean {
  return changes.some((c) => classifyChange(c) === "widens")
}

/** A path a system save may name (exact match, `SYSTEM_SAVE_PATHS`). */
export const isSystemSavePath = (path: string): boolean => SYSTEM_SAVE_PATHS.includes(path)

/** Deep equality of two JSON values, key order ignored; `NaN` equals nothing. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => valuesEqual(v, b[i]))
    )
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].every((k) =>
      valuesEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  }
  return a === b
}
