export function cookieHeaderFrom(text: string): string

/** Whether a url names this machine: localhost, *.localhost, 127.0.0.0/8, ::1. */
export function isLoopback(url: string): boolean

/** The number of the pull request recorded on the checklist's v3. */
export const PULL_REQUEST_NUMBER: number

export const GOALS: readonly {
  key: "activation" | "checkout" | "billing"
  name: string
  metric: {
    source: "founder"
    label: string
    unit: string
    baseline: number
    target: number
  }
  currentValue: number
}[]

export const SPECS: readonly {
  goal: "activation" | "checkout" | "billing"
  slug: string
  title: string
  fields: {
    outcome: string
    outOfScope: string[]
    riskTier: 1 | 2 | 3
    riskNote: string
    checks: { key: string; text: string; method: string; detail?: string }[]
    steps: { key: string; text: string; role: string; detail?: string }[]
  }
}[]

export const DESIGNS: readonly {
  slug: string
  name: string
  extension: "html" | "svg" | "md"
  brief: string
  specSlug?: string
}[]

/** The checklist's svg at version `n`: the bar grows with the version. */
export function checklistSvg(n: number): string
export const NOTES_HTML: string

export interface SeedResult {
  /** `goal:<key>`, `spec:<slug>` and `design:<slug>`, in the order they were built. */
  built: string[]
  found: string[]
  warnings: string[]
  /** Every `METHOD /path` the script sent. */
  touched: string[]
}

export function seedIntent(input: {
  baseUrl: string
  /** The Cookie header value of a founder's session. */
  cookie: string
  fetch?: typeof fetch
  /** Seed a base url that is not this machine (comments and goal values are forever). */
  allowRemote?: boolean
}): Promise<SeedResult>
