import { z } from "zod"

import { METRIC_LABELS, METRIC_UNITS } from "../../../src/metrics/constants"
import { METRIC_IDS } from "../../../src/metrics/constants"
import { GUARDRAIL_IDS, type GuardrailId } from "../../../src/policy/guardrails"
import { validatePolicy } from "../../../src/policy/validate"
import { isWidening } from "../../../src/policy/widening"
import { replayPolicy, type ReplayItem } from "../../../src/tuning/replay"
import { SYSTEM_SAVE_PATHS } from "../../../src/policy/constants"
import { isCandidatePath, isExperimentPath } from "../../../src/tuning/paths"
import { REPLAY_ITEM_CAP } from "../../../src/data/replay"
import { CONNECTED_SIGNAL_SOURCES } from "../../../src/work/machine"
import {
  DEMOTE,
  LADDER_CLASSES,
  LIVE_EXPERIMENT_STATUSES,
  PROMOTE_AFTER,
} from "../../../src/tuning/constants"
import type { ExperimentDecision, ExperimentStatus } from "../../../src/tuning/constants"
import type { FounderDecisions, PolicyChange, PolicyConfig } from "../../../src/policy/types"
import {
  createdExperimentSchema,
  experimentDecisionReplySchema,
  type ExperimentView,
  proposalDecisionReplySchema,
  replayReportSchema,
  type TuningView,
  tuningViewSchema,
  WINDOW_KINDS,
} from "../api/schemas"
import type { FakeHqState } from "./fake-hq"
import { strictOf } from "./strict"

// The Tuning half of the fake of hq: get_tuning, create_experiment, decide_experiment,
// decide_tuning_proposal and replay_policy_change, with hq's own order of refusals (the same zod
// pieces, the same data-layer checks and words) and the coherent change each write makes to the
// experiments, the proposals, the ladder, the change log, the status count and, through the
// autonomy fake's own save, the policy, its log and the audit. A policy refusal is the autonomy
// fake's: the same `validatePolicy` over the same decisions, the same BAD_REQUEST with Phase 5's
// violations in its hint, the same audit row. Every value a decision sets was read from a real hq
// (web-contract.test.ts compares them row by row), not guessed.
//
// The agent's two operations (run_tuner, run_experiment_sweep) are NOT here: the app has no client
// method for them, so a call to one is a 404 and a violation. The founder's actions only ever reach
// this fake as a signed-in session, as hq's `hq_proposal:decide` is person-only.

type Env = {
  state: FakeHqState
  json: (status: number, body: unknown) => Response
  appError: (status: number, code: string, message: string, hint?: string) => Response
  /** A fixture or a call hq would never see: a FakeHqError, recorded when `record` (a request in flight). */
  fail: (message: string, record: boolean) => never
  /** hq's clock: ISO time, one second later on every call. */
  clock: () => string
  /** Every count the status carries, after a change. */
  sync: () => void
  /** The autonomy fake's own save of a whole policy (`update_autonomy_policy`), as the founder. */
  savePolicy: (body: { baseVersion: number; policy: unknown; note: string }) => Response
}

export interface TuningRoute {
  write: boolean
  run: (search: URLSearchParams, body: Record<string, unknown>) => Response
}

/** The paths hq serves for a tuning operation the app has no client method for. */
const UNROUTED: [string, RegExp][] = [
  ["POST", /^\/v1\/tuning\/proposals\/run$/],
  ["POST", /^\/v1\/experiments\/sweep$/],
]
export const isUnroutedTuningPath = (method: string, path: string): boolean =>
  UNROUTED.some(([m, re]) => m === method && re.test(path))

/** Every path of the Tuning operations the app calls. */
export const isTuningPath = (path: string): boolean =>
  path === "/v1/tuning" ||
  path === "/v1/tuning/replay" ||
  path === "/v1/experiments" ||
  /^\/v1\/experiments\/[^/]+\/decision$/.test(path) ||
  /^\/v1\/tuning\/proposals\/[^/]+\/decision$/.test(path)

// ---- the strict shapes hq answers, key for key -------------------------------------------------
export const tuningStrict = strictOf(tuningViewSchema)
export const createdExperimentStrict = strictOf(createdExperimentSchema)
export const experimentDecisionStrict = strictOf(experimentDecisionReplySchema)
export const proposalDecisionStrict = strictOf(proposalDecisionReplySchema)
export const replayStrict = strictOf(replayReportSchema)

// ---- hq's input pieces (operations/tuning.ts, tuning-proposals.ts), the same limits -------------
const TITLE_MAX = 120
const HYPOTHESIS_MAX = 500
const NOTE_MAX = 300
const MAX_CHANGES = 3
const MAX_OPEN_EXPERIMENTS = 3
const WINDOW_MAX = { items: 100, days: 30 } as const
const REPLAY_DAYS_MAX = 90
const CHANGELOG_LIMIT = 20
const DAY_MS = 86_400_000

