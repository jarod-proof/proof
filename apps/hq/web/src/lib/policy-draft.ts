// What the Runner and policy screen works out about a draft policy without asking hq: whether it is
// the saved one, why a level cannot be pressed, which bounds a typed number breaks, and how hq's
// refusal splits into one line per field. None of it decides anything: hq's validator is the
// authority, at the live check and again at the save. This only keeps the screen from offering what
// hq will refuse, and says why in words.
import {
  ATTEMPT_BOUNDS,
  HARD_CEILING,
  HEADROOM_RESERVE_BOUNDS,
  LEVELS,
  levelIndex,
  type Level,
  type SignalClass,
} from "../../../src/policy/constants"
import type { AutonomyPolicyView, PolicyConfigView, ViolationView } from "../api/schemas"

export const WAITING_FOR_DECISION = "Waiting for a founder decision"
export const AUTO_MERGE_NEEDS_DECISION = "Needs the founders' auto-merge decision"

export const LEVEL_LABELS: Record<Level, string> = {
  observe: "Observe",
  open_pr: "Open PR",
  auto_merge: "Auto-merge",
}

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonical(entry)]),
    )
  }
  return value
}

/** Two policies are the same when every leaf is, whatever the order of the keys. */
export function samePolicy(a: PolicyConfigView, b: PolicyConfigView): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

/**
 * Why a level of a class cannot be pressed: every reason that applies, in words (a level with no
 * entry is free). A level above what no decision can lift (`HARD_CEILING`: readiness setup stops at
 * Open PR) says only that, since waiting would be false. Otherwise Auto-merge says it needs the
 * founders' auto-merge decision, and any level above the founders' ceiling for that class says it
 * is waiting for a founder decision, both when both are so. The screen can narrow a policy and never
 * widen it past these; hq refuses the same at the save.
 */
export function levelBlockers(
  cls: SignalClass,
  decisions: AutonomyPolicyView["decisions"],
): Partial<Record<Level, string[]>> {
  const blockers: Partial<Record<Level, string[]>> = {}
  const hard = HARD_CEILING[cls]
  const ceiling = decisions.levelCeiling[cls]
  for (const level of LEVELS) {
    if (levelIndex(level) > levelIndex(hard)) {
      blockers[level] = [`Capped at ${LEVEL_LABELS[hard]} in code, whatever is decided`]
      continue
    }
    const reasons: string[] = []
    if (levelIndex(level) > levelIndex(ceiling)) reasons.push(WAITING_FOR_DECISION)
    if (level === "auto_merge" && !decisions.autoMerge) reasons.push(AUTO_MERGE_NEEDS_DECISION)
    if (reasons.length > 0) blockers[level] = reasons
  }
  return blockers
}

const BOUNDED: {
  path: string
  label: string
  bounds: readonly [number, number]
  read: (p: PolicyConfigView) => number
}[] = [
  {
    path: "attempts.perItem",
    label: "Attempts per item",
    bounds: ATTEMPT_BOUNDS.perItem,
    read: (p) => p.attempts.perItem,
  },
  {
    path: "attempts.perDay",
    label: "Attempts per day",
    bounds: ATTEMPT_BOUNDS.perDay,
    read: (p) => p.attempts.perDay,
  },
  {
    path: "attempts.turnLimit",
    label: "Turn limit",
    bounds: ATTEMPT_BOUNDS.turnLimit,
    read: (p) => p.attempts.turnLimit,
  },
  {
    path: "attempts.timeoutMinutes",
    label: "Timeout",
    bounds: ATTEMPT_BOUNDS.timeoutMinutes,
    read: (p) => p.attempts.timeoutMinutes,
  },
  {
    path: "headroomReservePercent",
    label: "Reserve",
    bounds: HEADROOM_RESERVE_BOUNDS,
    read: (p) => p.headroomReservePercent,
  },
]

/** The bounds of a typed number, as hq's validator holds them, told without a round trip. */
export function draftProblems(policy: PolicyConfigView): ViolationView[] {
  const problems: ViolationView[] = []
  for (const { path, label, bounds, read } of BOUNDED) {
    const value = read(policy)
    if (!Number.isInteger(value) || value < bounds[0] || value > bounds[1]) {
      problems.push({
        path,
        rule: "budget_out_of_range",
        message: `${label} must be a whole number from ${bounds[0]} to ${bounds[1]}`,
      })
    }
  }
  return problems
}

/** One entry per non-empty line, trimmed: the form a path list is typed in. */
export function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

/**
 * hq's refusal hint (`path: message` per line, then maybe `(+n more)`) as violations the screen can
 * put beside their fields. Text only: nothing is parsed as markup. A line that is not a field's stays
 * in `rest`.
 */
export function parseRefusal(hint: string | null): { violations: ViolationView[]; rest: string[] } {
  const violations: ViolationView[] = []
  const rest: string[] = []
  for (const line of (hint ?? "").split("\n")) {
    if (line.trim() === "") continue
    const found = /^(\S+): (.+)$/.exec(line)
    if (found?.[1] && found[2])
      violations.push({ path: found[1], rule: "refused", message: found[2] })
    else rest.push(line)
  }
  return { violations, rest }
}

/** The sections of the screen that own violations, by the start of the path they name. */
export const SECTION_PREFIXES = {
  autonomy: ["autonomy."],
  budgets: ["attempts."],
  reserve: ["headroomReservePercent"],
  notifications: ["notifications"],
  tiers: ["tiers"],
  sandbox: ["sandboxTools"],
} as const
export type PolicySection = keyof typeof SECTION_PREFIXES

const ownedBy = (path: string, section: PolicySection) =>
  SECTION_PREFIXES[section].some(
    (prefix) => path === prefix.replace(/\.$/, "") || path.startsWith(prefix),
  )

/** The violations that name a field of this section. */
export function violationsOf(
  violations: readonly ViolationView[],
  section: PolicySection,
): ViolationView[] {
  return violations.filter((v) => ownedBy(v.path, section))
}

/** The violations no section shows (an unknown key, a flag, a shape problem): the bar lists them. */
export function strayViolations(violations: readonly ViolationView[]): ViolationView[] {
  const sections = Object.keys(SECTION_PREFIXES) as PolicySection[]
  return violations.filter((v) => !sections.some((section) => ownedBy(v.path, section)))
}
