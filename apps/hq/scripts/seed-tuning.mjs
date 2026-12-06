// Seeds the SDLC screen's state (and, from Task 14, the Tuning screen's) into a running hq so every
// screenshot of them starts from the same place: eight items spread over the last six days, each
// triaged, planned, fixed (the reviewer sent three of them back once or twice first), reviewed,
// merged and finished by the verification sweep, with a box run and its spend on every fix; then the
// Phase 4 board of `seed-work.mjs` (ten items, one merged and done, one reopened, one exhausted).
//
// TIMES. hq stamps every row with its own clock, so the spread over days and the minutes in each
// stage exist only on a stack whose clock the script may set: pass `--clock-url <url>` (the script
// POSTs `{ "set": "<iso>" }` before each step) or, from code, `setClock`. hq itself has no such
// endpoint and never will: what answers it is a throwaway proof server that wraps hq's app with a
// settable `now` (the screen proof of Task 6 used one; the test of this script moves its own
// harness clock). The url must name this machine unless `--allow-remote` is passed.
// Without one the script writes the same rows at hq's real time, so every duration reads 0 minutes
// and every item resolves today. The clock is set back to real time when the extras are done, and
// the base board is seeded then.
//
// It writes only through hq's public `/v1` operations, as a signed-in founder: it takes a cookie
// file (the `Cookie` header value of a founder's session, or a curl/Netscape cookie jar), signs
// nothing in and touches no database. The agent-side operations it calls (record_signal,
// start_attempt, record_pull_request, ...) act as `agent` whoever calls them, so a founder session
// may use them; every write sends the trusted Origin of the base url, as the app does. Metrics are
// computed by hq from what it recorded: nothing here writes a metric, and no number of the mock is
// in this file (the times are the real, small times of a seeded run; the merge is backdated so the
// verification sweep can finish the items).
//
// Work history can never be deleted, so a wrong base url would leave well over 100 rows in a real
// organization: the script refuses a base url that is not this machine (localhost, a *.localhost
// name, 127.0.0.0/8 or ::1) unless `--allow-remote` is passed.
//
// Idempotent: each extra item is found again by its dedupe key (`github-issue:<repo>#<n>`) and the
// base board by `seed-work.mjs`'s own rule; a second run on a clean first one writes nothing.
//
// TUNING (Task 14). On top of that, as the same founder and through the same public operations:
// twelve more items (two GitHub issues and ten CI failures, each a full item like the others) so the
// earned-autonomy ladder has 10 correct detections in a row for both connected classes; then
// `run_tuner` (a founder's session may call it), which makes one pending promotion proposal for each
// (Observe to Open PR: the only step the founders' ceiling allows); and, once the base board is in,
// one running experiment, `attempts.perDay` ten lower, a narrowing change judged by the change
// failure rate. The screens of `awaiting_founder` and a tripped guardrail exist only in a harness with
// a moved clock; the screenshots use fixtures for them.
//
// Idempotent: an extra item is found by its dedupe key; the tuner is not run again while two
// proposals are pending (and it never adds one that exists); the experiment is not started again
// when one with its title exists in any status or any open one holds its path (no second experiment
// on the same path).
//
// Usage: node scripts/seed-tuning.mjs <baseUrl> <cookieFile> [owner/name] [--clock-url <url>] [--allow-remote]
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { cookieHeaderFrom, isLoopback, seedWork } from "./seed-work.mjs"

export { cookieHeaderFrom, isLoopback }

/** The extra items: the day (back from today), the hour, the minutes in each stage, and how many
 * times the reviewer sent the fix back. Durations differ so the bars and the days differ. */