const inputs = {
  create: z.object({
    title: z.string().trim().min(1).max(TITLE_MAX),
    hypothesis: z.string().trim().min(1).max(HYPOTHESIS_MAX),
    changes: z
      .array(
        z.object({
          path: z.string().min(1).max(100),
          after: z.union([z.number().int(), z.string().max(40)]),
        }),
      )
      .min(1)
      .max(MAX_CHANGES),
    primaryMetric: z.enum(METRIC_IDS),
    guardrails: z
      .array(
        z.object({
          id: z.enum(GUARDRAIL_IDS),
          limit: z.number().min(0).max(100_000).optional(),
        }),
      )
      .min(1)
      .max(5),
    window: z.object({
      kind: z.enum(WINDOW_KINDS),
      n: z.number().int().min(1).max(100),
    }),
    autoKeep: z.boolean().optional(),
    proposalId: z.string().min(1).max(100).optional(),
  }),
  decideExperiment: z.object({
    experimentId: z.string().min(1).max(100),
    decision: z.enum(["keep", "revert"]),
    note: z.string().max(NOTE_MAX).optional(),
  }),
  decideProposal: z.object({
    proposalId: z.string().min(1).max(100),
    decision: z.enum(["start", "promote", "decline"]),
    note: z.string().max(NOTE_MAX).optional(),
  }),
  replay: z.object({
    changes: z
      .array(z.object({ path: z.string().max(100), after: z.unknown() }))
      .min(1)
      .max(MAX_CHANGES),
    days: z.number().int().min(1).max(REPLAY_DAYS_MAX).default(30),
  }),
}

// hq's own words (data/experiments.ts), copied so a label is never invented here.
const STATUS_LABELS: Record<ExperimentStatus, string> = {
  running: "Running",
  awaiting_founder: "Waiting for a founder",
  kept: "Kept",
  reverted: "Reverted",
  superseded: "Superseded by a founder's edit",
  revert_failed: "Revert failed: a founder has to act",
}
const DECISION_LABELS: Record<ExperimentDecision, string> = {
  kept_auto: "Kept: no worse than before",
  kept_founder: "Kept by a founder",
  reverted_guardrail: "Reverted: a guardrail tripped",
  reverted_regressed: "Reverted: the measure got worse",
  reverted_expired: "Reverted: nobody kept the widening in time",
  reverted_founder: "Reverted by a founder",
  superseded: "Superseded by a founder's edit",
  revert_failed: "Revert failed: a founder has to act",
}
const STALE = "The policy changed since this was proposed"
const STALE_HINT =
  "Decline it: the tuner proposes again from the current policy when its rules still hold."
const ENFORCED_LEVELS = ["observe", "open_pr", "auto_merge"] as const

const show = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v))
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const isLive = (status: ExperimentStatus) => LIVE_EXPERIMENT_STATUSES.some((s) => s === status)

function readLeaf(config: unknown, path: string): unknown {
  let at: unknown = config
  for (const key of path.split(".")) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return at
}
/** True when the leaf exists and was replaced; the config is changed in place. */
function setLeaf(config: unknown, path: string, value: unknown): boolean {
  const keys = path.split(".")
  const last = keys.pop()
  let at: unknown = config
  for (const key of keys) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return false
    at = at[key]
  }
  if (last === undefined || !isObject(at) || !Object.hasOwn(at, last)) return false
  at[last] = value
  return true
}
function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Experiments waiting for a founder plus pending promotions: what the status and the badge count. */
export const tuningWaitingOf = (view: TuningView): number =>
  view.experiments.filter((e) => e.status === "awaiting_founder" || e.status === "revert_failed")
    .length + view.proposals.filter((p) => p.kind === "promotion").length

/**
 * What a fresh hq's get_tuning says about enforcement, from the autonomy state itself: the settings
 * an experiment may change and whether the ladder's levels are enforced. A fake given no tuning of
 * its own takes these, so changing the autonomy fixture's enforcement never leaves a tuning view hq
 * could not hold; one given its own tuning is held to them by `strict`.
 */
export function enforcementViewOf(state: FakeHqState): {
  experimentPaths: string[]
  enforced: boolean
} {
  return {
    experimentPaths: SYSTEM_SAVE_PATHS.filter((p) =>
      isExperimentPath(p, {
        enforcement: state.autonomy.enforcement,
        decisions: decisionsOf(state),
      }),
    ),
    enforced: state.autonomy.enforcement.autonomy === "enforced",
  }
}

