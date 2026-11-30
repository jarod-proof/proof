// Seeds the autonomy screens' state into a running hq so every screenshot of them starts from the
// same place: one saved policy version, one pause and one resume in the audit, and the mock's
// readiness results for one repo (one probe that passes, a partial, a missing, four unknowns, and
// four founder attestations).
//
// It writes only through hq's public `/v1` operations, as a signed-in founder: it takes a cookie
// file (the `Cookie` header value of a founder's session, or a curl/Netscape cookie jar), signs
// nothing in and touches no database. Every write sends the trusted Origin of the base url, as the
// app does. It records no `pass` for a check the shipped agent's probes cannot prove (preview
// deploys, feature flags, seeded data, source maps): those are unknown or partial, as the agent
// records them, and a founder's attestation (the script acts as one) makes them pass, as in life.
// It never raises a level or sets a flag: the policy it saves narrows one count.
//
// Run it AFTER seed-work.mjs, on a database nobody else writes to: readiness is for a repo hq knows
// (the work items name it), and a pause before the work seed would refuse its attempts. It ends with
// agents running: it pauses once and resumes it. It never lifts a pause it did not make in this run:
// when hq is already paused it stops with an error (the pause is a founder's kill switch), and with
// --allow-remote it skips the pause step altogether, so it never pauses a live organization.
//
// The audit, the policy versions and the readiness results can never be deleted, so a wrong base
// url would leave rows in a real organization: the script refuses a base url that is not this
// machine (localhost, a *.localhost name, 127.0.0.0/8 or ::1) unless `--allow-remote` is passed.
//
// Idempotent: each part is found again (the saved policy by its value, the pause by an audit row of
// kind `paused`, the readiness by the repo's `probedAt`), and a second run sends no write.
//
// Usage: node scripts/seed-autonomy.mjs <baseUrl> <cookieFile> [owner/name] [--allow-remote]
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { cookieHeaderFrom, isLoopback } from "./seed-work.mjs"

export { cookieHeaderFrom, isLoopback }

/** The one count the seeded policy narrows: attempts a day (hq's default is 40). */
export const SEEDED_PER_DAY = 30
const POLICY_NOTE = "Seeded for the screenshots: a narrower day"
const PAUSED_ELSEWHERE =
  "hq is paused and the seed did not pause it in this run: a founder (or another run) did, so the " +
  "seed leaves it paused. Resume agents from the app, then run the seed again."

/** The mock's journeys: three covered, two not (the Setup agent suggests the two). */
const JOURNEYS = [
  { id: "signup", covered: true },
  { id: "login", covered: true },
  { id: "checkout", covered: true },
  { id: "invoice-export", covered: false },
  { id: "billing-settings", covered: false },
]

/**
 * What the probes found, as plain text (hq stamps the time). A `pass` only where the shipped agent's
 * probe proves it: the agent records `preview_deploys` as unknown (A9: "Not probed; attest it").
 */
export const RESULTS = [
  {
    checkId: "preview_deploys",
    status: "unknown",
    detail: "Not probed; attest it",
    evidence: [],
  },
  {
    checkId: "seeded_data",
    status: "partial",
    detail: "A reset script exists; nothing shows it gives every run the same data",
    evidence: ["scripts/seed.ts"],
  },
  {
    checkId: "one_command",
    status: "pass",
    detail: "pnpm dev and pnpm test are in package.json",
    evidence: ["package.json scripts: dev, test"],
  },
  {
    checkId: "source_maps",
    status: "unknown",
    detail: "Not probed: no Sentry account is connected",
    evidence: [],
  },
  {
    checkId: "release_tracking",
    status: "unknown",
    detail: "Not probed: no Sentry account is connected",
    evidence: [],
  },
  {
    checkId: "session_replay",
    status: "unknown",
    detail: "Not probed: no PostHog account is connected",
    evidence: [],
  },
  {
    checkId: "e2e_core_journeys",
    status: "partial",
    detail: "3 of 5 journeys have an end-to-end test",
    evidence: ["e2e/signup.spec.ts", "e2e/login.spec.ts", "e2e/checkout.spec.ts"],
    data: { journeys: JOURNEYS },
  },
  {
    checkId: "e2e_on_production",
    status: "missing",
    detail: "No scheduled workflow runs the suite against production",
    evidence: [],
  },
  {
    checkId: "feature_flags",
    status: "partial",
    detail: "A flag provider is wired in; no probe can vouch for the defaults",
    evidence: ["src/flags.ts"],
  },
]
/** What the founder vouches for: the checks the agent's probes cannot fully prove or cannot see. */
const ATTESTED = [
  ["preview_deploys", "A preview URL is posted on each of the last twelve pull requests"],
  ["seeded_data", "Ran the reset script twice: the same accounts both times"],
  ["feature_flags", "New flags default to off in the flag provider"],
  ["revert_rollback", "Reverted a deploy with one command last week"],
]

/**
 * Seed the autonomy state. `fetch` defaults to the global one; a test passes one that calls the app.
 * Returns what it built and what it found, by part, and any warnings.
 */