export const TUNING_ITEMS = [
  {
    issue: 201,
    title: "Coupon codes are case sensitive",
    file: "src/billing/coupon.ts",
    daysAgo: 6,
    hour: 9,
    triage: 4,
    plan: 7,
    attempt: 22,
    review: 11,
    sendBacks: 0,
    cost: 1.35,
  },
  {
    issue: 202,
    title: "Timezone shifts the report day",
    file: "src/reports/day.ts",
    daysAgo: 5,
    hour: 2,
    triage: 3,
    plan: 9,
    attempt: 31,
    review: 16,
    sendBacks: 1,
    cost: 2.1,
  },
  {
    issue: 203,
    title: "Pagination skips a row",
    file: "src/lists/page.ts",
    daysAgo: 5,
    hour: 14,
    triage: 6,
    plan: 5,
    attempt: 18,
    review: 9,
    sendBacks: 0,
    cost: 0.9,
  },
  {
    issue: 204,
    title: "Export drops the header row",
    file: "src/export/header.ts",
    daysAgo: 4,
    hour: 10,
    triage: 5,
    plan: 12,
    attempt: 44,
    review: 21,
    sendBacks: 2,
    cost: 3.4,
  },
  {
    issue: 205,
    title: "Dark mode flashes on load",
    file: "src/theme/boot.ts",
    daysAgo: 3,
    hour: 8,
    triage: 2,
    plan: 6,
    attempt: 27,
    review: 14,
    sendBacks: 0,
    cost: 1.1,
  },
  {
    issue: 206,
    title: "Invite link expires early",
    file: "src/team/invite.ts",
    daysAgo: 2,
    hour: 3,
    triage: 7,
    plan: 8,
    attempt: 36,
    review: 19,
    sendBacks: 1,
    cost: 2.6,
  },
  {
    issue: 207,
    title: "Search box loses focus",
    file: "src/search/box.ts",
    daysAgo: 2,
    hour: 15,
    triage: 4,
    plan: 10,
    attempt: 25,
    review: 12,
    sendBacks: 0,
    cost: 1.7,
  },
  {
    issue: 208,
    title: "Receipts print the wrong total",
    file: "src/billing/receipt.ts",
    daysAgo: 1,
    hour: 11,
    triage: 5,
    plan: 7,
    attempt: 38,
    review: 17,
    sendBacks: 1,
    cost: 2.2,
  },
]
/** The issue numbers of the extra items (seed-work.mjs uses 101 to 110). */
export const TUNING_ISSUES = TUNING_ITEMS.map((item) => item.issue)

/**
 * The items the earned-autonomy ladder counts (Task 14): with the eight above, ten GitHub issues; and
 * ten CI failures. Each has a fix attempt and none is stopped, so Observe to Open PR is earned for
 * both classes. Numbers 209 and 210 (both a day or more back, so they are never in the future of a clock reset to real time) continue the issues; 301 to 310 are the failing checks.
 */
const LADDER_SPECS = [
  [
    209,
    "github_issue",
    "Cart total ignores the last coupon",
    "src/cart/total.ts",
    1,
    13,
    5,
    8,
    24,
    10,
    1.4,
  ],
  [
    210,
    "github_issue",
    "Avatar upload hangs on large files",
    "src/profile/avatar.ts",
    1,
    17,
    6,
    6,
    21,
    13,
    1.2,
  ],
  [301, "ci_failure", "Check build fails on main", "src/build/config.ts", 5, 7, 3, 5, 15, 8, 0.8],
  [302, "ci_failure", "Check lint fails on main", "src/lint/rules.ts", 5, 15, 4, 6, 19, 9, 0.9],
  [303, "ci_failure", "Check test fails on main", "src/tests/setup.ts", 4, 11, 5, 7, 23, 12, 1.1],
  [
    304,
    "ci_failure",
    "Check typecheck fails on main",
    "src/types/index.ts",
    4,
    16,
    3,
    9,
    28,
    14,
    1.5,
  ],
  [305, "ci_failure", "Check e2e fails on main", "src/e2e/login.ts", 3, 10, 6, 5, 17, 8, 0.8],
  [
    306,
    "ci_failure",
    "Check build fails on a branch",
    "src/build/paths.ts",
    3,
    14,
    4,
    8,
    26,
    11,
    1.3,
  ],
  [307, "ci_failure", "Check test fails on a branch", "src/tests/db.ts", 2, 6, 5, 6, 20, 10, 1.0],
  [
    308,
    "ci_failure",
    "Check lint fails on a branch",
    "src/lint/format.ts",
    2,
    12,
    2,
    7,
    22,
    9,
    1.0,
  ],
  [
    309,
    "ci_failure",
    "Check typecheck fails on a branch",
    "src/types/api.ts",
    1,
    8,
    4,
    5,
    18,
    12,
    0.9,
  ],
  [
    310,
    "ci_failure",
    "Check e2e fails on a branch",
    "src/e2e/checkout.ts",
    1,
    16,
    6,
    10,
    30,
    15,
    1.6,
  ],
].map(([issue, source, title, file, daysAgo, hour, triage, plan, attempt, review, cost]) => ({
  issue,
  source,
  title,
  file,
  daysAgo,
  hour,
  triage,
  plan,
  attempt,
  review,
  sendBacks: 0,
  cost,
}))
export const LADDER_ISSUES = LADDER_SPECS.map((spec) => spec.issue)