/** The founders' decisions as the state's own reply says them (never an imported constant). */
function decisionsOf(state: FakeHqState): FounderDecisions {
  const d = state.autonomy.decisions
  return {
    levelCeiling: d.levelCeiling,
    autoDispatch: { allowed: d.autoDispatch },
    autoMerge: { allowed: d.autoMerge, tiers: d.autoMerge ? ["tier3"] : [] },
    defaultAfterTimeout: { allowed: d.defaultAfterTimeout },
  }
}

const unitSuffix = (id: GuardrailId): string => {
  const unit = METRIC_UNITS[id]
  return unit === "percent" ? "%" : unit === "minutes" ? " min" : ""
}

export function tuningRoutes(env: Env) {
  const { state, json, appError } = env
  const bad = (message: string, hint?: string) => appError(400, "BAD_REQUEST", message, hint)
  const invalid = (error: z.ZodError) => appError(400, "BAD_REQUEST", z.prettifyError(error))
  const policy = () => state.autonomy.policy as PolicyConfig
  const experimentCtx = () => ({
    enforcement: state.autonomy.enforcement,
    decisions: decisionsOf(state),
  })

  /** The fixtures the fake serves must be what hq returns: the strict shape, and coherent. */
  function strict(record: boolean) {
    const fail = (message: string): never => env.fail(message, record)
    const parsed = tuningStrict.safeParse(state.tuning)
    if (!parsed.success) fail(`tuning is not what hq returns: ${parsed.error.message}`)
    const numbers = state.tuning.experiments.map((e) => e.number)
    if (new Set(numbers).size !== numbers.length) fail("two experiments share a number")
    const numbersDesc = [...numbers].sort((a, b) => b - a)
    if (numbers.join() !== numbersDesc.join()) fail("hq lists experiments newest first")
    const proposalsDesc = [...state.tuning.proposals].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : -1),
    )
    if (proposalsDesc.map((p) => p.id).join() !== state.tuning.proposals.map((p) => p.id).join()) {
      fail("hq lists pending proposals newest first, then by id descending")
    }
    if (state.tuning.experiments.length > 100) fail("hq lists at most 100 experiments")
    if (state.tuning.changeLog.length > CHANGELOG_LIMIT) fail("hq shows the 20 newest versions")
    for (const e of state.tuning.experiments) {
      const held = state.tuningExperiments[e.id]
      if (isLive(e.status)) {
        // A live experiment holds its paths, and the policy holds what it saved.
        if (!held) fail(`experiment #${e.number} is live but the fake has no record of its changes`)
        for (const c of held?.changes ?? []) {
          if (!valuesEqual(readLeaf(policy(), c.path), c.after) && e.status === "running") {
            fail(`experiment #${e.number} is running but ${c.path} is not ${show(c.after)}`)
          }
        }
      }
      if (e.awaitingFounder !== (e.status === "awaiting_founder")) {
        fail(`experiment #${e.number}: awaitingFounder disagrees with its status`)
      }
    }
    // hq computes the list from what is enforced and what the founders allow, never a free choice.
    const allowed = SYSTEM_SAVE_PATHS.filter((p) => isExperimentPath(p, experimentCtx()))
    if (state.tuning.experimentPaths.join() !== allowed.join()) {
      fail(
        `experimentPaths is [${state.tuning.experimentPaths.join(", ")}] but the enforcement ` +
          `table and the founders' decisions allow [${allowed.join(", ")}]`,
      )
    }
    const enforced = state.autonomy.enforcement.autonomy === "enforced"
    for (const row of state.tuning.ladder) {
      if (row.enforced !== enforced) {
        fail(
          `ladder row ${row.cls}: enforced is ${row.enforced}, the enforcement table says ${enforced}`,
        )
      }
    }
    for (const id of Object.keys(state.tuningDecidedProposals)) {
      if (state.tuning.proposals.some((p) => p.id === id)) {
        fail(`proposal ${id} is both pending and decided`)
      }
    }
  }

  // ---- what a write does to every place that shows it ----------------------------------------

  const unreadableReply = (): Response | null => {
    const broken = state.autonomyUnreadable
    if (!broken) return null
    return appError(
      500,
      "INTERNAL",
      `The stored policy is unreadable: version ${broken.version} does not match the policy shape`,
      "A founder has to repair the stored policy on the Runner screen.",
    )
  }

  const nextNumber = () => {
    const highest = Math.max(
      0,
      state.tuningNextNumber - 1,
      ...state.tuning.experiments.map((e) => e.number),
    )
    state.tuningNextNumber = highest + 2
    return highest + 1
  }

  /** The 20 newest versions with the experiment each belongs to, from what the fake knows. */
  function relinkChangeLog() {
    state.tuning = {
      ...state.tuning,
      changeLog: state.tuning.changeLog.map((entry) => {
        const held =
          Object.entries(state.tuningExperiments).find(
            ([, x]) => x.appliedVersion === entry.version,
          ) ??
          Object.entries(state.tuningExperiments).find(([, x]) => x.endedVersion === entry.version)
        const id = held?.[0] ?? entry.experiment?.id
        const view = state.tuning.experiments.find((e) => e.id === id)
        return {
          ...entry,
          experiment: view
            ? { id: view.id, number: view.number, title: view.title, status: view.status }
            : null,
        }
      }),
    }
  }

  /** Put the policy's newest version, which the autonomy fake just saved, on the top of the log. */
  function logNewestVersion() {
    const newest = state.policyChanges[0]
    if (!newest) env.fail("a saved policy left no change log entry", true)
    const entry = { ...(newest as NonNullable<typeof newest>), experiment: null }
    state.tuning = {
      ...state.tuning,
      changeLog: [entry, ...state.tuning.changeLog].slice(0, CHANGELOG_LIMIT),
    }
  }

  /**
   * A founder's decision stores no result, and a decided experiment is no longer measured: hq's view
   * reads "Not measured" with no numbers and every guardrail as no data (a sweep's decision stores
   * its own result; a fixture may set one directly).
   */
  const unmeasured = (exp: ExperimentView): Partial<ExperimentView> => ({
    progress: { done: 0, of: exp.progress.of, pct: 0, label: "Not measured" },
    sofar: "",
    guardrails: exp.guardrails.map((g) => ({ ...g, state: "no_data" as const })),
  })

  function replaceExperiment(id: string, change: Partial<ExperimentView>) {
    state.tuning = {
      ...state.tuning,
      experiments: state.tuning.experiments.map((e) => (e.id === id ? { ...e, ...change } : e)),
    }
  }

  /** The ladder row of a class after its level was saved: hq's own rule text and need per level. */
  function moveLadder(cls: string, level: (typeof ENFORCED_LEVELS)[number]) {
    const next = ENFORCED_LEVELS[ENFORCED_LEVELS.indexOf(level) + 1] ?? null
    const ceilings = state.autonomy.decisions.levelCeiling as Record<string, string | undefined>
    const ceiling = ceilings[cls] ?? "observe"
    const blocked =
      next !== null &&
      ENFORCED_LEVELS.indexOf(next) >
        ENFORCED_LEVELS.indexOf(ceiling as (typeof ENFORCED_LEVELS)[number])
    const row = {
      observe: {
        need: PROMOTE_AFTER.observe,
        label: `0 of ${PROMOTE_AFTER.observe}`,
        rule: `Open PR after ${PROMOTE_AFTER.observe} correct detections in a row: a fix attempt, never stopped`,
      },
      open_pr: {
        need: PROMOTE_AFTER.open_pr,
        label: `0 of ${PROMOTE_AFTER.open_pr}`,
        rule: `Auto-merge after ${PROMOTE_AFTER.open_pr} clean merges in a row: done, never reopened`,
      },
      auto_merge: {
        need: DEMOTE.reopens,
        label: `0 of ${DEMOTE.reopens} used`,
        rule: `Back to Open PR when ${DEMOTE.reopens} of the newest ${DEMOTE.windowItems} merges are reopened`,
      },
    }[level]
    state.tuning = {
      ...state.tuning,
      ladder: state.tuning.ladder.map((e) =>
        e.cls === cls
          ? {
              ...e,
              level,
              nextLevel: next,
              rule: row.rule,
              eligible: false,
              blockedBy: blocked ? ("founder_decision" as const) : null,
              progress: {
                have: 0,
                need: row.need,
                label: e.connected ? row.label : "Not connected",
              },
              demotionDue: false,
              anchorItemId: null,
              counted: [],
            }
          : e,
      ),
    }
  }

  // ---- reads ---------------------------------------------------------------------------------

  function getTuning(): Response {
    strict(true)
    const broken = unreadableReply()
    if (broken) return broken
    const parsed = tuningStrict.safeParse(state.tuning)
    if (!parsed.success) env.fail(`tuning is not what hq returns: ${parsed.error.message}`, true)
    // hq reads the guardrails from the stored policy on every call: a Runner save of them shows here.
    const guardrails = (state.autonomy.policy as { guardrails?: TuningView["guardrails"] })
      .guardrails
    return json(200, { ...state.tuning, guardrails: guardrails ?? state.tuning.guardrails })
  }

  // ---- create_experiment ---------------------------------------------------------------------

  /** `startExperiment`: checkDraft, then the checks under the lock, then the founder's own save. */
  function startExperiment(
    draft: z.infer<typeof inputs.create>,
    proposalId: string | undefined,
  ): Response | { made: z.infer<typeof createdExperimentSchema> } {
    // checkDraft
    if (draft.primaryMetric === "deployFrequency") {
      return bad("Deploy frequency is not connected, so no experiment can be judged by it")
    }
    const paths = new Set<string>()
    for (const c of draft.changes) {
      if (paths.has(c.path)) return bad(`${c.path} is named twice`)
      paths.add(c.path)
      if (!isExperimentPath(c.path, experimentCtx())) {
        if (isCandidatePath(c.path)) {
          return bad(
            `${c.path}: nothing enforces this setting`,
            "Only a setting that is enforced can be tried.",
          )
        }
        return bad(`${c.path} is not a setting an experiment may change`)
      }
      if (c.path.startsWith("autonomy.")) {
        if (!ENFORCED_LEVELS.some((l) => l === c.after)) {
          return bad(`${c.path} takes observe, open_pr or auto_merge`)
        }
      } else if (!Number.isInteger(c.after)) {
        return bad(`${c.path} takes a whole number`)
      }
    }
    const ids = new Set<string>()
    for (const g of draft.guardrails) {
      if (ids.has(g.id)) return bad(`${g.id} is named twice`)
      ids.add(g.id)
    }
    if (draft.window.n > WINDOW_MAX[draft.window.kind]) {
      return bad(`A window of ${draft.window.kind} is 1 to ${WINDOW_MAX[draft.window.kind]}`)
    }

    // under the start lock
    const broken = unreadableReply()
    if (broken) return broken
    if (proposalId !== undefined) {
      const p = state.tuning.proposals.find((x) => x.id === proposalId)
      const decided = state.tuningDecidedProposals[proposalId]
      if (!p && !decided) return appError(404, "NOT_FOUND", "There is no such proposal")
      if (decided) return appError(409, "CONFLICT", `This proposal is already ${decided}`)
      if (p?.kind !== "experiment") {
        return bad("Only an experiment proposal is started: a promotion is promoted")
      }
      if (p.changes.some((c) => !valuesEqual(readLeaf(policy(), c.path), c.before))) {
        return appError(409, "CONFLICT", STALE, STALE_HINT)
      }
      const same =
        draft.changes.length === p.changes.length &&
        draft.changes.every((d) =>
          p.changes.some((c) => c.path === d.path && valuesEqual(c.after, d.after)),
        )
      if (!same) return bad("The experiment does not carry out that proposal")
    }
    const live = state.tuning.experiments.filter((e) => isLive(e.status))
    for (const held of live) {
      const heldChanges = state.tuningExperiments[held.id]?.changes ?? []
      const clash = heldChanges.find((c) => draft.changes.some((d) => d.path === c.path))
      if (clash) {
        return appError(
          409,
          "CONFLICT",
          `${clash.path} is held by experiment #${held.number}`,
          "Keep or revert that experiment first, so a widened value is never another one's starting point.",
        )
      }
    }
    if (live.length >= MAX_OPEN_EXPERIMENTS) {
      return appError(
        409,
        "CONFLICT",
        `${MAX_OPEN_EXPERIMENTS} experiments are already open`,
        "Keep or revert one first.",
      )
    }
    const changes = draft.changes.map((c) => ({
      path: c.path,
      before: readLeaf(policy(), c.path),
      after: c.after as unknown,
    }))
    for (const c of changes) {
      if (valuesEqual(c.before, c.after)) {
        return bad(
          `${c.path} is already ${show(c.before)}: every path of an experiment must change`,
        )
      }
    }
    const widening = isWidening(changes as PolicyChange[])
    const configured =
      (state.autonomy.policy as { guardrails?: TuningView["guardrails"] }).guardrails ??
      state.tuning.guardrails
    const guardrails: { id: GuardrailId; limit: number }[] = []
    for (const g of draft.guardrails) {
      const cfg = configured[g.id]
      const limit = g.limit ?? cfg.limit
      const looser = cfg.direction === "max" ? limit > cfg.limit : limit < cfg.limit
      if (looser) {
        return bad(
          `${g.id}: a limit of ${limit} is looser than the policy's ${cfg.limit}`,
          "An experiment's guardrail may only be as tight or tighter.",
        )
      }
      guardrails.push({ id: g.id, limit })
    }

    // The row is inserted (and its number taken for good) before the policy save: a refused save
    // rolls the row back but not the sequence.
    const number = nextNumber()
    const next = structuredClone(policy())
    for (const c of changes) setLeaf(next, c.path, c.after)
    const saved = env.savePolicy({
      baseVersion: state.autonomy.version,
      policy: next,
      note: `Experiment #${number}: ${draft.title}`,
    })
    if (saved.status !== 200) return saved
    const policyVersion = state.autonomy.version
    const now = env.clock()
    const scope = new Set(changes.map((c) => c.path.split(".")))
    const only =
      [...scope].every((k) => k[0] === "autonomy" && k.length === 2) && scope.size === 1
        ? [...scope][0]?.[1]
        : undefined
    const scopeClass = LADDER_CLASSES.find((c) => c === only) ?? null
    const id = crypto.randomUUID()
    const view: ExperimentView = {
      id,
      number,
      title: draft.title,
      hypothesis: draft.hypothesis,
      status: "running",
      label: STATUS_LABELS.running,
      tone: "ok",
      changeText: changes.map((c) => `${c.path} ${show(c.before)} to ${show(c.after)}`).join("; "),
      scopeText: scopeClass ? `Only ${scopeClass} items` : "Every class",
      progress: {
        done: 0,
        of: draft.window.n,
        pct: 0,
        label: `0 of ${draft.window.n} ${draft.window.kind}`,
      },
      sofar: `${draft.primaryMetric}: no data yet`,
      guardrails: guardrails.map((g) => ({
        id: g.id,
        text: `${METRIC_LABELS[g.id]} ${configured[g.id].direction === "max" ? "under" : "over"} ${g.limit}${unitSuffix(g.id)}`,
        state: "no_data" as const,
      })),
      widening,
      decision: null,
      startedAt: now,
      awaitingFounder: false,
      expiresAt: null,
    }
    state.tuningExperiments[id] = {
      changes,
      appliedVersion: policyVersion,
      endedVersion: null,
    }
    state.tuning = {
      ...state.tuning,
      experiments: [view, ...state.tuning.experiments].slice(0, 100),
      proposals: state.tuning.proposals.filter((p) => p.id !== proposalId),
    }
    if (proposalId !== undefined) state.tuningDecidedProposals[proposalId] = "accepted"
    logNewestVersion()
    relinkChangeLog()
    env.sync()
    return {
      made: createdExperimentStrict.parse({
        experimentId: id,
        number,
        status: "running",
        policyVersion,
        widening,
      }),
    }
  }

  function createExperiment(body: Record<string, unknown>): Response {
    const parsed = inputs.create.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const started = startExperiment(parsed.data, parsed.data.proposalId)
    return started instanceof Response ? started : json(200, started.made)
  }

  // ---- decide_experiment ---------------------------------------------------------------------

  function decideExperiment(body: Record<string, unknown>, pathId: string): Response {
    const parsed = inputs.decideExperiment.safeParse({ ...body, experimentId: pathId })
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const { experimentId, decision } = parsed.data
    const note = parsed.data.note?.trim() || null
    if (note !== null && note.length > NOTE_MAX)
      return bad(`A note is at most ${NOTE_MAX} characters`)
    const exp = state.tuning.experiments.find((e) => e.id === experimentId)
    if (!exp) return appError(404, "NOT_FOUND", "There is no such experiment")

    if (decision === "keep") {
      if (exp.status !== "awaiting_founder") {
        return appError(
          409,
          "CONFLICT",
          `Experiment #${exp.number} is ${exp.status}: only one waiting for a founder can be kept`,
        )
      }
      replaceExperiment(exp.id, {
        status: "kept",
        decision: "kept_founder",
        label: DECISION_LABELS.kept_founder,
        tone: "ok",
        awaitingFounder: false,
        expiresAt: null,
        ...unmeasured(exp),
      })
      relinkChangeLog()
      env.sync()
      return json(200, experimentDecisionStrict.parse({ status: "kept" }))
    }

    if (!isLive(exp.status)) {
      return appError(
        409,
        "CONFLICT",
        `Experiment #${exp.number} is ${exp.status}: it cannot be reverted`,
      )
    }
    const broken = unreadableReply()
    if (broken) return broken
    const held = state.tuningExperiments[exp.id]
    if (!held) env.fail(`experiment #${exp.number} has no record of its changes`, true)
    const changes = held?.changes ?? []
    const next = structuredClone(policy())
    for (const c of changes) {
      if (!setLeaf(next, c.path, c.before)) return bad(`${c.path} is not in the stored policy`)
    }
    const differs = changes.some((c) => !valuesEqual(readLeaf(policy(), c.path), c.before))
    let endedVersion = state.autonomy.version
    if (differs) {
      const saved = env.savePolicy({
        baseVersion: state.autonomy.version,
        policy: next,
        note: `Revert experiment #${exp.number}: ${exp.title}`.slice(0, NOTE_MAX),
      })
      // A refusal leaves the experiment as it was.
      if (saved.status !== 200) return saved
      endedVersion = state.autonomy.version
      logNewestVersion()
    }
    state.tuningExperiments[exp.id] = { ...(held as NonNullable<typeof held>), endedVersion }
    replaceExperiment(exp.id, {
      status: "reverted",
      decision: "reverted_founder",
      label: DECISION_LABELS.reverted_founder,
      tone: "attention",
      awaitingFounder: false,
      expiresAt: null,
      ...unmeasured(exp),
    })
    relinkChangeLog()
    env.sync()
    return json(200, experimentDecisionStrict.parse({ status: "reverted" }))
  }

  // ---- decide_tuning_proposal ----------------------------------------------------------------

  function decideProposal(body: Record<string, unknown>, pathId: string): Response {
    const parsed = inputs.decideProposal.safeParse({ ...body, proposalId: pathId })
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const { proposalId, decision } = parsed.data
    const note = parsed.data.note?.trim() || null
    if (note !== null && note.length > NOTE_MAX)
      return bad(`A note is at most ${NOTE_MAX} characters`)
    const p = state.tuning.proposals.find((x) => x.id === proposalId)
    const decided = state.tuningDecidedProposals[proposalId]
    if (!p && !decided) return appError(404, "NOT_FOUND", "There is no such proposal")
    if (decided) return appError(409, "CONFLICT", `This proposal is already ${decided}`)
    const pending = p as NonNullable<typeof p>

    if (decision === "decline") {
      state.tuningDecidedProposals[proposalId] = "declined"
      state.tuning = {
        ...state.tuning,
        proposals: state.tuning.proposals.filter((x) => x.id !== proposalId),
      }
      env.sync()
      return json(200, proposalDecisionStrict.parse({ status: "declined" }))
    }

    if (decision === "start") {
      if (pending.kind !== "experiment") {
        return bad("Only an experiment proposal is started: a promotion is promoted")
      }
      // hq reads the stored policy (an unreadable one is a 500) before it checks the proposal.
      const brokenPolicy = unreadableReply()
      if (brokenPolicy) return brokenPolicy
      if (pending.changes.some((c) => !valuesEqual(readLeaf(policy(), c.path), c.before))) {
        return appError(409, "CONFLICT", STALE, STALE_HINT)
      }
      const perItem = pending.changes.some((c) => c.path === "attempts.perItem")
      const started = startExperiment(
        {
          title: pending.title.slice(0, TITLE_MAX),
          hypothesis: `${pending.title}: ${pending.evidence}`.slice(0, HYPOTHESIS_MAX),
          changes: pending.changes.map((c) => ({
            path: c.path,
            after: c.after as number | string,
          })),
          primaryMetric: perItem ? "attemptsPerFix" : "signalToFirstAction",
          guardrails: GUARDRAIL_IDS.map((id) => ({ id })),
          window: { kind: "days", n: 7 },
          autoKeep: true,
        },
        pending.id,
      )
      if (started instanceof Response) return started
      return json(
        200,
        proposalDecisionStrict.parse({
          status: "accepted",
          experimentId: started.made.experimentId,
          policyVersion: started.made.policyVersion,
        }),
      )
    }

    // promote: the one stored leaf, one class one level up
    const [only, ...rest] = pending.changes
    const cls = LADDER_CLASSES.find((c) => only?.path === `autonomy.${c}`)
    const before = ENFORCED_LEVELS.find((l) => l === only?.before)
    const after = ENFORCED_LEVELS.find((l) => l === only?.after)
    if (
      pending.kind !== "promotion" ||
      !only ||
      rest.length > 0 ||
      cls === undefined ||
      before === undefined ||
      after === undefined ||
      ENFORCED_LEVELS[ENFORCED_LEVELS.indexOf(before) + 1] !== after
    ) {
      return bad("That proposal is not one promotion of one class by one level")
    }
    const broken = unreadableReply()
    if (broken) return broken
    if (pending.changes.some((c) => !valuesEqual(readLeaf(policy(), c.path), c.before))) {
      return appError(409, "CONFLICT", STALE, STALE_HINT)
    }
    const next = structuredClone(policy())
    if (!setLeaf(next, only.path, after)) return bad(`${only.path} is not in the stored policy`)
    const rule = pending.evidence.split(". Counted: ")[0] ?? pending.evidence
    const saved = env.savePolicy({
      baseVersion: state.autonomy.version,
      policy: next,
      note: `earned autonomy: ${rule}${note ? `. ${note}` : ""}`.slice(0, NOTE_MAX),
    })
    if (saved.status !== 200) return saved
    state.tuningDecidedProposals[proposalId] = "accepted"
    state.tuning = {
      ...state.tuning,
      proposals: state.tuning.proposals.filter((x) => x.id !== proposalId),
    }
    moveLadder(cls, after)
    logNewestVersion()
    relinkChangeLog()
    env.sync()
    return json(
      200,
      proposalDecisionStrict.parse({ status: "accepted", policyVersion: state.autonomy.version }),
    )
  }

  // ---- replay_policy_change ------------------------------------------------------------------

  function replay(body: Record<string, unknown>): Response {
    const parsed = inputs.replay.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    strict(true)
    const { changes, days } = parsed.data
    const seen = new Set<string>()
    for (const c of changes) {
      if (!isCandidatePath(c.path)) {
        return bad(
          `${c.path} is not a setting replay can try`,
          "Try an autonomy level, the attempt limits, the headroom reserve or the auto-merge diff limit.",
        )
      }
      if (seen.has(c.path)) return bad(`${c.path} is named twice`)
      seen.add(c.path)
    }
    const broken = unreadableReply()
    if (broken) return broken

    const windowEnd = new Date(state.factoryStatus.now).getTime()
    // hq loads, caps and replays one list: the incidents started in [now - days, now), oldest first
    const started = (state.replayItems as ReplayItem[])
      .filter((i) => i.at.getTime() >= windowEnd - days * DAY_MS && i.at.getTime() < windowEnd)
      .sort((a, b) => a.at.getTime() - b.at.getTime() || (a.displayId < b.displayId ? -1 : 1))
    if (started.length > REPLAY_ITEM_CAP) {
      return appError(400, "BAD_REQUEST", "too many incidents to replay", "Choose fewer days.")
    }

    const decisions = decisionsOf(state)
    const unlocks = state.autonomy.unlocks as Parameters<typeof validatePolicy>[1]["unlocks"]
    const before = policy()
    const proposed = structuredClone(before)
    for (const c of changes) setLeaf(proposed, c.path, c.after)
    const verdict = validatePolicy(proposed, { decisions, unlocks })
    const after: PolicyConfig = verdict.ok ? verdict.policy : before
    const report = replayPolicy({
      items: started,
      before,
      after,
      decisions,
      unlocks,
    })
    const notes: string[] = [...report.notes]
    for (const c of changes) {
      const cls = c.path.startsWith("autonomy.") ? c.path.slice("autonomy.".length) : null
      if (cls && !(CONNECTED_SIGNAL_SOURCES as readonly string[]).includes(cls)) {
        notes.push(
          `Not connected: ${cls} sends no signals to this hq, so no past item can be replayed for it.`,
        )
      }
    }
    const touches = (f: (path: string) => boolean) => changes.some((c) => f(c.path))
    if (touches((p) => p.startsWith("autonomy.") || p === "autoMerge.maxDiffLines")) {
      notes.push(
        "Each item is judged by its own repo's readiness checks (a repo with no results is locked, " +
          "as in production); the change itself is validated against the repo with the fewest " +
          "reached checks.",
      )
    }
    if (touches((p) => p === "attempts.perItem" || p === "attempts.perDay")) {
      notes.push(
        "Fix attempts a founder asked for are replayed as the agent's own starts; in production " +
          "a founder's request is never limited by these budgets.",
      )
    }
    if (!verdict.ok) {
      const ceiling = verdict.violations.some((v) => v.rule === "level_above_founder_ceiling")
      const message = verdict.violations.map((v) => v.message).join("; ")
      report.blocked = { message, violations: verdict.violations }
      report.headline = ceiling
        ? `The founders' ceiling blocks this change, so nothing would change: ${message}`
        : `Policy refuses this change, so nothing would change: ${message}`
    }
    report.notes = notes
    const to = new Date(state.factoryStatus.now)
    const out = {
      ...report,
      days,
      from: new Date(to.getTime() - days * DAY_MS).toISOString(),
      to: to.toISOString(),
      baseVersion: state.autonomy.version,
      rows: report.rows.map((r) => ({ ...r, at: r.at.toISOString() })),
    }
    const strictOut = replayStrict.safeParse(JSON.parse(JSON.stringify(out)))
    if (!strictOut.success)
      env.fail(`replay is not what hq returns: ${strictOut.error.message}`, true)
    return json(200, strictOut.data)
  }

  function match(method: string, path: string): TuningRoute | null {
    const id = "([^/]+)"
    const dec = (value: string | undefined) => decodeURIComponent(value ?? "")
    let m: RegExpExecArray | null
    if (method === "GET") {
      return path === "/v1/tuning" ? { write: false, run: () => getTuning() } : null
    }
    if (method !== "POST") return null
    if (path === "/v1/tuning/replay") return { write: false, run: (_s, body) => replay(body) }
    if (path === "/v1/experiments")
      return { write: true, run: (_s, body) => createExperiment(body) }
    if ((m = new RegExp(`^/v1/experiments/${id}/decision$`).exec(path))) {
      const experimentId = dec(m[1])
      return { write: true, run: (_s, body) => decideExperiment(body, experimentId) }
    }
    if ((m = new RegExp(`^/v1/tuning/proposals/${id}/decision$`).exec(path))) {
      const proposalId = dec(m[1])
      return { write: true, run: (_s, body) => decideProposal(body, proposalId) }
    }
    return null
  }

  return { match, strict }
}
