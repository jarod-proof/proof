export { cookieHeaderFrom, isLoopback } from "./seed-work.mjs"

export interface TuningItem {
  issue: number
  title: string
  file: string
  daysAgo: number
  hour: number
  triage: number
  plan: number
  attempt: number
  review: number
  sendBacks: number
  cost: number
}
/** The extra items, spread over the last six days. */
export const TUNING_ITEMS: readonly TuningItem[]
/** Copies of the hq constants the settle time derives from. */
export const HQ_DEPLOY_GRACE_MINUTES: number
export const HQ_VERIFY_WINDOW_HOURS: number
/** Minutes after a merge by which the verification sweep finishes the item. */
export const SETTLED_AFTER_MINUTES: number
/** The issue numbers of the extra items (seed-work.mjs uses 101 to 110). */
export const TUNING_ISSUES: readonly number[]

/** The issue numbers of the ladder items (two GitHub issues, ten CI failures). */
export const LADDER_ISSUES: readonly number[]
/** The one experiment the seed starts. */
export const SEED_EXPERIMENT: {
  title: string
  hypothesis: string
  path: string
  step: number
  primaryMetric: string
  guardrails: { id: string }[]
  window: { kind: "items" | "days"; n: number }
}
/** How many pending proposals the seed wants. */
export const WANTED_PROPOSALS: number

/** One call to hq's `/v1`: the parsed JSON, or a thrown error for a non-2xx. */
export type SeedApi = (method: "GET" | "POST", path: string, body?: unknown) => Promise<any>
export function seedProposals(
  api: SeedApi,
  warnings: string[],
): Promise<{ created?: number; pending: number; ran: boolean }>
export function seedExperiment(
  api: SeedApi,
  warnings: string[],
): Promise<{ started: boolean; reason?: string; number?: number; from?: number; to?: number }>
/** The command line, parsed: arguments, or `{ error }` (the line to print, exit code 2). */
export function parseArgs(
  argv: string[],
):
  | { baseUrl: string; cookieFile: string; repo?: string; allowRemote: boolean; clockUrl?: string }
  | { error: string }

export interface TuningSeedResult {
  /** The issue numbers of the extra items this run built, and the ones it found. */
  built: string[]
  found: string[]
  /** What `seedWork` did for the base board. */
  base: { built: string[]; found: string[] }
  proposals: { created?: number; pending: number; ran: boolean }
  experiment: { started: boolean; reason?: string; number?: number; from?: number; to?: number }
  warnings: string[]
  /** Every `METHOD /path` the script sent (not the base board's). */
  touched: string[]
  now: string
}

export function seedTuning(input: {
  baseUrl: string
  /** The Cookie header value of a founder's session. */
  cookie: string
  fetch?: typeof fetch
  repo?: string
  /** Seed a base url that is not this machine (work history is forever). */
  allowRemote?: boolean
  /** Sets hq's clock (an ISO time) so the rows spread over days; without it every row is at real time. */
  setClock?: (iso: string) => Promise<void>
}): Promise<TuningSeedResult>