/** The one experiment the seed starts: a narrowing change, so no founder confirmation is needed. */
export const SEED_EXPERIMENT = {
  title: "Fewer attempts a day",
  hypothesis: "A tighter daily cap loses no merged work",
  path: "attempts.perDay",
  step: 10,
  primaryMetric: "changeFailRate",
  guardrails: [{ id: "changeFailRate" }, { id: "reworkRate" }],
  window: { kind: "items", n: 15 },
}
/** The statuses in which an experiment still holds its paths (hq's LIVE_EXPERIMENT_STATUSES). */
const LIVE_STATUSES = ["running", "awaiting_founder", "revert_failed"]
export const WANTED_PROPOSALS = 2
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** The grace and the verification window after a merge, plus 15 minutes of slack. */
/** Copies of apps/hq/src/work/constants.ts (a .mjs cannot import it); seed-tuning.test.ts pins them. */
export const HQ_DEPLOY_GRACE_MINUTES = 15
export const HQ_VERIFY_WINDOW_HOURS = 6
export const SETTLED_AFTER_MINUTES = HQ_DEPLOY_GRACE_MINUTES + HQ_VERIFY_WINDOW_HOURS * 60 + 15
const SHA = (seed) => seed.toString(16).padStart(40, "b")

export async function seedTuning({
  baseUrl,
  cookie,
  fetch = globalThis.fetch,
  repo = "acme/web",
  allowRemote = false,
  setClock,
}) {
  const base = new URL(baseUrl)
  if (!allowRemote && !isLoopback(baseUrl)) {
    throw new Error(
      `${base.origin} is not this machine. Work history can never be deleted, so seeding a real ` +
        "organization would leave well over 100 rows in it for good. Pass --allow-remote if you mean it.",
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
      throw new Error(
        `${method} ${path} answered ${res.status}: ${json?.error?.message ?? text.slice(0, 200)}`,
      )
    }
    return json
  }
  const post = (path, body) => api("POST", path, body)

  const startedAt = Date.now()
  const start = new Date((await api("GET", "/v1/work/board")).now)
  const key = (n, source = "github_issue") =>
    source === "ci_failure" ? `ci:${repo}:main:check-${n}` : `github-issue:${repo}#${n}`
  const built = []
  const found = []

  const pullRequest = (itemId, n, extra) =>
    post("/v1/pull-requests", {
      itemId,
      branch: `factory/fix-${n}`,
      number: n,
      url: `https://github.com/${repo}/pull/${n}`,
      base: "main",
      headSha: SHA(n),
      isDraft: false,
      state: "open",
      additions: 18,
      deletions: 4,
      files: 2,
      checks: [
        { name: "build", state: "passed" },
        { name: "test", state: "passed" },
      ],
      ...extra,
    })

  /** One item, start to finish, on the clock the spec gives it. Returns the time it merged. */
  async function build(spec) {
    const n = spec.issue
    const source = spec.source ?? "github_issue"
    const existing = await api(
      "GET",
      `/v1/work-items?dedupeKey=${encodeURIComponent(key(n, source))}`,
    )
    if (existing.items[0]) {
      found.push(String(n))
      return null
    }
    const day0 = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())
    const t0 = day0 - spec.daysAgo * DAY + spec.hour * 60 * MINUTE
    // Each step moves the clock to its own minute; with no setClock the steps run at hq's time.
    let at = t0
    const tick = async (minutes) => {
      at += minutes * MINUTE
      if (setClock) await setClock(new Date(at).toISOString())
    }
    await tick(0)
    const made = await post("/v1/signals", {
      source,
      externalId: `${key(n, source)}:opened`,
      dedupeKey: key(n, source),
      repo,
      title: spec.title,
      summary: `${spec.title}.`,
      url:
        source === "ci_failure"
          ? `https://github.com/${repo}/actions/runs/${n}`
          : `https://github.com/${repo}/issues/${n}`,
      occurredAt: new Date(at).toISOString(),
      payload:
        source === "ci_failure"
          ? { check: spec.title, conclusion: "failure" }
          : { body: `${spec.title}. Reported by a customer.` },
    })
    await tick(spec.triage)
    const investigate = await post(`/v1/work-items/${made.itemId}/attempts`, {
      kind: "investigate",
      externalRef: `seed-${n}-investigate`,
    })
    await post(`/v1/attempts/${investigate.id}/finish`, {
      result: "investigated",
      note: "Reproduced it and found the cause.",
      files: [spec.file],
    })
    await tick(spec.plan)
    await post(`/v1/work-items/${made.itemId}/contract`, {
      items: [
        { text: "The reported flow works again", verifier: { kind: "reviewer" } },
        { text: "The checks of the pull request pass", verifier: { kind: "ci" } },
      ],
    })
    const rounds = spec.sendBacks + 1
    for (let k = 1; k <= rounds; k++) {
      const last = k === rounds
      const run = await post("/v1/runs", {
        task: `Fix ${spec.title}`,
        trigger: "seed",
        runner: "box",
      })
      const fix = await post(`/v1/work-items/${made.itemId}/attempts`, {
        kind: "fix",
        attemptLimit: rounds + 1,
        externalRef: `seed-${n}-fix-${k}`,
        runId: run.id,
      })
      await post(`/v1/attempts/${fix.id}/heartbeat`, {
        branch: `factory/fix-${n}`,
        files: [spec.file, spec.file.replace(/\.ts$/, ".test.ts")],
        note: "The change and a test for it are on the branch.",
      })
      await tick(spec.attempt / rounds)
      await pullRequest(made.itemId, n, {})
      // The pull request is in review until the reviewer's verdict.
      await tick(spec.review / rounds)
      await post("/v1/spend", {
        runId: run.id,
        source: "box",
        amountUsd: Math.round((spec.cost / rounds) * 100) / 100,
        model: "opus",
      })
      await post(`/v1/runs/${run.id}/finish`, {
        outcome: "succeeded",
        summary: { worked: [], failed: [], stop: [] },
      })
      await post(`/v1/attempts/${fix.id}/finish`, {
        result: last ? "approved" : "rejected",
        note: last ? "The fix is in the pull request." : "The reviewer asked for changes.",
        reviewer: {
          verdict: last ? "approve" : "request_changes",
          summary: last ? "The guard is right and tested." : "The edge case is not covered yet.",
          headSha: SHA(n),
        },
      })
    }
    await tick(2)
    await pullRequest(made.itemId, n, {
      state: "merged",
      mergedBy: "founder-login",
      mergedAt: new Date(at).toISOString(),
    })
    // The sweep closes the verification window, so the item is finished that many hours later.
    await tick(SETTLED_AFTER_MINUTES)
    await post("/v1/work/verification-sweep", {})
    built.push(String(n))
  }

  for (const spec of TUNING_ITEMS) await build(spec)
  for (const spec of LADDER_SPECS) await build(spec)
  // Back to real time (the script's own clock since it started), for the base board.
  if (setClock && built.length > 0) {
    await setClock(new Date(start.getTime() + (Date.now() - startedAt)).toISOString())
  }
  // The tuner reads the ladder as it stands now: ten correct detections in a row, before the base
  // board's stopped and exhausted items are the newest.
  const warnings = []
  const proposals = await seedProposals(api, warnings)
  const baseBoard = await seedWork({ baseUrl, cookie, fetch, repo, allowRemote })
  const experiment = await seedExperiment(api, warnings)
  return {
    built,
    found,
    base: baseBoard,
    proposals,
    experiment,
    warnings: [...warnings, ...baseBoard.warnings],
    touched,
    now: start.toISOString(),
  }
}