export async function seedAutonomy({
  baseUrl,
  cookie,
  fetch = globalThis.fetch,
  repo = "acme/web",
  allowRemote = false,
}) {
  const base = new URL(baseUrl)
  if (!allowRemote && !isLoopback(baseUrl)) {
    throw new Error(
      `${base.origin} is not this machine. The audit, the policy versions and the readiness results ` +
        "can never be deleted, so seeding a real organization would leave rows in it for good. " +
        "Pass --allow-remote if you mean it.",
    )
  }
  const origin = base.origin
  const prefix = base.pathname.replace(/\/$/, "")
  const touched = []

  async function api(method, path, body) {
    touched.push(`${method} ${path}`)
    const headers = { cookie, origin }
    if (method !== "GET") headers["content-type"] = "application/json"
    const init = { method, headers }
    if (method !== "GET") init.body = JSON.stringify(body ?? {})
    const res = await fetch(`${origin}${prefix}${path}`, init)
    const text = await res.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    if (!res.ok) {
      const message = json?.error?.message ?? text.slice(0, 200)
      throw new Error(`${method} ${path} answered ${res.status}: ${message}`)
    }
    return json
  }
  const post = (path, body) => api("POST", path, body)

  const built = []
  const found = []
  const warnings = []

  // The policy: one saved version, a narrower day. Found by its value, so a re-run (or a policy a
  // founder has saved since) is left alone; baseVersion is read just before the save.
  const policy = await api("GET", "/v1/autonomy/policy")
  // A pause that is not this run's is a founder's kill switch: the seed never lifts it, in any mode,
  // and it writes nothing before it knows (the reply carries the pause).
  if (policy.pause.paused) throw new Error(PAUSED_ELSEWHERE)
  if (policy.version > 0 && policy.policy.attempts.perDay === SEEDED_PER_DAY) found.push("policy")
  else if (policy.version > 0) {
    found.push("policy")
    warnings.push(
      `The policy is at version ${policy.version} with ${policy.policy.attempts.perDay} attempts a ` +
        "day: a founder saved it, so it is left as it is.",
    )
  } else {
    const next = structuredClone(policy.policy)
    next.attempts.perDay = SEEDED_PER_DAY
    await post("/v1/autonomy/policy", {
      baseVersion: policy.version,
      policy: next,
      note: POLICY_NOTE,
    })
    built.push("policy")
  }

  // The kill switch: one pause and one resume, once. Found by an audit row of kind `paused`. Never
  // on a base url that is not this machine: pausing a live organization is not the seed's to do.
  if (allowRemote) {
    warnings.push(
      "The pause step is skipped under --allow-remote: a live organization is not paused.",
    )
  } else {
    const paused = await api("GET", "/v1/autonomy/audit?kind=paused&limit=1")
    if (paused.events.length > 0) found.push("pause")
    else {
      await post("/v1/autonomy/pause", { note: "Seeded for the screenshots: a pause" })
      await post("/v1/autonomy/resume", { note: "Seeded for the screenshots: resumed" })
      built.push("pause")
    }
    // Still paused after our resume: someone paused in between. It is theirs, so leave it.
    const now = await api("GET", "/v1/autonomy/policy")
    if (now.pause.paused) throw new Error(PAUSED_ELSEWHERE)
  }

  // Readiness: the results of a probe run, then the founder's attestations. hq must know the repo
  // (a work item names it: run seed-work.mjs first).
  const lower = repo.toLowerCase()
  const readiness = await api("GET", `/v1/readiness?repo=${encodeURIComponent(lower)}`)
  const known = readiness.repos[0]
  if (!known) {
    throw new Error(
      `hq does not know ${lower}: run seed-work.mjs first (readiness is for a repo a work item names).`,
    )
  }
  if (known.probedAt !== null) found.push("readiness")
  else {
    await post("/v1/readiness/results", { repo: lower, results: RESULTS })
    built.push("readiness")
  }
  const latest = built.includes("readiness")
    ? (await api("GET", `/v1/readiness?repo=${encodeURIComponent(lower)}`)).repos[0]
    : known
  const attested = new Map(
    latest.groups.flatMap((g) => g.checks).map((check) => [check.id, check.source === "attested"]),
  )
  for (const [checkId, note] of ATTESTED) {
    if (attested.get(checkId)) continue
    await post("/v1/readiness/attestations", { repo: lower, checkId, note })
    if (!built.includes("readiness")) built.push("readiness")
  }
  if (!built.includes("readiness") && !found.includes("readiness")) found.push("readiness")

  return { built, found, warnings, touched }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const allowRemote = args.includes("--allow-remote")
  const [baseUrl, cookieFile, repo] = args.filter((arg) => arg !== "--allow-remote")
  if (!baseUrl || !cookieFile) {
    process.stderr.write(
      "usage: node scripts/seed-autonomy.mjs <baseUrl> <cookieFile> [owner/name] [--allow-remote]\n",
    )
    process.exit(2)
  }
  const cookie = cookieHeaderFrom(readFileSync(cookieFile, "utf8"))
  const result = await seedAutonomy({ baseUrl, cookie, repo, allowRemote })
  for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`)
  const { touched: _touched, ...summary } = result
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
}
