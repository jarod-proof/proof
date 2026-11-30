export function cookieHeaderFrom(text: string): string

/** Whether a url names this machine: localhost, *.localhost, 127.0.0.0/8, ::1. */
export function isLoopback(url: string): boolean

/** The one count the seeded policy narrows: attempts a day (hq's default is 40). */
export const SEEDED_PER_DAY: number

/** The results the seed records as a probe run's: a `pass` only where the shipped agent proves one. */
export const RESULTS: readonly {
  checkId: string
  status: "pass" | "partial" | "missing" | "unknown"
  detail: string
  evidence: string[]
  data?: unknown
}[]

export type SeedPart = "policy" | "pause" | "readiness"

export interface SeedResult {
  built: SeedPart[]
  found: SeedPart[]
  warnings: string[]
  /** Every `METHOD /path` the script sent. */
  touched: string[]
}

export function seedAutonomy(input: {
  baseUrl: string
  /** The Cookie header value of a founder's session. */
  cookie: string
  fetch?: typeof fetch
  repo?: string
  /** Seed a base url that is not this machine (the audit and the policy versions are forever). */
  allowRemote?: boolean
}): Promise<SeedResult>