/**
 * Run the tuner unless two proposals are already pending. A promotion is pending until a founder
 * decides it, so a second run adds nothing (hq never adds a proposal that exists).
 */
export async function seedProposals(api, warnings) {
  const before = await api("GET", "/v1/tuning")
  if (before.proposals.length >= WANTED_PROPOSALS) {
    return { created: 0, pending: before.proposals.length, ran: false }
  }
  const ran = await api("POST", "/v1/tuning/proposals/run", {})
  const after = await api("GET", "/v1/tuning")
  if (after.proposals.length < WANTED_PROPOSALS) {
    warnings.push(
      `the tuner left ${after.proposals.length} pending proposals, not ${WANTED_PROPOSALS}: ` +
        "the ladder did not find ten correct detections in a row for both classes",
    )
  }
  return { created: ran.created, pending: after.proposals.length, ran: true }
}

/** Start the seed experiment unless it exists (any status) or an open one holds its path. */
export async function seedExperiment(api, warnings) {
  const view = await api("GET", "/v1/tuning")
  const { title, path } = SEED_EXPERIMENT
  const held = view.experiments.some(
    (e) =>
      e.title === title ||
      (LIVE_STATUSES.includes(e.status) &&
        e.changeText.split("; ").some((c) => c.startsWith(`${path} `))),
  )
  if (held) return { started: false, reason: "an experiment already holds this path" }
  const policy = await api("GET", "/v1/autonomy/policy")
  const current = policy.policy?.attempts?.perDay
  const after = Number.isInteger(current) ? Math.max(1, current - SEED_EXPERIMENT.step) : null
  if (after === null || after === current) {
    warnings.push(`${path} is ${current}: there is no narrower value, so no experiment was started`)
    return { started: false, reason: "no narrower value" }
  }
  const made = await api("POST", "/v1/experiments", {
    title,
    hypothesis: SEED_EXPERIMENT.hypothesis,
    changes: [{ path, after }],
    primaryMetric: SEED_EXPERIMENT.primaryMetric,
    guardrails: SEED_EXPERIMENT.guardrails,
    window: SEED_EXPERIMENT.window,
  })
  return { started: true, number: made.number, from: current, to: after }
}

/**
 * The command line: `<baseUrl> <cookieFile> [owner/name] [--clock-url <url>] [--allow-remote]`. It
 * returns the parsed arguments, or `{ error }` with the line to print (exit code 2). Nothing here
 * reads a file or touches the network.
 */
export function parseArgs(argv) {
  const allowRemote = argv.includes("--allow-remote")
  const clockAt = argv.indexOf("--clock-url")
  const clockUrl = clockAt === -1 ? undefined : argv[clockAt + 1]
  if (clockAt !== -1 && (clockUrl === undefined || clockUrl.startsWith("--"))) {
    return { error: "--clock-url needs a url\n" }
  }
  const positional = argv.filter(
    // `clockAt + 1` is 0 with no --clock-url: only drop the value of a flag that is there.
    (arg, i) =>
      arg !== "--allow-remote" && arg !== "--clock-url" && (clockAt === -1 || i !== clockAt + 1),
  )
  const [baseUrl, cookieFile, repo] = positional
  if (!baseUrl || !cookieFile) {
    return {
      error:
        "usage: node scripts/seed-tuning.mjs <baseUrl> <cookieFile> [owner/name] [--clock-url <url>] [--allow-remote]\n",
    }
  }
  if (clockUrl && !allowRemote && !isLoopback(clockUrl)) {
    return {
      error: `${new URL(clockUrl).origin} is not this machine: a clock url is set on a stack you own. Pass --allow-remote if you mean it.\n`,
    }
  }
  return { baseUrl, cookieFile, repo, allowRemote, clockUrl }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseArgs(process.argv.slice(2))
  if ("error" in parsed) {
    process.stderr.write(parsed.error)
    process.exit(2)
  }
  const { baseUrl, cookieFile, repo, allowRemote, clockUrl } = parsed
  const cookie = cookieHeaderFrom(readFileSync(cookieFile, "utf8"))
  const setClock = clockUrl
    ? async (iso) => {
        const res = await globalThis.fetch(clockUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ set: iso }),
        })
        if (!res.ok) throw new Error(`the clock at ${clockUrl} answered ${res.status}`)
      }
    : undefined
  const result = await seedTuning({ baseUrl, cookie, repo, allowRemote, setClock })
  for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`)
  const { touched: _touched, ...summary } = result
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
}
